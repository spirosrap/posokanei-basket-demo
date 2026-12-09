const foodCategory = "fb7311d1172f411dba075194a4120689";
const amount = value => Number.isFinite(value) && value > 0;

export function sourceTime(value) {
  // The upstream also sends local-looking ISO timestamps without an offset.
  if (typeof value !== "string" || !value) return NaN;
  return Date.parse(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(value) ? value + "Z" : value);
}

export function updatedPriceStats(initial, retailerPrices) {
  const greek = retailerPrices.filter(o => String(o.country || "GR").toUpperCase() === "GR" && amount(o.price));
  const prices = greek.map(o => o.price);
  const unitPrices = greek.map(o => o.price_normalized).filter(amount);
  return { ...initial, min_price: Math.min(...prices), max_price: Math.max(...prices),
    avg_price: Math.round(prices.reduce((sum, p) => sum + p, 0) / prices.length * 100) / 100,
    min_unit_price: unitPrices.length ? Math.min(...unitPrices) : null, retailer_count: greek.length };
}

export function mergeFoodPages(previous, pages, observedAt) {
  const time = Date.parse(observedAt);
  const previousTime = Date.parse(previous.generated_at);
  if (!Number.isFinite(previousTime) || !Number.isFinite(time) || time <= previousTime || time > Date.now() + 60000) {
    throw new Error("Food page observation is older than the published catalogue or has an invalid time.");
  }
  if (!Array.isArray(pages) || !pages.length) throw new Error("No food pages to merge.");
  const live = new Map();
  for (const [index, page] of pages.entries()) {
    if (page?.page !== index + 1 || page.page_size !== 100 || !Number.isInteger(page.total) ||
        page.total <= index * 100 || !Array.isArray(page.products) ||
        page.products.length !== Math.min(100, page.total - index * 100)) {
      throw new Error("Invalid food catalogue page.");
    }
    for (const product of page.products) {
      if (!product?.id || !product.category_ids?.includes(foodCategory) || live.has(product.id) ||
          !Array.isArray(product.retailer_prices)) throw new Error("Invalid or duplicate product on food page.");
      const offers = new Map();
      for (const offer of product.retailer_prices) {
        if (offer?.country !== "GR" || !offer.retailer || !amount(offer.price) || !Number.isFinite(sourceTime(offer.last_updated))) continue;
        if (offers.has(offer.retailer)) throw new Error("Duplicate retailer offer on food page.");
        offers.set(offer.retailer, offer);
      }
      live.set(product.id, offers);
    }
  }
  const summary = {
    base_generated_at: previous.generated_at,
    last_full_refresh_at: previous.partial_refresh?.last_full_refresh_at || previous.generated_at,
    observed_at: observedAt, category: "Τρόφιμα", pages_read: pages.length, page_size: 100,
    matched_products: 0, matched_offers: 0, updated_offers: 0, changed_prices: 0,
  };
  const products = previous.products.map(product => {
    const offers = live.get(product.id);
    if (!offers || !product.category_ids?.includes(foodCategory) || !Array.isArray(product.retailer_prices)) return product;
    let matched = false;
    let updated = false;
    let priceStatsChanged = false;
    const retailerPrices = product.retailer_prices.map(saved => {
      const current = saved.country === "GR" && offers.get(saved.retailer);
      if (!current) return saved;
      matched = true;
      summary.matched_offers++;
      const priorTime = sourceTime(saved.last_updated);
      const nextTime = sourceTime(current.last_updated);
      if ((saved.last_updated && !Number.isFinite(priorTime)) || nextTime <= priorTime || nextTime > time + 86400000) return saved;
      updated = true;
      summary.updated_offers++;
      if (current.price !== saved.price) summary.changed_prices++;
      if (current.price !== saved.price || current.price_normalized !== saved.price_normalized) priceStatsChanged = true;
      return { ...saved, ...current };
    });
    if (matched) summary.matched_products++;
    if (!updated) return product;
    const result = { ...product, retailer_prices: retailerPrices };
    if (priceStatsChanged) {
      result.price_stats = updatedPriceStats(product.price_stats, retailerPrices);
    }
    return result;
  });
  if (!summary.updated_offers) return null;
  return { ...previous, generated_at: observedAt, partial_refresh: summary, products };
}

// Also recognize the first published format while older sites or staged files are upgraded.
export function isPublishedPartialReceipt(receipt, catalog) {
  const partial = catalog?.partial_refresh;
  return Boolean(partial && partial.updated_offers > 0 &&
    (receipt?.status === "partial" || (receipt?.status === "failed" && receipt.error_code === "catalog_partial_refresh")) &&
    receipt.published_at === catalog.generated_at && receipt.generated_at === partial.last_full_refresh_at &&
    receipt.partial_refresh?.observed_at === partial.observed_at &&
    receipt.partial_refresh?.updated_offers === partial.updated_offers);
}
