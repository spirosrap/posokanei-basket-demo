import { fileURLToPath } from "node:url";
import { runRefreshCommand } from "./refresh-command.mjs";
import { sourceTime, updatedPriceStats } from "./partial-catalog.mjs";
import { reconcileFullCatalogue } from "./reconcile-full-catalog.mjs";

async function verifyAtRetailers(rows) {
  const script = fileURLToPath(new URL("./verify-price-ties.py", import.meta.url));
  const { stdout } = await runRefreshCommand(process.env.POSOKANEI_RETAILER_PYTHON || "python3", [script], {
    quiet: true, input: JSON.stringify(rows),
    env: { ...process.env, PYTHONPATH: process.env.POSOKANEI_PRICEFEED_SRC || process.env.PYTHONPATH || "" },
  });
  return JSON.parse(stdout);
}

export async function reconcileWithStorefronts(snapshot, previous, verify = verifyAtRetailers) {
  const ties = [];
  reconcileFullCatalogue(snapshot, previous, Date.now(), ties);
  if (!ties.length) return snapshot;

  // A stable row index binds each answer to this exact conflict. The verifier only
  // receives the catalogue identity, disputed prices and source time, never a URL to trust.
  const rows = ties.map(({ product, prior, incoming, old }) => ({
    id: product.id, name: product.name, previous_name: prior.name, unit: product.unit,
    quantity: product.unit_quantity, retailer: incoming.retailer, source_time: incoming.last_updated,
    previous_price: old.price, incoming_price: incoming.price,
  }));
  // Retailer searches and campaigns identify previously unmapped packs by name. Reject collisions
  // against the whole Greek retailer assortment, including products without a price tie.
  const nameLookup = new Set(["sklavenitis", "mymarket", "masoutis", "galaxias", "bazaar", "lidl", "synka"]);
  const stores = new Set(rows.map(r => r.retailer).filter(r => nameLookup.has(r)));
  if (stores.size) {
    const key = name => name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ς/g, "σ")
      .replace(/(\d)\s*(?:gr|γρ|g)(?![\p{L}])/gu, "$1g").replace(/\s+/g, "");
    const counts = new Map();
    for (const p of snapshot.products) {
      for (const offer of p.retailer_prices) {
        if (!stores.has(offer.retailer) || (offer.country || "GR").toUpperCase() !== "GR") continue;
        const id = offer.retailer + "/" + key(p.name);
        counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    for (const [i, row] of rows.entries()) {
      if (!stores.has(row.retailer)) continue;
      row.unique_name = counts.get(row.retailer + "/" + key(row.name)) === 1;
      row.brand = ties[i].product.brand === ties[i].prior.brand ? ties[i].product.brand : null;
    }
  }
  const started = Date.now();
  let answers = [];
  try {
    const result = await verify(rows);
    if (!Array.isArray(result) || result.length !== rows.length) throw Error("Incomplete retailer check results");
    answers = result;
  } catch (error) {
    console.error("Retailer tie check unavailable:", error.message);
  }
  const held = {};
  let confirmed = 0;
  const touched = new Set();
  for (const [i, { product, old, incoming }] of ties.entries()) {
    const result = answers[i];
    const checked = result?.offer;
    const when = sourceTime(checked?.last_updated);
    const until = checked?.observation?.valid_until;
    if (until && !(Date.parse(until) > Date.now())) {
      held.retailer_offer_expired = (held.retailer_offer_expired || 0) + 1;
      continue;
    }
    if (result?.id !== product.id || result?.retailer !== incoming.retailer ||
        !Number.isInteger(checked?.price_cents) || checked.price_cents <= 0 ||
        !Number.isFinite(checked.unit_price) || checked.unit_price <= 0 ||
        !(when >= started && when <= Date.now() && when > sourceTime(old.last_updated))) {
      const reason = result?.reason || "unverified";
      held[reason] = (held[reason] || 0) + 1;
      continue;
    }
    const offer = { ...old, price: checked.price_cents / 100, price_normalized: checked.unit_price,
      last_updated: checked.last_updated, source_kind: "retailer_storefront", retailer_sku: checked.sku,
      source_url: checked.url, is_discount: checked.is_discount ?? incoming.is_discount ?? null, discount_percentage: null,
      storefront_observation: { ...checked.observation, feed_updated_at: incoming.last_updated } };
    product.retailer_prices[product.retailer_prices.indexOf(old)] = offer;
    touched.add(product);
    confirmed++;
  }
  for (const p of touched) p.price_stats = updatedPriceStats(p.price_stats, p.retailer_prices);
  snapshot.price_tie_checks = { conflicts: ties.length, confirmed, held: ties.length - confirmed, held_reasons: held };
  console.log("Retailer price tie checks:", JSON.stringify(snapshot.price_tie_checks));
  return snapshot;
}
