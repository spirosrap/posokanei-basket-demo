"""Export the public Greek PosoKanei catalogue as gzipped JSON on stdout."""

import datetime
import gzip
import json
import shutil
import subprocess
import sys
import time
from urllib.parse import urlencode
from urllib.request import urlopen
from urllib.error import HTTPError, URLError


ORIGIN = "https://api.posokanei.gov.gr"


class TransientFetchError(RuntimeError):
    """A network failure or temporary server error for a public request."""


TRANSIENT_HTTP = {500, 502, 503, 504}


def fetch(path, *, attempts=3, timeout=25, **params):
    url = ORIGIN + path + ("?" + urlencode(params) if params else "")
    if not shutil.which("wget"):
        try:
            with urlopen(url, timeout=timeout) as response:
                return json.load(response)
        except HTTPError as exc:
            error_type = TransientFetchError if exc.code in TRANSIENT_HTTP else RuntimeError
            raise error_type(f"{path} returned HTTP {exc.code}") from exc
        except (TimeoutError, URLError) as exc:
            raise TransientFetchError(f"Connection to {path} failed: {exc}") from exc
    for attempt in range(attempts):
        response = subprocess.run(
            ["wget", "--server-response", f"--timeout={timeout}", "--tries=1", "--no-verbose", "-O", "-", url],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if not response.returncode:
            return json.loads(response.stdout)
        statuses = [line.split()[1] for line in response.stderr.decode(errors="replace").splitlines()
                    if line.strip().startswith("HTTP/") and len(line.split()) > 1]
        status = statuses[-1] if statuses else None
        if attempt + 1 < attempts and ((status and int(status) in TRANSIENT_HTTP)
                            or (not status and response.returncode == 4)):
            time.sleep((2, 5)[attempt])
            continue
        if status:
            error_type = TransientFetchError if int(status) in TRANSIENT_HTTP else RuntimeError
            raise error_type(f"{path} returned HTTP {status}")
        if response.returncode == 4:
            detail = response.stderr.decode(errors="replace")
            reason = "request timed out" if "timed out" in detail.lower() else "network connection failed"
            raise TransientFetchError(f"{path} {reason}")
        raise RuntimeError(f"wget failed for {path} with exit code {response.returncode}")


def export():
    try:
        stats = fetch("/meta/stats", attempts=1)
    except TransientFetchError:
        print("Summary counts unavailable; collecting product pages.", file=sys.stderr, flush=True)
        stats = {}
    categories = fetch("/meta/categories")["categories"]
    retailers = fetch("/meta/retailers", countries="GR")["retailers"]
    roots = [row for row in categories if row["depth"] == 0]
    if not roots:
        raise ValueError("No root categories")
    products, coverage = {}, []
    for root in roots:
        group = {}
        page = 1
        while True:
            result = fetch("/products", category=root["category_id"], countries="GR",
                           sort_by="name", sort_order="asc", page=page, page_size=100)
            if result["page"] != page or page > 1000:
                raise ValueError("Invalid page: " + str(page))
            for row in result["products"]:
                group[row["id"]] = row
            if not result["has_next"]:
                break
            if not result["products"]:
                raise ValueError("Empty intermediate page")
            page += 1
            time.sleep(0.25)
        if len(group) != result["total"]:
            raise ValueError(f"{root['category_name']}: {len(group)} unique vs {result['total']} reported")
        products.update(group)
        coverage.append(dict(category_id=root["category_id"], category_name=root["category_name"],
                             product_count=len(group)))
        print(f"{len(coverage)}/{len(roots)} categories; {len(products)} unique products",
              file=sys.stderr, flush=True)
    if not products or sum(r["product_count"] for r in coverage) != len(products):
        raise ValueError("Root totals do not match the unique catalogue")
    collected_at = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if not isinstance(stats, dict):
        raise ValueError("Unexpected catalogue summary format")
    if not {"total_products", "active_products", "retailer_count", "products_on_discount"} <= stats.keys():
        retailer_ids = sorted({row["id"] for row in retailers})
        stats = dict(stats, total_products=len(products), active_products=len(products),
                     retailers=retailer_ids, retailer_count=len(retailer_ids),
                     products_on_discount=sum(any(offer.get("is_discount") is True
                                                  for offer in row["retailer_prices"])
                                              for row in products.values()),
                     timestamp=collected_at, counts_source="collected_catalogue")
    snapshot = dict(source=ORIGIN, generated_at=collected_at,
                    stats=stats, categories=categories, retailers=retailers,
                    coverage=dict(schema_version=1, root_categories=coverage),
                    products=sorted(products.values(), key=lambda r: (r["name"], r["id"])))
    return snapshot


def collect_food_pages():
    pages = []
    # Leave enough time to deliver a verified prefix within the runner's ten-minute limit.
    deadline = time.monotonic() + 450
    page_number = 1
    while time.monotonic() < deadline:
        try:
            page = fetch("/products", attempts=1, timeout=120,
                         category="fb7311d1172f411dba075194a4120689", countries="GR",
                         page=page_number, page_size=100)
        except TransientFetchError:
            if not pages:
                raise
            break
        if page.get("page") != page_number or not isinstance(page.get("has_next"), bool):
            raise ValueError("Unexpected food page number or pagination metadata")
        pages.append(page)
        if not page["has_next"]:
            break
        page_number += 1
        time.sleep(0.25)
    return pages


if __name__ == "__main__":
    if sys.argv[1:] == ["--food-page"]:
        snapshot = collect_food_pages()
    else:
        snapshot = export()
    with gzip.GzipFile(fileobj=sys.stdout.buffer, mode="wb") as out:
        out.write(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode())
