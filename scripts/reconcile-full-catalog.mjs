import { sourceTime, updatedPriceStats } from "./partial-catalog.mjs";

export function canUseFirefoxFallback(code) {
  return ["upstream_http_403", "upstream_http_500", "upstream_http_502", "upstream_http_503",
    "upstream_http_504", "upstream_timeout", "upstream_connection_failed"].includes(code);
}

const countryOf = offer => String(offer.country || "GR").toUpperCase();
const offerKey = offer => countryOf(offer) + "/" + offer.retailer;

// Publication uses the prices and source timestamps from this PosoKanei observation.
export function validatePosokaneiCatalogue(snapshot, previousGeneratedAt, now = Date.now()) {
  const observed = Date.parse(snapshot.generated_at);
  if (snapshot.source !== "https://api.posokanei.gov.gr" || !Array.isArray(snapshot.products) ||
      !Number.isFinite(observed) || observed > now + 60000 ||
      (previousGeneratedAt && !(observed > Date.parse(previousGeneratedAt)))) {
    throw Error("Invalid PosoKanei catalogue source or observation time");
  }
  if (snapshot.partial_refresh?.source_kind === "retailer_storefront") {
    throw Error("Cannot publish a retailer storefront refresh");
  }
  for (const product of snapshot.products) {
    const keys = new Set();
    for (const offer of product.retailer_prices) {
      const key = offerKey(offer);
      const time = sourceTime(offer.last_updated);
      if (offer.source_kind === "retailer_storefront" || offer.storefront_observation ||
          !offer.retailer || keys.has(key) || !Number.isFinite(time) || time > observed + 86400000 ||
          !Number.isFinite(offer.price) || offer.price <= 0) {
        throw Error("Invalid PosoKanei offer for " + product.id + "/" + key);
      }
      keys.add(key);
    }
  }
}

// Preserve newer observations for the same pack, including prices checked directly at the retailer.
export function reconcileFullCatalogue(snapshot, previous, now = Date.now(), ties = []) {
  const before = new Map(previous.products.map(p => [p.id, p]));
  const observed = Date.parse(snapshot.generated_at);
  if (!Number.isFinite(observed) || observed <= Date.parse(previous.generated_at) || observed > now + 60000) {
    throw Error("The full catalogue observation is stale or has an invalid timestamp");
  }
  const cutoff = observed + 86400000;
  for (const product of snapshot.products) {
    const prior = before.get(product.id);
    const previousOffers = prior?.retailer_prices || [];
    const offers = new Map(previousOffers.map(o => [offerKey(o), o]));
    if (offers.size !== previousOffers.length || new Set(product.retailer_prices.map(offerKey)).size !== product.retailer_prices.length) {
      throw Error("Ambiguous retailer offers for " + product.id);
    }
    let recalculate = false;
    product.retailer_prices = product.retailer_prices.map(offer => {
      const old = offers.get(offerKey(offer));
      const time = sourceTime(offer.last_updated);
      if (!Number.isFinite(time) || time > cutoff || !Number.isFinite(offer.price) || offer.price <= 0) {
        throw Error("Invalid price or source date for " + product.id + "/" + offer.retailer);
      }
      if (!old) return offer;
      const oldTime = sourceTime(old.last_updated);
      if (old.price !== offer.price && (prior.unit !== product.unit || prior.unit_quantity !== product.unit_quantity)) {
        throw Error("Price and pack size both changed for " + product.id);
      }
      // A shop observation advances last_updated, but the feed may revise that same
      // dated offer again. Keep checking disagreements on its original feed timestamp.
      const verifiedFeedTime = old.source_kind === "retailer_storefront"
        ? sourceTime(old.storefront_observation?.feed_updated_at) : NaN;
      if ((oldTime === time || (oldTime > time && verifiedFeedTime === time)) &&
          old.price !== offer.price && countryOf(offer) === "GR") {
        ties.push({ product, prior, old, incoming: offer });
      }
      if (Number.isFinite(oldTime) && (oldTime > time || (oldTime === time && (old.price !== offer.price || old.source_kind === "retailer_storefront")))) {
        if (prior.unit !== product.unit || prior.unit_quantity !== product.unit_quantity) throw Error("Cannot carry a price across a pack-size change");
        if (offer.price !== old.price || offer.price_normalized !== old.price_normalized) recalculate = true;
        if (old.source_kind === "retailer_storefront" && old.storefront_observation && old.price === offer.price &&
            (!Number.isFinite(verifiedFeedTime) || time > verifiedFeedTime)) {
          return { ...old, storefront_observation: { ...old.storefront_observation, feed_updated_at: offer.last_updated } };
        }
        return old;
      }
      if (!Number.isFinite(oldTime) && old.price !== offer.price) throw Error("Missing previous source time for a conflicting price on " + product.id);
      return offer;
    });
    if (recalculate) product.price_stats = updatedPriceStats(product.price_stats, product.retailer_prices);
  }
  return snapshot;
}
