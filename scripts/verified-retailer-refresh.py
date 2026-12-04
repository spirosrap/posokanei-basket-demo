"""Merge recent retailer observations into reviewed offers on an existing catalogue."""
import argparse
import csv
import json
import sqlite3
import subprocess
import sys
from collections import Counter
from contextlib import closing
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from urllib.parse import urljoin
from urllib.robotparser import RobotFileParser

ROOT = Path(__file__).resolve().parents[1]
SHOPS = {"ab": ("ab_vasilopoulos", "https://www.ab.gr/api/v1/"),
         "market_in": ("market_in", "https://www.market-in.gr"),
         "halkiadakis": ("halkiadakis", "https://xalkiadakis.gr")}
BRANCHES = {"ΜΕΤΣ Λ. ΒΟΥΛΙΑΓΜΕΝΗΣ", "ΘΕΣ/ΝΙΚΗ ΛΕΥΚΟΣ ΠΥΡΓΟΣ", "ΠΑΤΡΑ 1 ΑΚΤΗ ΔΗΜΑΙΩΝ"}
MAX_AGE = timedelta(minutes=90)


def stamp(value):
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return result if result.tzinfo else result.replace(tzinfo=timezone.utc)
    except (ValueError, AttributeError, TypeError):
        return None


def fresh(value, now):
    instant = stamp(value)
    return instant is not None and now - MAX_AGE <= instant <= now


def reviewed_matches(path):
    with path.open(newline="", encoding="utf-8") as f:
        matches = list(csv.DictReader(f))
    if len({(m["retailer"], m["sku"]) for m in matches}) != len(matches) or len({
            (m["retailer"], m["product_id"]) for m in matches}) != len(matches):
        raise ValueError("Duplicate reviewed offer")
    return matches


def hourly_quotes(database, now):
    quotes = {}
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        for retailer, (_, source) in SHOPS.items():
            snap = db.execute("SELECT * FROM snapshots WHERE retailer=? ORDER BY id DESC LIMIT 1",
                              (retailer,)).fetchone()
            if not snap or snap["source_kind"] != "retailer_storefront" or snap["source_ref"] != source:
                continue
            if not fresh(snap["published_at"], now) or not fresh(snap["observed_at"], now):
                continue
            rows = db.execute("SELECT * FROM quotes WHERE snapshot_id=?", (snap["id"],)).fetchall()
            if len(rows) != snap["quote_count"] or any(row["retailer"] != retailer for row in rows):
                continue
            for row in rows:
                quotes[retailer, row["sku"]] = dict(row)
    return quotes


def supplemental_ab(matches):
    from pricefeed import ab
    http = ab.SourceHTTP(interval=1, timeout=8)
    policy = RobotFileParser()
    policy.parse(http.get(ab.ROBOT_URL, limit=200_000).decode().splitlines())
    if not policy.can_fetch(ab.USER_AGENT, ab.GRAPHQL_URL):
        raise ValueError("AB disallows this lookup")
    by_sku = {m["sku"]: m for m in matches if policy.can_fetch(ab.USER_AGENT, m["source_url"])}
    skus = list(by_sku)
    if len(skus) > 50:
        raise ValueError("AB supplemental lookup exceeds two batches")
    quotes = {}
    for start in range(0, len(skus), 25):
        batch = skus[start:start + 25]
        result = http.post_json(ab.GRAPHQL_URL, {"operationName": "GetProductsDetails", "query": ab.QUERY,
            "variables": {"productCodes": batch, "lang": "gr", "inStockOnly": False}}, "GetProductsDetails")
        if result.get("errors"):
            raise ValueError("AB did not return complete details")
        seen = set()
        for row in result["data"]["products"]["products"]:
            sku = str(row["code"])
            if sku in seen or sku not in batch:
                raise ValueError("Unexpected AB SKU")
            seen.add(sku)
            url = urljoin("https://www.ab.gr/", row["url"])
            if row.get("price") is None or url != by_sku[sku]["source_url"]:
                continue
            q = ab._quote(row, url, datetime.now(timezone.utc).isoformat())
            if q:
                quotes["ab", sku] = asdict(q)
    return quotes


def same_identity(m, q, p):
    return (p.get("name") == m["catalogue_name"] and p.get("unit") == m["unit"]
            and isinstance(p.get("unit_quantity"), (int, float))
            and Decimal(str(p["unit_quantity"])) == Decimal(m["quantity"]) > 0
            and q["name"] == m["source_name"] and (q["manufacturer"] or "") == m["manufacturer"]
            and (q.get("gtin") or "") == m["gtin"] and q["source_url"] == m["source_url"]
            and q["context"] == m["context"] and q["price_unit"] == m["price_unit"])


def verified_branches(m, q, evidence, now, baseline_time):
    current = {b["branch"]: b for b in sorted(evidence, key=lambda b: b["observed_at"])
               if b["sku"] == m["sku"] and b["branch"] in BRANCHES and fresh(b["observed_at"], now)
               and stamp(b["observed_at"]) > baseline_time
               and b["source_url"] == q["source_url"] and b["name"] == q["name"]
               and b["manufacturer"] == q["manufacturer"]}
    if len(current) >= 2 and all(b["price_cents"] == q["price_cents"] for b in current.values()):
        return [{"branch": b["branch"], "observed_at": b["observed_at"], "price_cents": b["price_cents"]}
                for b in current.values()]
    return []


def eligible(previous, matches, quotes, now, recent_checks=None):
    products = {p["id"]: p for p in previous["products"]}
    if len(products) != len(previous["products"]):
        raise ValueError("Duplicate catalogue product")
    last_full = stamp(previous.get("partial_refresh", {}).get("last_full_refresh_at") or previous["generated_at"])
    if not last_full or not (stamp(previous["generated_at"]) < now):
        raise ValueError("Invalid baseline time")
    eligible_rows = []
    for m in matches:
        key = m["retailer"], m["sku"]
        p = products.get(m["product_id"])
        q = quotes.get(key)
        if key == ("halkiadakis", "759") or not p or not q or not fresh(q["observed_at"], now):
            continue
        if (q["available"] != 1 or q["currency"] != "EUR" or type(q["price_cents"]) is not int
                or not 0 < q["price_cents"] <= 1000000 or not same_identity(m, q, p)):
            continue
        offers = [o for o in p["retailer_prices"] if o["retailer"] == SHOPS[key[0]][0] and o.get("country") == "GR"]
        if len(offers) != 1 or not offers[0].get("price"):
            continue
        o = offers[0]
        old = stamp(o.get("last_updated"))
        checked = (recent_checks or {}).get((p["id"], o["retailer"]), last_full)
        if not old or stamp(q["observed_at"]) <= max(last_full, old, checked):
            continue
        eligible_rows.append((m, p, o, q, max(last_full, old, checked)))
    return eligible_rows


def changed(o, q):
    return Decimal(str(o["price"])) * 100 != q["price_cents"]


def euros(value):
    return float(value.quantize(Decimal(".01"), rounding=ROUND_HALF_UP))


def merge(previous, rows, evidence, now):
    touched = set()
    repriced = {}
    shops = Counter()
    changed_prices = held = 0
    observed = []
    for m, p, o, q, baseline_time in rows:
        different = changed(o, q)
        checks = verified_branches(m, q, evidence, now, baseline_time) if different and m["retailer"] == "ab" else []
        if different and not checks:
            held += 1
            continue
        when = stamp(q["observed_at"]).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        info = {"context": q["context"], "observed_at": when}
        if checks:
            info["branch_checks"] = checks
        if different:
            price = Decimal(q["price_cents"]) / 100
            o.update(price=float(price), price_normalized=euros(price / Decimal(m["quantity"])),
                     is_discount=None, discount_percentage=None)
            changed_prices += 1
            repriced[p["id"]] = p
        o.update(last_updated=when, source_kind="retailer_storefront", retailer_sku=m["sku"],
                 source_url=q["source_url"], storefront_observation=info)
        touched.add(p["id"])
        shops[o["retailer"]] += 1
        observed.append(when)
    if not observed:
        return None
    for p in repriced.values():
        offers = [o for o in p["retailer_prices"] if o.get("country") == "GR" and (o.get("price") or 0) > 0]
        prices = [Decimal(str(o["price"])) for o in offers]
        units = [o["price_normalized"] for o in offers if (o.get("price_normalized") or 0) > 0]
        p["price_stats"].update(min_price=float(min(prices)), max_price=float(max(prices)),
                                avg_price=euros(sum(prices) / len(prices)),
                                min_unit_price=min(units, default=None), retailer_count=len(offers))
    base = previous["generated_at"]
    full = previous.get("partial_refresh", {}).get("last_full_refresh_at") or base
    previous["partial_refresh"] = dict(base_generated_at=base, last_full_refresh_at=full,
        observed_at=max(observed), source_kind="retailer_storefront", retailers=sorted(shops),
        retailer_offer_counts=dict(shops), matched_products=len(touched), matched_offers=len(observed),
        updated_offers=len(observed), changed_prices=changed_prices, held_price_differences=held)
    previous["generated_at"] = now.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return previous


def check_pickups(candidates, evidence_path, evidence, now):
    from pricefeed.ab import _one_pack_price
    if not candidates:
        return evidence
    # Rotate the bounded queue so a repeatedly unavailable pack cannot starve the others.
    candidates.sort(key=lambda m: m["sku"])
    start = (int(now.timestamp() // 3600) * 4) % len(candidates)
    selected = (candidates[start:] + candidates[:start])[:4]
    run = subprocess.run(["node", str(ROOT / "scripts/verify-ab-pickups.cjs")],
                         input=json.dumps(selected), text=True, capture_output=True, timeout=120, check=True)
    allowed = {m["sku"]: m for m in selected}
    new = []
    for b in json.loads(run.stdout):
        m = allowed[b["sku"]]
        if (b["branch"] not in BRANCHES or b["source_url"] != m["source_url"] or b["name"] != m["source_name"]
                or b["manufacturer"] != m["manufacturer"] or b["price"]["currencyIso"] != "EUR"
                or b["price"]["unit"] != m["price_unit"]):
            continue
        cents = _one_pack_price(b["price"], b["terms"], b["observed_at"])
        if cents is not None:
            new.append({k: b[k] for k in ("sku","branch","source_url","name","manufacturer","observed_at")}
                       | {"price_cents": cents})
    saved = [b for b in evidence if fresh(b["observed_at"], now)] + new
    evidence_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = evidence_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(saved, ensure_ascii=False))
    tmp.replace(evidence_path)
    return saved


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "database", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--previous-check", type=Path)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    now = datetime.now(timezone.utc)
    matches = reviewed_matches(ROOT / "config/verified-retailer-matches.csv")
    previous = json.loads(args.baseline.read_bytes())
    if previous.get("source") != "https://api.posokanei.gov.gr":
        raise ValueError("Unexpected catalogue source")
    quotes = hourly_quotes(args.database, now)
    extra = [m for m in matches if m["supplemental"] == "1" and (m["retailer"], m["sku"]) not in quotes]
    if not args.offline and extra:
        try:
            quotes.update(supplemental_ab(extra))
        except Exception as error:
            print(f"Additional AB batch unavailable: {error}", file=sys.stderr)
    now = datetime.now(timezone.utc)
    prior_times = {}
    if args.previous_check:
        receipt = json.loads(args.previous_check.read_bytes())
        if receipt["catalog_generated_at"] != previous["generated_at"]:
            raise ValueError("Retailer check belongs to another generation")
        for group in receipt["observations"]:
            for pid in group["product_ids"]:
                prior_times[pid, group["retailer"]] = stamp(group["observed_at"])
        if len(prior_times) != receipt["matched_offers"] or any(t is None for t in prior_times.values()):
            raise ValueError("Invalid prior retailer observation times")
    rows = eligible(previous, matches, quotes, now, prior_times)
    evidence_path = ROOT / ".cache/verified-retailer-pickups.json"
    evidence = json.loads(evidence_path.read_bytes()) if evidence_path.exists() else []
    candidates = [m for m, _, o, q, baseline_time in rows if m["retailer"] == "ab" and changed(o, q)
                  and not verified_branches(m, q, evidence, now, baseline_time)]
    if candidates and not args.offline:
        try:
            evidence = check_pickups(candidates, evidence_path, evidence, now)
        except Exception as error:
            print(f"Pickup confirmation unavailable: {error}", file=sys.stderr)
    now = datetime.now(timezone.utc)
    merged = merge(previous, [row for row in rows if fresh(row[3]["observed_at"], now)], evidence, now)
    if not merged:
        raise SystemExit("No newer verified retailer observations.")
    args.output.write_text(json.dumps(merged, ensure_ascii=False, separators=(",", ":")))
    print(json.dumps(merged["partial_refresh"], ensure_ascii=False))


if __name__ == "__main__":
    main()
