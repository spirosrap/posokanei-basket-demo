import test from "node:test";
import assert from "node:assert/strict";
import { isPublishedPartialReceipt, mergeFoodPages } from "../scripts/partial-catalog.mjs";
import { annotatePriceChanges } from "../scripts/price-change-history.mjs";

const category = "fb7311d1172f411dba075194a4120689";
const old = "2020-04-01T00:00:00", fresh = "2020-04-02T00:00:00";
const observed = "2020-04-02T15:00:00Z";
const offer = (retailer, price, last_updated = old) => ({ retailer, country: "GR", price, last_updated });
const product = (id, ...offers) => ({ id, category_ids: [category], retailer_prices: offers });
const page = (...products) => ({ page: 1, page_size: 100, total: products.length, products });

test("a partial refresh keeps missing products, missing offers, their dates, and existing outages", () => {
  const kept = { ...offer("other", 4), price_history: [{ price: 4, observed_at: "2020-03-01" }] };
  const saved = { generated_at: old + "Z", availability: { unavailable_retailers: [{ id: "absent" }] },
    products: [product("bread", offer("shop", 2.5), kept), product("milk", offer("shop", 1))] };
  const live = page(product("bread", offer("shop", 2.25, fresh), offer("absent", 3, fresh)));
  const merged = mergeFoodPages(saved, [live], observed);
  assert.deepEqual(merged.availability, saved.availability);
  assert.deepEqual(merged.products[1], saved.products[1]);
  assert.equal(merged.products[0].retailer_prices.length, 2);
  assert.equal(merged.products[0].price_stats.min_price, 2.25);
  const annotated = annotatePriceChanges(merged, saved).snapshot;
  assert.equal(annotated.products[0].retailer_prices[0].price_change.previous_price, 2.5);
  assert.deepEqual(annotated.products[0].retailer_prices[1], kept);
  assert.equal(merged.partial_refresh.last_full_refresh_at, saved.generated_at);
  assert.equal(mergeFoodPages(merged, [live], "2020-04-02T16:00:00Z"), null);
  const next = mergeFoodPages(merged, [page(product("milk", offer("shop", 1.1, fresh)))], "2020-04-02T17:00:00Z");
  assert.equal(next.partial_refresh.last_full_refresh_at, saved.generated_at);
  assert.equal(saved.products[0].retailer_prices[0].price, 2.5);
});

test("only newer, priced Greek offers with matching identities can change the baseline", () => {
  const saved = { generated_at: old + "Z", products: [product("bread", offer("shop", 2.5, fresh))] };
  for (const item of [offer("shop", 1, old), offer("shop", 1, fresh), offer("shop", 0, fresh),
    offer("shop", 1, "bad date"), { ...offer("shop", 1, fresh), country: "CY" }, offer("other", 1, fresh)]) {
    assert.equal(mergeFoodPages(saved, [page(product("bread", item))], observed), null);
  }
  assert.throws(() => mergeFoodPages(saved, [page(product("bread"), product("bread"))], observed), /duplicate/);
  assert.throws(() => mergeFoodPages(saved, [{ ...page(product("bread")), page: 2 }], observed), /page/);
});

test("a second available page contributes its offers even if subsequent pages fail", () => {
  const products = Array.from({ length: 100 }, (_, i) => product(String(i)));
  const saved = { generated_at: old + "Z", products: [product("next", offer("shop", 2))] };
  const pages = [{ ...page(...products), total: 101 }, { ...page(product("next", offer("shop", 3, fresh))), page: 2, total: 101 }];
  const result = mergeFoodPages(saved, pages, observed);
  assert.equal(result.partial_refresh.pages_read, 2);
  assert.equal(result.products[0].retailer_prices[0].price, 3);
});

test("an updated source date preserves the complete history when the price is unchanged", () => {
  const savedOffer = { ...offer("shop", 2), price_history: [{ price: 1.9, observed_at: "2020-02-15" }, { price: 2, observed_at: old }] };
  const saved = { generated_at: old + "Z", products: [product("bread", savedOffer)] };
  const merged = mergeFoodPages(saved, [page(product("bread", offer("shop", 2, fresh)))], observed);
  const published = annotatePriceChanges(merged, saved).snapshot.products[0].retailer_prices[0];
  assert.equal(published.last_updated, fresh);
  assert.deepEqual(published.price_history, savedOffer.price_history);
});


test("partial success requires the published generation and matching offer evidence", () => {
  const partial = { observed_at: observed, last_full_refresh_at: old, updated_offers: 3 };
  const meta = { generated_at: observed, partial_refresh: partial };
  const receipt = { status: "partial", generated_at: old, published_at: observed, partial_refresh: partial };
  assert.equal(isPublishedPartialReceipt(receipt, meta), true);
  assert.equal(isPublishedPartialReceipt({ ...receipt, status: "failed", error_code: "catalog_partial_refresh" }, meta), true);
  assert.equal(isPublishedPartialReceipt({ ...receipt, status: "failed", error_code: "upstream_timeout" }, meta), false);
  assert.equal(isPublishedPartialReceipt({ ...receipt, published_at: old }, meta), false);
  assert.equal(isPublishedPartialReceipt({ ...receipt, partial_refresh: { ...partial, updated_offers: 0 } }, meta), false);
});
