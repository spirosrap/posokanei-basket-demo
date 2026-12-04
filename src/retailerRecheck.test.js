import test from "node:test";
import assert from "node:assert/strict";
import { retailerRecheck, recheckTimesAdvance } from "../scripts/retailer-recheck.mjs";

function catalog(base, observed, generated, price = 2.10) {
  return { generated_at: generated, partial_refresh: { source_kind: "retailer_storefront", updated_offers: 1,
    changed_prices: 0, held_price_differences: 0, observed_at: observed, base_generated_at: base,
    retailer_offer_counts: { shop: 1 } }, products: [{ id: "item", retailer_prices: [
    { country: "GR", retailer: "shop", source_kind: "retailer_storefront", retailer_sku: "001", price,
      source_url: "https://retailer.example/item", last_updated: observed,
      storefront_observation: { context: "shop", observed_at: observed } },
  ] }] };
}
const first = catalog("2026-12-04T12:00:00Z", "2026-12-04T12:45:00Z", "2026-12-04T13:03:00Z");
const next = catalog(first.generated_at, "2026-12-04T13:45:00Z", "2026-12-04T14:03:00Z");

test("a quiet hour carries exact offer times without creating a new catalogue generation", () => {
  const receipt = retailerRecheck(first, next);
  assert.equal(receipt.catalog_generated_at, first.generated_at);
  assert.deepEqual(receipt.observations, [{ retailer: "shop", observed_at: next.partial_refresh.observed_at, product_ids: ["item"] }]);
  assert.equal(recheckTimesAdvance(receipt, receipt), false);
  const later = structuredClone(receipt);
  later.observations[0].observed_at = "2026-12-04T14:45:00Z";
  assert.equal(recheckTimesAdvance(receipt, later), true);
  assert.equal(recheckTimesAdvance(later, receipt), false);
});

test("rebuild when a price, offer set, source, or Athens calendar date changes", () => {
  for (const mutate of [
    row => { row.products[0].retailer_prices[0].price = 2.22; },
    row => { row.products[0].retailer_prices[0].retailer_sku = "999"; },
    row => { row.products[0].id = "other"; },
    row => { row.partial_refresh.held_price_differences = 1; },
    row => { row.generated_at = "2026-12-04T22:01:00Z"; },
  ]) {
    const candidate = structuredClone(next);
    mutate(candidate);
    assert.equal(retailerRecheck(first, candidate), null);
  }
});
