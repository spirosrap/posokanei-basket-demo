import { sourceTime, updatedPriceStats } from "./partial-catalog.mjs";

export function canUseFirefoxFallback(code) {
  return ["upstream_http_403", "upstream_http_500", "upstream_http_502", "upstream_http_503",
    "upstream_http_504", "upstream_timeout", "upstream_connection_failed"].includes(code);
}

// Preserve newer observations for the same pack, including prices checked directly at the retailer.
export function reconcileFullCatalogue(snapshot, previous, now = Date.now()) {
  const before = new Map(previous.products.map(p => [p.id, p]));
  const observed = Date.parse(snapshot.generated_at);
  if (!Number.isFinite(observed) || observed <= Date.parse(previous.generated_at) || observed > now + 60000) {
    throw Error("The full catalogue observation is stale or has an invalid timestamp");
  }
  const cutoff = observed + 86400000;
  for (const product of snapshot.products) {
    const prior = before.get(product.id);
    const offers = new Map((prior?.retailer_prices || []).map(o => [o.country + "/" + o.retailer, o]));
    let recalculate = false;
    product.retailer_prices = product.retailer_prices.map(offer => {
      const old = offers.get(offer.country + "/" + offer.retailer);
      const time = sourceTime(offer.last_updated);
      if (!Number.isFinite(time) || time > cutoff || !Number.isFinite(offer.price) || offer.price <= 0) {
        throw Error("Invalid price or source date for " + product.id + "/" + offer.retailer);
      }
      if (!old) return offer;
      const oldTime = sourceTime(old.last_updated);
      if (old.price !== offer.price && (prior.unit !== product.unit || prior.unit_quantity !== product.unit_quantity)) {
        throw Error("Price and pack size both changed for " + product.id);
      }
      if (Number.isFinite(oldTime) && (oldTime > time || (oldTime === time && (old.price !== offer.price || old.source_kind === "retailer_storefront")))) {
        if (prior.unit !== product.unit || prior.unit_quantity !== product.unit_quantity) throw Error("Cannot carry a price across a pack-size change");
        if (offer.price !== old.price || offer.price_normalized !== old.price_normalized) recalculate = true;
        return old;
      }
      if (!Number.isFinite(oldTime) && old.price !== offer.price) throw Error("Missing previous source time for a conflicting price on " + product.id);
      return offer;
    });
    if (recalculate) product.price_stats = updatedPriceStats(product.price_stats, product.retailer_prices);
  }
  return snapshot;
}
