const athensDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", dateStyle: "short" });

function observations(snapshot) {
  const base = Date.parse(snapshot.partial_refresh?.base_generated_at);
  const result = new Map();
  for (const product of snapshot.products) {
    for (const offer of product.retailer_prices || []) {
      const time = offer.storefront_observation?.observed_at;
      if (offer.country !== "GR" || offer.source_kind !== "retailer_storefront" ||
          !offer.retailer_sku || !(Date.parse(time) > base) || time !== offer.last_updated) continue;
      const key = JSON.stringify([product.id, offer.retailer]);
      if (result.has(key)) return null;
      result.set(key, { id: product.id, retailer: offer.retailer, sku: offer.retailer_sku, price: offer.price,
        url: offer.source_url, context: offer.storefront_observation.context, time });
    }
  }
  return result.size === snapshot.partial_refresh.updated_offers ? result : null;
}

// Keep exact offer-level times in a small receipt when every member of the same
// published set was observed again at its existing price. Rollover refreshes the full files.
export function retailerRecheck(previous, candidate) {
  const before = previous.partial_refresh, after = candidate.partial_refresh;
  if (before?.source_kind !== "retailer_storefront" || after?.source_kind !== "retailer_storefront" ||
      after.changed_prices !== 0 || after.held_price_differences !== 0 || !before.updated_offers ||
      after.updated_offers !== before.updated_offers || after.base_generated_at !== previous.generated_at ||
      athensDay.format(new Date(previous.generated_at)) !== athensDay.format(new Date(candidate.generated_at))) return null;
  const old = observations(previous), fresh = observations(candidate);
  if (!old || !fresh) return null;
  const groups = new Map();
  for (const [key, row] of fresh) {
    const saved = old.get(key);
    if (!saved || saved.sku !== row.sku || saved.price !== row.price || saved.url !== row.url ||
        saved.context !== row.context || Date.parse(row.time) <= Date.parse(saved.time)) return null;
    const groupKey = JSON.stringify([row.retailer, row.time]);
    if (!groups.has(groupKey)) groups.set(groupKey, { retailer: row.retailer, observed_at: row.time, product_ids: [] });
    groups.get(groupKey).product_ids.push(row.id);
  }
  return { catalog_generated_at: previous.generated_at, matched_offers: fresh.size,
    changed_prices: 0, observed_at: after.observed_at, retailer_offer_counts: after.retailer_offer_counts,
    observations: [...groups.values()] };
}

export function recheckTimesAdvance(previous, next) {
  if (!previous || previous.catalog_generated_at !== next.catalog_generated_at) return true;
  const times = new Map();
  for (const group of previous.observations) {
    for (const id of group.product_ids) times.set(JSON.stringify([group.retailer, id]), Date.parse(group.observed_at));
  }
  let advanced = false;
  for (const group of next.observations) {
    const time = Date.parse(group.observed_at);
    for (const id of group.product_ids) {
      const key = JSON.stringify([group.retailer, id]);
      const old = times.get(key);
      if (!Number.isFinite(old) || time < old) return false;
      if (time > old) advanced = true;
      times.delete(key);
    }
  }
  return advanced && !times.size;
}
