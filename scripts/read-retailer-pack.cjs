// Read the primary offer on a reviewed product page. Never add an item to a basket.
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.POSOKANEI_PLAYWRIGHT_MODULE || "playwright");

const shops = {
  masoutis: { origin: "https://www.masoutis.gr", selector: ".myItem-info .item-price" },
  galaxias: { origin: "https://galaxias.shop", selector: ".d-lg-flex > .text-black" },
  mymarket: { origin: "https://www.mymarket.gr", selector: '[aria-label="Τελική τιμή"]' },
  bazaar: { origin: "https://www.bazaar-online.gr", selector: "#content h1" },
};

function readOffer(shop) {
  const shown = el => el.getClientRects().length > 0;
  const unique = (sel, root = document) => {
    const els = [...root.querySelectorAll(sel)].filter(shown);
    return els.length === 1 ? els[0] : null;
  };
  const text = el => el?.innerText.trim().replace(/\s+/g, " ");
  const url = new URL(location.href);
  if (shop === "galaxias") {
    const panel = unique(".d-lg-flex > .text-black");
    const lines = panel?.innerText.split("\n").map(x => x.trim()).filter(Boolean);
    if (lines?.length !== 6 || !/^\d+$/.test(lines[1]) || lines[4] !== "playlist_add" ||
        lines[5] !== "Προσθήκη σε λίστα") return null;
    return { sku: /^\/product\/(\d{13})$/.exec(url.pathname)?.[1], name: lines[2], price: lines[3],
      terms: panel.innerText, availability: "unknown" };
  }
  if (shop === "masoutis") {
    const panel = unique(".myItem-info");
    const params = [...url.searchParams.entries()];
    if (!panel || params.length !== 1 || params[0][1] || !/^\d+$/.test(params[0][0])) return null;
    const price = text(unique(".item-price", panel));
    if (!price || text(unique(".item-priceContainer", panel)) !== price || panel.querySelector("del,s")) return null;
    const terms = [panel.innerText, ...[...panel.querySelectorAll("img")].map(img => img.alt)].join(" ");
    return { sku: params[0][0], name: text(unique(".item-title", panel)), price, terms,
      unit_price: text(unique(".priceKgItem", panel)), availability: "unknown" };
  }
  if (shop === "mymarket") {
    const el = unique('[aria-label="Τελική τιμή"]');
    const panel = el?.closest(".price-cta-row");
    const button = panel && unique(".teaser-cta-add", panel);
    if (!button || button.disabled || text(button) !== "Προσθήκη" ||
        text(unique(".prices-wrapper", panel)) !== text(el) || panel.querySelector("del,s") || !/^€\s*\d+\s+\d{2}$/.test(text(el))) return null;
    const data = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(s => {
      const doc = JSON.parse(s.textContent);
      return Array.isArray(doc) ? doc : (doc["@graph"] || [doc]);
    }).filter(p => p?.["@type"] === "Product" && p.url === url.href);
    if (data.length !== 1) return null;
    const [product] = data;
    const name = text(unique("h1"));
    const terms = text(panel.parentElement.parentElement);
    const codes = [...terms.matchAll(/Κωδικός:\s*(\d+)\b/g)];
    if (codes.length !== 1 || codes[0][1] !== String(product.sku)) return null;
    const offer = product.offers;
    if (product.name !== name || offer?.["@type"] !== "Offer" || offer.url !== url.href ||
        offer.priceCurrency !== "EUR" || !/^(?:https?:\/\/schema\.org\/)?InStock$/.test(offer.availability)) return null;
    return { name, sku: String(product.sku), price: text(el).replace(/^€\s*(\d+)\s+(\d{2})$/, "$1.$2€"),
      structured_amount: offer.price, valid_through: offer.priceValidUntil, availability: "in_stock",
      terms };
  }
  const heading = unique("#content h1");
  const root = heading?.closest("#content");
  if (!root) return null;
  const title = text(heading);
  const body = root.innerText;
  const start = body.indexOf(heading.innerText.trim());
  if (start < 0) return null;
  const lines = body.slice(start).split(/Σύντομη Περιγραφή|Σχετικά προϊόντα/i)[0];
  // The detail page places its unit price between the final price and the one-piece quantity.
  const amounts = [...lines.matchAll(/(\d+[.,]\d{2}\s*€)\s*Τελική τιμή\s*(\d+[.,]\d{2}\s*€\/[^\s]+)\s*1\s+Τεμάχι[οα]\s+(?:Ελάχιστη ποσότητα\s+Παραγγελίας:\s*)?1(?:[.,]0+)?\s+(?:Συσκευασίας:\s*)?(\d+(?:[.,]\d+)?)\s+Προσθήκη στο καλάθι/gi)];
  const codes = [...lines.matchAll(/Κωδικός Προϊόντος:\s*(\d{13})\b/g)];
  if (amounts.length !== 1 || codes.length !== 1) return null;
  return { name: title, sku: codes[0][1], price: amounts[0][1], unit_price: amounts[0][2],
    terms: lines, availability: "unknown" };
}

// A search result supplies only a candidate link. The product page must
// independently identify the same full branded pack and its current selling price.
async function findProduct(page, retailer, match, origin) {
  const query = match.catalogue_name.trim();
  const path = { mymarket: "/search?query=", galaxias: "/search?query=", masoutis: "/categories/index/search?text=" }[retailer];
  const entry = path ? origin + path + encodeURIComponent(query) : origin + "/";
  const response = await page.goto(entry, { waitUntil: "domcontentloaded", timeout: 15000 });
  if (await restricted(page, response)) return { restricted: true };
  if (!response?.ok() || new URL(page.url()).origin !== origin) return {};
  if (!path) {
    const input = page.locator('input[name="search"]:visible, input[type="search"]:visible').first();
    await input.fill(query, { timeout: 4000 });
    await input.press("Enter");
  }
  const links = page.locator(retailer === "galaxias" ? 'product-card a[href*="/product/"]' :
    retailer === "masoutis" ? 'a[href*="/categories/item/"]' : "main a[href], #content a[href]");
  const expression = (anchors, { origin, query }) => {
    const key = text => (text || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
      .replace(/ς/g, "σ").replace(/(\d)\s*(?:gr|γρ|g)(?![\p{L}])/gu, "$1g").replace(/\s+/g, "");
    return [...new Set(anchors.filter(a => new URL(a.href).origin === origin &&
      [a.innerText, a.title, ...[...a.querySelectorAll("img[alt],h2,h3,h4")].map(e => e.alt || e.innerText)]
        .some(label => key(label) === key(query))).map(a => a.href))];
  };
  await links.first().waitFor({ state: "attached", timeout: 5000 });
  const candidates = await links.evaluateAll(expression, { origin, query });
  return candidates.length === 1 ? { url: candidates[0] } : {};
}

async function restricted(page, response) {
  return [401, 403, 429].includes(response?.status()) ||
    /bot verification|one moment, please|just a moment/i.test(await page.title());
}

async function main() {
  const { retailer, matches } = JSON.parse(readFileSync(0, "utf8"));
  const shop = shops[retailer];
  if (!shop || !matches.length || matches.length > 8 || matches.some(m => m.source_url && new URL(m.source_url).origin !== shop.origin))
    throw Error("Invalid retailer product queue");
  const browser = await chromium.launch({ executablePath: process.env.POSOKANEI_CHROMIUM_PATH });
  const results = [];
  const deadline = Date.now() + 125000;
  try {
    const page = await browser.newPage({ locale: "el-GR", javaScriptEnabled: retailer !== "bazaar" });
    for (const [index, m] of matches.entries()) {
      if (Date.now() > deadline) {
        results.push({ reason: "deferred", site_wide: true });
        break;
      }
      if (index) await delay(1000);
      try {
        const candidate = m.source_url ? { url: m.source_url } : await findProduct(page, retailer, m, shop.origin);
        if (candidate.restricted) {
          results.push({ reason: "retailer_access_restricted", site_wide: true });
          break;
        }
        if (!candidate.url) continue;
        const response = await page.goto(candidate.url, { waitUntil: "domcontentloaded", timeout: 15000 });
        if (await restricted(page, response)) {
          results.push({ reason: "retailer_access_restricted", site_wide: true });
          break;
        }
        if (!response?.ok() || page.url() !== candidate.url) continue;
        await page.locator(shop.selector + ":visible").first().waitFor({ timeout: 5000 });
        const record = await page.evaluate(readOffer, retailer);
        if (record) results.push({ ...record, source_url: page.url(), discovered_for: m.source_url ? undefined : m.product_id, observed_at: new Date().toISOString() });
      } catch (error) { console.error(retailer, m.sku, error.message.split("\n")[0]); }
    }
  } finally { await browser.close(); }
  console.log(JSON.stringify(results));
}
module.exports = { readOffer };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
