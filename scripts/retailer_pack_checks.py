"""Additional retailers used to resolve equal-timestamp price conflicts."""
import json
import re
import subprocess
import sys
import unicodedata
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from time import monotonic
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

ORIGINS = dict(mymarket="https://www.mymarket.gr", masoutis="https://www.masoutis.gr",
               galaxias="https://galaxias.shop", sklavenitis="https://www.sklavenitis.gr",
               bazaar="https://www.bazaar-online.gr", lidl="https://www.lidl-hellas.gr",
               synka="https://www.synka-sm.gr")
CAMPAIGNS = {"lidl", "synka"}
ATHENS = ZoneInfo("Europe/Athens")


def plain(s):
    return " ".join("".join(c for c in unicodedata.normalize("NFD", s.casefold())
                            if not unicodedata.combining(c)).split())


RESTRICTED = re.compile(r"κουπον|καρτα|\bcard\b|loyalty|\bbonus\b|lidl\s*plus|μονο για μελη|"
                        r"με (?:την |καθε )?αγορ|\d+\s*\+\s*\d+|(?:πολλαπλη|ελαχιστη) αγορα|"
                        r"(?:στα|ανα|αγοραζοντασ|με)\s+[2-9]\s*(?:τεμ|συσκ)|\bδωρο\b|"
                        r"εξαργυρωσ|\bclub\b|\bmembers? only\b|αγορεσ ανω|στην τιμη (?:του|των)|"
                        r"περιπου|[~≈]|μη διαθεσιμ|εξαντλη|χυμα|ζυγιζομεν|ποικιλιεσ|επιλογησ|"
                        r"διαφορε(?:σ|τικεσ) (?:γευσεισ|ποικιλιεσ|εκδοχεσ)|σε επιλεγμενα καταστηματα")
MEASURES = re.compile(r"(?<![\d.,])(?:(\d+)\s*[xχ×]\s*)?(\d+(?:[.,]\d+)?)\s*"
                      r"(κιλα|κιλο|kg|γρ|gr|g|ml|λιτρα|λιτρο|lt|l|τεμαχια|τεμαχιο|τεμ|τμχ)\b"
                      r"(?:\.?\s*[xχ×]\s*(\d+)(?![\d.,]))?")
GRAMS = {"γρ", "gr", "g"}
LITRES = {"λιτρα", "λιτρο", "lt", "l", "ml"}
PIECES = {"τεμαχια", "τεμαχιο", "τεμ", "τμχ"}


def explicit_pack(name):
    label = plain(name)
    matches = list(MEASURES.finditer(label))
    if len(matches) != 1:
        return None
    m = matches[0]
    # An unparsed multiplier or fractional count makes the selling pack ambiguous.
    if re.search(r"(?:[\dxχ×][xχ×]|[xχ×]\s*\d)", label[:m.start()] + " " + label[m.end():]):
        return None
    first, amount, unit, last = m.groups()
    if first and last:
        return None
    each = Decimal(amount.replace(",", "."))
    if unit in GRAMS or unit == "ml":
        each /= 1000
    count = int(first or last or "1")
    basis = "L" if unit in LITRES else "pcs" if unit in PIECES else "kg"
    return (count, each, basis) if count > 0 and each > 0 else None


def pack_total(m):
    a, b = explicit_pack(m["catalogue_name"]), explicit_pack(m["source_name"])
    if not a or a != b or a[2] != m["unit"]:
        return None
    count, each, _ = a
    return each * count if Decimal(m["quantity"]) in (each, each * count) else None


def pack_name_key(name):
    # Match the key used to count catalogue identities in the JS reconciler.
    normalized = "".join(c for c in unicodedata.normalize("NFD", name) if not unicodedata.category(c).startswith("M"))
    name = normalized.lower().replace("ς", "σ")
    name = re.sub(r"(\d)\s*(?:gr|γρ|g)(?![^\W\d_])", r"\1g", name)
    return "".join(name.split())


def listed_module():
    # The hourly collector already provides these versioned retailer parsers on the publisher.
    import pricefeed
    root = str(Path(pricefeed.__file__).resolve().parents[2])
    if root not in sys.path:
        sys.path.append(root)
    from preview import listed_sources
    return listed_sources


def weekly_rows(shop, observed):
    mod = listed_module()
    origin = ORIGINS[shop]
    get, _ = mod.get_pages(origin)
    if shop == "synka":
        raw = get(origin + "/offers/").decode()
        observed = datetime.now(timezone.utc)
        articles = re.findall(r'<article class="offer_id_(\d+)\b[^"]*">(.*?)</article>', raw, re.S)
        if not articles:
            raise ValueError("No recognizable SYN.KA offer cards")
        rows = []
        for sku, card in articles:
            # Unknown campaign badges can express a card or minimum purchase condition.
            icons = re.findall(r"synka-icons/([^'\"/]+)", card)
            if set(icons) - {"xmas_icon.png"} or RESTRICTED.search(plain(unescape(re.sub("<[^>]+>", " ", card)))):
                continue
            rows.extend(mod.synka_offers(f'<article class="offer_id_{sku}">{card}</article>'.encode(), observed))
        return rows
    paths = mod.LidlPage(get(origin + mod.LIDL_INDEX)).campaigns | mod.LidlPage(get(origin + "/")).campaigns
    today = observed.astimezone(ATHENS).date()
    weeks = {((d.isocalendar()[0] % 100), d.isocalendar()[1]) for d in (today, today - timedelta(days=7))}
    paths = sorted(p for p in paths if tuple(map(int, mod.LIDL_CAMPAIGN.fullmatch(p).groups())) in weeks)
    if not 1 <= len(paths) <= 3:
        raise ValueError("No bounded Lidl campaign")
    rows = []
    for path in paths:
        page = mod.LidlPage(get(origin + path))
        retrieved = datetime.now(timezone.utc)
        eligible = []
        for p in page.products:
            if (p.get("lidlPlus") or p.get("multipack") or p.get("flashSales") or p.get("hasColors")
                    or (p.get("stockAvailability") or {}).get("minOrderableQuantity") != 1):
                continue
            if any(d.get("type") != "CODE" or d.get("value") != "Basic" for d in p.get("disclaimers", [])):
                continue
            prices = [v.get("currentPrice", {}) for v in p.get("regionsPrices", {}).values()]
            terms = [r.get("discount", {}).get("discountText") or "" for r in prices]
            if any(r.get("discount", {}).get("fromNormalPriceForLidlPlus") for r in prices):
                continue
            if RESTRICTED.search(plain(" ".join([p.get("fullTitle", ""), *terms,
                                                 (p.get("keyfacts") or {}).get("description") or ""]))):
                continue
            eligible.append(p)
        if eligible:
            page.products = eligible
            rows.extend(mod.lidl_offers(page, origin + path, retrieved))
    return mod.validate_pack_prices(rows)


class SklavenitisPage(HTMLParser):
    """Read search forms, named product links and terms inside the product widget."""
    def __init__(self, raw):
        super().__init__()
        self.forms, self.links, self.terms = set(), [], []
        self.action, self.link, self.div_depth, self.has_price = None, None, 0, False
        self.feed(raw.decode())

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "form":
            self.action = a.get("action") if (a.get("method") or "get").lower() == "get" else None
        if tag == "input" and self.action and (a.get("name") or "").lower() in {
                "q", "query", "searchterm", "keyphrase", "keyword", "search", "searchtext"}:
            self.forms.add((self.action, a["name"]))
        if tag == "a" and a.get("href"):
            self.link = (a["href"], [a.get("title") or ""])
        if tag == "div" and (self.div_depth or "data-plugin-product" in a):
            self.div_depth += 1
        if self.div_depth:
            if "price" in (a.get("class") or "").split():
                self.has_price = True
            self.terms.extend([a.get("title") or "", a.get("alt") or ""])

    def handle_data(self, data):
        if self.link:
            self.link[1].append(data)
        if self.div_depth:
            self.terms.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self.link:
            self.links.append(self.link)
            self.link = None
        if tag == "form":
            self.action = None
        if tag == "div" and self.div_depth:
            self.div_depth -= 1


def sklavenitis_search(get, forms, m):
    origin = ORIGINS["sklavenitis"]
    if len(forms) != 1:
        return None
    action, field = next(iter(forms))
    parsed = urlsplit(urljoin(origin, action))
    if parsed.scheme + "://" + parsed.netloc != origin:
        return None
    params = dict(parse_qsl(parsed.query))
    params[field] = m["catalogue_name"].strip()
    url = urlunsplit(parsed._replace(query=urlencode(params), fragment=""))
    page = SklavenitisPage(get(url))
    key = pack_name_key(m["catalogue_name"])
    urls = {urljoin(origin, href) for href, labels in page.links if
            key in {pack_name_key(labels[0]), pack_name_key(" ".join(labels[1:]))}}
    if len(urls) == 1:
        url = urls.pop()
        if url.startswith(origin + "/"):
            return url
    return None


def read_sklavenitis(matches, get=None):
    from pricefeed.sklavenitis import parse_product
    if get is None:
        get, _ = listed_module().get_pages(ORIGINS["sklavenitis"])
    records = []
    forms = None
    deadline = monotonic() + 120
    for m in matches:
        if monotonic() >= deadline:
            records.append({"site_wide": True, "reason": "deferred"})
            break
        try:
            url = m.get("source_url")
            if not url:
                if forms is None:
                    forms = SklavenitisPage(get(ORIGINS["sklavenitis"] + "/")).forms
                url = sklavenitis_search(get, forms, m)
            if not url:
                continue
            raw = get(url)
            observed = datetime.now(timezone.utc).isoformat()
            q = parse_product(raw, url, observed)
            if (q["price_unit"] not in {"τεμ.", "τεμάχιο", "συσκ.", "συσκευασία"}
                    or q["selection_unit"] not in {"τεμ.", "συσκ."} or q["selection_step"] != 1
                    or not q["available"] or not q["price_cents"] or q["price_cents"] != q["analytics_price_cents"]):
                continue
            # Keep loyalty and multi-buy labels out of the single-pack observation.
            widget = SklavenitisPage(raw)
            if widget.has_price:
                records.append(dict(q, terms=" ".join(widget.terms), availability="in_stock",
                                    discovered_for=None if m.get("sku") else m["product_id"]))
        except (ValueError, RuntimeError, OSError) as error:
            if getattr(error, "status", None) in {401, 403, 429}:
                records.append({"site_wide": True, "reason": "retailer_access_restricted"})
                break
    return records


def live_checks(shop, matches):
    if shop in CAMPAIGNS:
        return weekly_rows(shop, datetime.now(timezone.utc))
    if shop == "sklavenitis":
        return read_sklavenitis(matches)
    script = Path(__file__).with_name("read-retailer-pack.cjs")
    run = subprocess.run(["node", str(script)], input=json.dumps(dict(retailer=shop, matches=matches)),
                         text=True, check=True, timeout=180, capture_output=True)
    return json.loads(run.stdout)


def verified_offer(shop, m, row, records, started, now):
    campaign = shop in CAMPAIGNS
    if campaign:
        records = [r for r in records if pack_name_key(r.get("name", "")) == pack_name_key(row["name"])]
        if len(records) != 1:
            return None
        r, = records
        brand = plain(r.get("manufacturer") or "")
        if (not row.get("unique_name") or not brand or brand != plain(row.get("brand") or "")
                or r.get("retailer") != shop or r.get("kind") != "in_store_promotion"
                or r.get("currency") != "EUR" or r.get("availability") != "unknown"
                or datetime.fromisoformat(r["valid_until"].replace("Z", "+00:00")) <= now
                or not r["source_product_id"].startswith(f"pf1:{shop}:_:")):
            return None
        sku = r["source_product_id"].split(":")[-1]
        m = dict(m, sku=sku, source_url=r["source_url"], source_name=r["name"])
    elif not m.get("sku"):
        records = [r for r in records if r.get("discovered_for") == row["id"]]
        if len(records) != 1:
            return None
        r, = records
        if (not row.get("unique_name") or not r.get("sku") or pack_name_key(r["name"]) != pack_name_key(row["name"])
                or not plain(row["name"]).startswith(plain(row["brand"]) + " ")):
            return None
        m = dict(m, sku=r["sku"], source_url=r["source_url"], source_name=r["name"])
    else:
        records = [r for r in records if r.get("sku") == m["sku"]]
        if len(records) != 1:
            return None
        r, = records
    url = urlsplit(r["source_url"])
    if (r["source_url"] != m["source_url"] or url.scheme + "://" + url.netloc != ORIGINS[shop]
            or r["name"] != m["source_name"] or RESTRICTED.search(plain(r["name"] + " " + r.get("terms", "")))
            or r.get("availability") not in {"unknown", "in_stock"}):
        return None
    checked = datetime.fromisoformat(r["observed_at"].replace("Z", "+00:00"))
    if not started <= checked <= now:
        return None
    if shop == "mymarket" and r.get("valid_through") and date.fromisoformat(r["valid_through"]) < now.astimezone(ATHENS).date():
        return None
    cents = r.get("price_cents")
    if cents is None:
        price = re.fullmatch(r"(\d+)[.,](\d{2})\s*€", r.get("price") or "")
        if not price:
            return None
        cents = int(price[1])*100 + int(price[2])
    if type(cents) is not int or not 0 < cents <= 1_000_000 or Decimal(str(row["incoming_price"])) * 100 != cents:
        return None
    if shop == "mymarket" and Decimal(str(r["structured_amount"])) * 100 != cents:
        return None
    qty = pack_total(m)
    if not qty:
        return None
    unit_price = (Decimal(cents) / 100 / qty).quantize(Decimal(".01"), rounding=ROUND_HALF_UP)
    if shop in {"masoutis", "bazaar"}:
        basis = {"kg": "κιλ(?:ο)?", "L": "λιτ(?:ρο)?", "pcs": "τεμ(?:αχιο)?"}[m["unit"]]
        unit = re.fullmatch(r"(\d+[.,]\d{2})\s*€/\s*" + basis + r"\.?", plain(r.get("unit_price") or ""))
        if not unit or Decimal(unit[1].replace(",", ".")) != unit_price:
            return None
    stamp = checked.isoformat(timespec="milliseconds")
    context = "in_store_promotion" if campaign else "public_store_listing" if r["availability"] == "unknown" else "online_storefront"
    evidence = dict(context=context, observed_at=stamp, retailer_product_name=r["name"],
                    pack_quantity=float(qty), pack_unit=m["unit"],
                    availability=r["availability"], unit_price=float(unit_price))
    if campaign:
        evidence["valid_until"] = r["valid_until"]
    return dict(price_cents=cents, unit_price=float(unit_price), last_updated=stamp, sku=m["sku"],
                url=m["source_url"], is_discount=None, observation=evidence)
