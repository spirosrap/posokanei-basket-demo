import assert from "node:assert/strict";
import test from "node:test";
import { reconcileWithStorefronts } from "../scripts/verify-price-ties.mjs";
import { annotatePriceChanges } from "../scripts/price-change-history.mjs";

const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10) + "T00:00:00";
const later = day.replace("T00", "T02") + "Z";
function catalogue(prices, times, age) {
  return { generated_at: new Date(Date.now() - age).toISOString(), products: [{
    id: "pack", name: "Yoghurt 3 x 190g", unit: "kg", unit_quantity: 0.19,
    retailer_prices: prices.map((price, i) => ({ retailer: "shop" + i, country: "GR",
      price, last_updated: times[i], price_normalized: 10 })),
  }] };
}

test("full refresh resolves exact ties only, preserves newer prices and records the storefront pack", async () => {
  const prev = catalogue([3.1, 7, 5], [day, day, later], 1000);
  const raw = catalogue([3.18, 8, 6], [day, day, day], 500);
  const result = await reconcileWithStorefronts(raw, prev, async rows => {
    assert.deepEqual(rows.map(r => r.retailer), ["shop0", "shop1"]);
    return [{ ...rows[0], offer: { price_cents: 318, unit_price: 5.58, sku: "123", url: "https://shop.example/123",
      last_updated: new Date().toISOString(), is_discount: false, observation: { pack_quantity: 0.57, unit_price: 5.58 } } },
      { id: "pack", retailer: "shop1", reason: "no_reviewed_pack" }];
  });
  const priced = annotatePriceChanges(result, prev).snapshot;
  assert.deepEqual(priced.products[0].retailer_prices.map(o => o.price), [3.18, 7, 5]);
  assert.equal(priced.products[0].price_stats.min_price, 3.18);
  assert.equal(priced.products[0].retailer_prices[0].price_normalized, 5.58);
  assert.deepEqual(priced.price_tie_checks, { conflicts: 2, confirmed: 1, held: 1, held_reasons: { no_reviewed_pack: 1 } });
  assert.equal(priced.partial_refresh, undefined);
  assert.equal(priced.products[0].retailer_prices[0].storefront_observation.feed_updated_at, day);
  const revised = catalogue([3.39], [day], 0);
  let checks = 0;
  await reconcileWithStorefronts(revised, priced, async rows => {
    checks += rows.length;
    return rows.map(r => ({ ...r, reason: "storefront_unconfirmed" }));
  });
  assert.equal(checks, 1);
  assert.equal(revised.products[0].retailer_prices[0].price, 3.18);
});

test("a retained price survives unavailable retailers, a wrong identifier or stale evidence", async () => {
  for (const answer of [undefined, { id: "another", retailer: "shop0" }, { id: "pack", retailer: "shop0",
    offer: { price_cents: 318, unit_price: 5.58, last_updated: day } }]) {
    const old = catalogue([3.1], [day], 1000);
    const result = await reconcileWithStorefronts(catalogue([3.18], [day], 500), old, async () => {
      if (!answer) throw Error("Storefront timeout");
      return [answer];
    });
    assert.equal(result.products[0].retailer_prices[0], old.products[0].retailer_prices[0]);
    assert.equal(result.price_tie_checks.held, 1);
  }
});

test("ordinary refreshes and stale feed replays do no retailer work", async () => {
  const old = catalogue([3.18, 2], [later, day], 1000);
  const result = await reconcileWithStorefronts(catalogue([3.1, 2], [day, day], 500), old, assert.fail);
  assert.deepEqual(result.products[0].retailer_prices.map(o => o.price), [3.18, 2]);
  assert.equal(result.price_tie_checks, undefined);
});

test("an older Greek offer without country is still checked, and duplicate store rows are rejected", async () => {
  const old = catalogue([3.1], [day], 1000);
  delete old.products[0].retailer_prices[0].country;
  let requests = 0;
  const result = await reconcileWithStorefronts(catalogue([3.18], [day], 500), old, async rows => {
    requests += rows.length;
    return rows.map(r => ({ ...r, reason: "storefront_unconfirmed" }));
  });
  assert.equal(requests, 1);
  assert.equal(result.products[0].price_stats.min_price, 3.1);
  const ambiguous = catalogue([3.18], [day], 500);
  ambiguous.products[0].retailer_prices.push({ ...ambiguous.products[0].retailer_prices[0] });
  await assert.rejects(reconcileWithStorefronts(ambiguous, old, assert.fail), /Ambiguous retailer/);
});

test("an earlier storefront correction learns the feed date when both prices agree", async () => {
  const old = catalogue([3.18], [later], 1000);
  Object.assign(old.products[0].retailer_prices[0], {
    source_kind: "retailer_storefront", storefront_observation: { unit_price: 5.58 },
  });
  const result = await reconcileWithStorefronts(catalogue([3.18], [day], 500), old, assert.fail);
  const offer = result.products[0].retailer_prices[0];
  assert.equal(offer.storefront_observation.feed_updated_at, day);
  assert.equal(offer.last_updated, later);
  assert.equal(old.products[0].retailer_prices[0].storefront_observation.feed_updated_at, undefined);
});

test("campaign names must be unique across the retailer's complete Greek assortment", async () => {
  const previous = catalogue([2], [day], 1000);
  const fresh = catalogue([3], [day], 500);
  for (const s of [previous, fresh]) {
    const p = s.products[0];
    Object.assign(p, { name: "Brand rice 500g", brand: "Brand" });
    p.retailer_prices[0].retailer = "lidl";
    const other = structuredClone(p);
    Object.assign(other, { id: "another", name: "BRAND Rice 500 gr" });
    other.retailer_prices[0].price = 5;
    s.products.push(other);
  }
  const out = await reconcileWithStorefronts(fresh, previous, async rows => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].brand, "Brand");
    assert.equal(rows[0].unique_name, false);
    return rows.map(row => ({ ...row, reason: "ambiguous_catalogue_name" }));
  });
  assert.equal(out.products[0].retailer_prices[0].price, 2);
  assert.equal(out.price_tie_checks.held, 1);
});
