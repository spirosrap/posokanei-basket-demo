import assert from "node:assert/strict";
import test from "node:test";
import { collectGreekCatalogue } from "../scripts/download-firefox-catalog.mjs";
import { canUseFirefoxFallback, reconcileFullCatalogue, validatePosokaneiCatalogue } from "../scripts/reconcile-full-catalog.mjs";
import { annotatePriceChanges } from "../scripts/price-change-history.mjs";

const offer = (price = 2, time = "2026-12-04T00:00:00") => ({ retailer: "shop", country: "GR", price, last_updated: time });
const product = (id, entry = offer()) => ({ id, name: id, unit: "kg", unit_quantity: 1, category_ids: ["food"], retailer_prices: [entry] });
function source(rows, modify = p => p) {
  return async path => {
    if (path.startsWith("/meta/stats")) return { active_products: rows.length };
    if (path.startsWith("/meta/retailers")) return { retailers: [{ id: "shop" }] };
    if (path.startsWith("/meta/categories")) return { categories: [{ category_id: "food", category_name: "Food", depth: 0, product_count: rows.length }] };
    const n = Number(new URL(path, "https://example.org").searchParams.get("page"));
    return modify({ page: n, page_size: 100, total: rows.length, has_next: n * 100 < rows.length, products: rows.slice((n - 1) * 100, n * 100) });
  };
}
test("Firefox fallback is limited to ordinary upstream download failures", () => {
  for (const code of ["upstream_http_403", "upstream_http_502", "upstream_timeout"]) assert.ok(canUseFirefoxFallback(code));
  for (const code of ["ok", "upstream_http_401", "upstream_http_429", "catalog_coverage_degraded", "publication_timeout"]) assert.equal(canUseFirefoxFallback(code), false);
});
test("Firefox checks every page and rejects duplicate IDs, gaps and incomplete retailer offers", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => product(String(i)));
  const snap = await collectGreekCatalogue(source(rows));
  assert.equal(snap.products.length, 101);
  assert.equal(snap.collection_page_count, 2);
  await assert.rejects(collectGreekCatalogue(source([...rows, rows[0]])), /Duplicate/);
  await assert.rejects(collectGreekCatalogue(source(rows, p => ({ ...p, products: [] }))));
  await assert.rejects(collectGreekCatalogue(source([product("1", { ...offer(), last_updated: "" })])), /source time/);
});
test("a full refresh retains a later verified offer and accepts newer upstream prices", () => {
  const raw = { generated_at: "2026-12-04T18:00:00Z", products: [product("a"), product("b")] };
  const direct = { ...offer(3, "2026-12-04T14:00:00Z"), source_kind: "retailer_storefront" };
  const previous = { products: [product("a", direct), product("b", offer(4, "2026-12-03T00:00:00"))] };
  const merged = reconcileFullCatalogue(raw, previous, Date.parse(raw.generated_at));
  assert.equal(merged.products[0].retailer_prices[0], direct);
  assert.equal(merged.products[0].price_stats.min_price, 3);
  assert.equal(merged.products[1].retailer_prices[0].price, 2);
});

test("equal-time price conflicts are held while a newly observed retailer is included", () => {
  const original = offer(2);
  const sameTimeConflict = offer(3);
  const addition = { ...offer(4), retailer: "another-shop" };
  const candidate = product("a", sameTimeConflict);
  candidate.retailer_prices.push(addition);
  const time = "2026-12-04T18:00:00Z";
  const result = reconcileFullCatalogue({ generated_at: time, products: [candidate] },
    { products: [product("a", original)] }, Date.parse(time));
  assert.deepEqual(result.products[0].retailer_prices, [original, addition]);
  assert.equal(result.products[0].price_stats.min_price, 2);
  assert.equal(result.products[0].price_stats.max_price, 4);
});

test("a later PosoKanei collection supplies every displayed price even at the same offer timestamp", () => {
  const generated = "2026-12-04T18:00:00Z";
  const previous = { generated_at: "2026-12-04T17:00:00Z", products: [
    product("a", { ...offer(9, "2026-12-04T15:00:00"), source_kind: "retailer_storefront" }),
    product("b", offer(3)),
  ] };
  for (const collection_method of ["direct_api", "firefox_fallback"]) {
    const current = { generated_at: generated, source: "https://api.posokanei.gov.gr",
      collection_method, products: [product("a", offer(2)), product("b", offer(2))] };
    validatePosokaneiCatalogue(current, previous.generated_at, Date.parse(generated));
    const { snapshot } = annotatePriceChanges(current, previous);
    assert.deepEqual(snapshot.products[0].retailer_prices, [offer(2)]);
    const revised = snapshot.products[1].retailer_prices[0];
    assert.equal(revised.price, 2);
    assert.equal(revised.last_updated, offer().last_updated);
    assert.equal(revised.price_change.previous_price, 3);
    assert.throws(() => validatePosokaneiCatalogue({ ...current, products: previous.products }, previous.generated_at, Date.parse(generated)), /Invalid PosoKanei offer/);
    assert.throws(() => validatePosokaneiCatalogue(current, generated, Date.parse(generated)), /observation time/);
  }
});
