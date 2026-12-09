"""Check disputed Greek offers against reviewed, exact retailer product pages."""
import csv
import json
import re
import subprocess
import sys
import unicodedata
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from urllib.parse import urlsplit

from retailer_pack_checks import CAMPAIGNS, ORIGINS, pack_name_key, explicit_pack, live_checks, verified_offer

ROOT = Path(__file__).resolve().parents[1]
SITES = {"halkiadakis": "https://xalkiadakis.gr", "market_in": "https://www.market-in.gr",
         "ab_vasilopoulos": "https://www.ab.gr"}
BRANCHES = {"halkiadakis": {"Ιερολοχιτών και Παυλάκη, Πλατεία Σινάνη", "Κουνουπιδιανά"},
            "ab_vasilopoulos": {"ΜΕΤΣ Λ. ΒΟΥΛΙΑΓΜΕΝΗΣ", "ΘΕΣ/ΝΙΚΗ ΛΕΥΚΟΣ ΠΥΡΓΟΣ", "ΠΑΤΡΑ 1 ΑΚΤΗ ΔΗΜΑΙΩΝ"},
            "market_in": {"online"}}
CONDITIONAL = re.compile(r"κουπον|καρτα (?:μελουσ|πιστοτητασ)|με (?:τη[ν]? )?καρτα|μονο για μελη|"
                         r"με (?:την |καθε )?αγορ[αε]|πολλαπλη αγορα|στα [2-9] τεμαχια|"
                         r"\b\d+\s*\+\s*\d+\s*(?:δωρο|δωρεαν)|(?:daily|bonus|loyalty)\s*card")
MULTIPACK = re.compile(r"(\d+)\s*[x×χ]\s*(\d+(?:[.,]\d+)?)\s*(gr|γρ|g|ml|kg|lt|l)\b", re.I)
ONE_CENT = Decimal("0.01")


def pack_quantity(m):
    qty = Decimal(m["quantity"])

    def parts(name):
        return [(int(n), Decimal(q.replace(",", ".")), u.lower()) for n, q, u in MULTIPACK.findall(name)]

    def normalized(items):
        return [(n, q / 1000 if u in {"gr", "γρ", "g", "ml"} else q,
                 "L" if u in {"l", "lt", "ml"} else "kg") for n, q, u in items]

    a, b = parts(m["catalogue_name"]), parts(m["source_name"])
    if not a and not b:
        return qty
    pairs = normalized(a or b)
    if len(pairs) != 1 or (a and b and normalized(a) != normalized(b)):
        return None
    count, each, unit = pairs[0]
    if count < 1 or unit != m["unit"]:
        return None
    total = each * count
    # Treat a catalogue quantity as one piece only if both independently reviewed names say so.
    if qty == total or (qty == each and a and b):
        return total
    return None


def money(text):
    found = re.fullmatch(r"(\d+)[.,](\d{2})\s*€", text or "")
    return (int(found[1]) * 100 + int(found[2])) if found else None


def price_and_terms(r, shop, m, quantity):
    if r.get("name") != m["source_name"] or r.get("source_url") != m["source_url"] or r.get("sku") != m["sku"]:
        return None
    if (r.get("manufacturer") or "") != m["manufacturer"] or (m["gtin"] and r.get("gtin") != m["gtin"]):
        return None
    if shop == "ab_vasilopoulos":
        from pricefeed.ab import _one_pack_price
        price = r["price"]
        if price.get("currencyIso") != "EUR" or price.get("unit") != m["price_unit"]:
            return None
        cents = _one_pack_price(price, r["terms"], r["observed_at"])
        if not cents:
            return None
        promo = "One-pack promotion" if Decimal(cents) < Decimal(str(price["value"])) * 100 else None
    else:
        plain = "".join(c for c in unicodedata.normalize("NFD", r["text"].casefold()) if not unicodedata.combining(c))
        if CONDITIONAL.search(plain) or set(r["labels"]) - {"Χοτ Προτάσεις", "Χωρίς Λακτόζη", "Χωρίς Γλουτένη", "Βιολογικό"}:
            return None
        cents = money(r["price"])
        if not cents:
            return None
        promo = "Χοτ Προτάσεις" if "Χοτ Προτάσεις" in r["labels"] else None
        if shop == "market_in":
            pack = re.fullmatch(r"(\d+(?:[,.]\d+)?)\s*(γρ|gr|kg|κιλ[άό]|ml|lt|λίτρ[αο]|τεμ)\.?\s*ανά συσκευασία", r.get("pack") or "", re.I)
            if not pack:
                return None
            value, unit = Decimal(pack[1].replace(",", ".")), pack[2].lower()
            basis = "L" if unit in {"ml", "lt", "λίτρα", "λίτρο"} else "pcs" if unit == "τεμ" else "kg"
            if basis != m["unit"] or value / (1000 if unit in {"γρ", "gr", "ml"} else 1) != quantity:
                return None
        units = {"kg": "κιλό", "L": "λίτρο", "pcs": "τεμάχιο"}
        if m["unit"] not in units:
            return None
        basis = units[m["unit"]]
        unit_match = re.fullmatch(r"(\d+[.,]\d{2}\s*€)\s*(?:/|ανά\s+)"+basis, r.get("unit_price") or "")
        expected = (Decimal(cents) / quantity).quantize(Decimal(1), rounding=ROUND_HALF_UP)
        if not unit_match or money(unit_match[1]) != expected:
            return None
    return cents, promo


def verify(m, row, records, started, now):
    shop = row["retailer"]
    quantity = pack_quantity(m)
    if not quantity or quantity <= 0:
        return None
    checked = {}
    for r in records:
        if r.get("sku") != m["sku"]:
            continue
        branch = r.get("branch")
        if branch not in BRANCHES[shop] or branch in checked:
            return None
        observed = datetime.fromisoformat(r["observed_at"].replace("Z", "+00:00"))
        if observed.tzinfo is None or not started <= observed <= now:
            return None
        entry = price_and_terms(r, shop, m, quantity)
        if not entry:
            return None
        checked[branch] = (*entry, observed)
    if len(checked) < (1 if shop == "market_in" else 2) or len({v[:2] for v in checked.values()}) != 1:
        return None
    cents, promotion = next(iter(checked.values()))[:2]
    if not 0 < cents <= 1000000:
        return None
    # Market In exposes one public online context. Require independent corroboration
    # from the newly downloaded feed before using this storefront price.
    if shop == "market_in" and Decimal(str(row["incoming_price"])) * 100 != cents:
        return None
    observed_at = max(v[2] for v in checked.values()).isoformat(timespec="milliseconds")
    unit = float((Decimal(cents) / 100 / quantity).quantize(ONE_CENT, rounding=ROUND_HALF_UP))
    evidence = dict(context="online_storefront" if shop == "market_in" else "online_pickup", observed_at=observed_at,
                    pack_quantity=float(quantity), pack_unit=m["unit"], unit_price=unit, promotion=promotion,
                    branch_checks=[dict(branch=k, observed_at=v[2].isoformat(timespec="milliseconds"),
                                        quoted_price_cents=cents, available=True) for k, v in checked.items()])
    return dict(price_cents=cents, unit_price=unit, last_updated=observed_at, sku=m["sku"], url=m["source_url"],
                is_discount=bool(promotion), observation=evidence)


def live_pages(shop, matches):
    ab = shop == "ab_vasilopoulos"
    script = "verify-ab-pickups.cjs" if ab else "verify-pack-pages.cjs"
    payload = matches if ab else {"retailer": shop, "matches": matches}
    run = subprocess.run(["node", str(ROOT / "scripts" / script)], input=json.dumps(payload), text=True,
                         timeout=120, capture_output=True, check=True)
    return json.loads(run.stdout)


def resolve(rows, fetch=live_pages, fetch_extra=live_checks):
    registry, claimed = {}, {}
    for filename in ("verified-retailer-matches.csv", "verified-price-tie-matches.csv"):
        with (ROOT / "config" / filename).open(newline="") as f:
            for m in csv.DictReader(f):
                shop = "ab_vasilopoulos" if m["retailer"] == "ab" else m["retailer"]
                key = shop, m["product_id"]
                if key in registry or (shop, m["sku"]) in claimed:
                    raise ValueError("Duplicate reviewed retailer product")
                registry[key] = m
                claimed[shop, m["sku"]] = m["product_id"]
    answers, queues = [], defaultdict(list)
    for i, row in enumerate(rows):
        shop = row["retailer"]
        result = dict(id=row["id"], retailer=shop, reason="no_reviewed_pack")
        answers.append(result)
        m = registry.get((shop, row["id"]))
        if shop in CAMPAIGNS or (not m and shop in ORIGINS):
            if row.get("unique_name") is False:
                result["reason"] = "ambiguous_catalogue_name"
                continue
            if (row["name"] != row["previous_name"] or not row.get("unique_name") or
                    type(row["quantity"]) not in (int, float) or row["quantity"] <= 0):
                result["reason"] = "identity_changed"
                continue
            if not explicit_pack(row["name"]) or not row.get("brand"):
                result["reason"] = "no_exact_pack_identity"
                continue
            m = dict(catalogue_name=row["name"], quantity=str(row["quantity"]), unit=row["unit"],
                     product_id=row["id"], brand=row["brand"])
            result["reason"] = "deferred"
            queues[shop].append((i, m))
            continue
        if not m or (shop not in SITES and shop not in ORIGINS):
            continue
        url = urlsplit(m["source_url"])
        if (type(row["quantity"]) not in (int, float) or row["name"] != row["previous_name"] or (row["name"], row["unit"]) != (m["catalogue_name"], m["unit"])
                or Decimal(str(row["quantity"])) != Decimal(m["quantity"])
                or url.scheme + "://" + url.netloc != (SITES.get(shop) or ORIGINS[shop])):
            result["reason"] = "identity_changed"
            continue
        result["reason"] = "deferred"
        queues[shop].append((i, m))

    def check_queue(item):
        shop, queue = item
        limit = 4 if shop == "ab_vasilopoulos" else 8
        if shop in CAMPAIGNS:
            limit = len(queue)  # One official campaign read serves every tie for this retailer.
        queue.sort(key=lambda item: item[1].get("sku") or item[1]["product_id"])
        # The hour selects a different slice when more packs need checking than fit in one run.
        offset = (int(datetime.now(timezone.utc).timestamp() // 3600) * limit) % len(queue) if len(queue) > limit else 0
        batch = (queue[offset:] + queue[:offset])[:limit]
        started = datetime.now(timezone.utc)
        try:
            reader = fetch_extra if shop in ORIGINS else fetch
            records = reader(shop, [m for _, m in batch])
        except (subprocess.SubprocessError, RuntimeError, ImportError, OSError, ValueError, KeyError, TypeError) as error:
            reason = "retailer_access_restricted" if getattr(error, "status", None) in {401, 403, 429} else "storefront_unavailable"
            records = [{"site_wide": True, "reason": reason}]
        now = datetime.now(timezone.utc)
        for i, m in batch:
            try:
                offer = (verified_offer(shop, m, rows[i], records, started, now) if shop in ORIGINS
                         else verify(m, rows[i], records, started, now))
            except (ValueError, TypeError, KeyError, ArithmeticError, ImportError, RuntimeError):
                offer = None
            if offer and claimed.get((shop, offer["sku"]), rows[i]["id"]) != rows[i]["id"]:
                offer = None
            if offer:
                answers[i].pop("reason")
                answers[i]["offer"] = offer
            else:
                default = "storefront_unconfirmed"
                if shop in CAMPAIGNS and not any(pack_name_key(r.get("name", "")) == pack_name_key(rows[i]["name"])
                                                 for r in records):
                    default = "no_current_campaign_pack"
                answers[i]["reason"] = next((r["reason"] for r in records if r.get("site_wide")), default)
    # A slow retailer must not delay independent requests to every other chain.
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(check_queue, queues.items()))
    return answers


if __name__ == "__main__":
    print(json.dumps(resolve(json.load(sys.stdin)), allow_nan=False))
