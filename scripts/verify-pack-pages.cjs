// Read the retailer's selected product and its one-pack offer without adding to a cart.
const { readFileSync } = require("node:fs");
const { chromium } = require(process.env.POSOKANEI_PLAYWRIGHT_MODULE || "playwright");

const branches = ["Ιερολοχιτών και Παυλάκη, Πλατεία Σινάνη", "Κουνουπιδιανά"];

async function selectPickup(page, branch) {
  await page.goto("https://xalkiadakis.gr/", { waitUntil: "domcontentloaded" });
  const consent = page.getByRole("button", { name: /Απόρριψη|Μόνο απαραίτητα|Αποδοχή όλων/i }).first();
  if (await consent.isVisible()) await consent.click();
  await page.waitForFunction(() => Boolean(window.bootstrap && window.Livewire));
  await page.locator('button[data-bs-target="#deliveryServiceModal"]:visible').first().click();
  const modal = page.locator("#deliveryServiceModal");
  await modal.getByText("Παραλαβή", { exact: true }).click();
  await modal.getByText(branch, { exact: true }).click();
  await modal.getByText("Ελάχιστη αξία αγορών").first().waitFor();
}

async function readHalkiadakis(page, branch) {
  const main = page.locator(".single-product.main");
  await main.locator(".main-price:visible").first().waitFor();
  const store = page.locator(".set-store:visible");
  if (await store.count() !== 1 || (await store.innerText()).trim() !== branch) return null;
  return main.evaluate(root => {
    const visible = sel => [...root.querySelectorAll(sel)].filter(el => el.getClientRects().length);
    const strings = sel => [...new Set(visible(sel).map(el => el.innerText.trim().replace(/\s+/g, " ")))];
    const one = sel => strings(sel).length === 1 ? strings(sel)[0] : null;
    const cart = visible('.single-cart-position [data-testid="product-add-to-cart"]');
    if (cart.length !== 1 || cart[0].innerText.trim() !== "Προσθήκη" ||
        cart[0].matches('[disabled], [aria-disabled="true"]') || strings(".step-illustration").some(Boolean)) return null;
    return { name: one("h1"), manufacturer: one(".single-product-brand"), price: one(".main-price"),
      unit_price: one(".selling-unit-price"), sku: /^cartwire_(\d+)-initial$/.exec(cart[0].getAttribute("wire:key"))?.[1],
      labels: strings(".single-product-info .label-title"), text: root.innerText };
  });
}

async function readMarketIn(page) {
  const main = page.locator(".product-main-info");
  await main.locator("#finalPrice:visible").waitFor();
  return main.evaluate(root => {
    const cart = root.querySelector('.add-to-cart-btn');
    const q = root.querySelector(".quantity-inline");
    const shown = el => el && el.getClientRects().length;
    if (!shown(cart) || cart.textContent.trim() !== "ΣΤΟ ΚΑΛΑΘΙ" || cart.matches('[disabled], [aria-disabled="true"]') ||
        !q || q.dataset.productId !== cart.dataset.id || q.querySelector(".qnt-input")?.value !== "1 ΤΕΜ") return null;
    const text = sel => root.querySelector(sel)?.textContent.trim().replace(/\s+/g, " ");
    if (text(".p-tags") || root.querySelector(".p-price-wrapper del, .p-price-wrapper s")) return null;
    const info = root.querySelector(".product-info");
    const name = text(".product-info .product-name");
    const brandedName = text(".mobile-product-title .product-name");
    const manufacturer = brandedName?.endsWith(name) ? brandedName.slice(0, -name.length).trim() : null;
    return { name, manufacturer, sku: cart.dataset.id, price: text("#finalPrice"),
      unit_price: text("#ssfield4"), pack: text(".product-kg-price .p-weight-price"), labels: [], text: info.innerText };
  });
}

async function visitProduct(context, match, branch, halk) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await context.newPage();
    try {
      const response = await page.goto(match.source_url, { waitUntil: "commit", timeout: 20000 });
      if (!response?.ok() || page.url() !== match.source_url) return null;
      const record = halk ? await readHalkiadakis(page, branch) : await readMarketIn(page);
      return record?.sku === match.sku ? { ...record, branch, source_url: page.url(),
        observed_at: new Date().toISOString() } : null;
    } catch (error) {
      if (attempt || !/Timeout|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|interrupted by another navigation/i.test(error.message)) {
        console.error(match.sku, error.message.split("\n")[0]);
        return null;
      }
    } finally { await page.close(); }
  }
}

async function main() {
  const { retailer, matches } = JSON.parse(readFileSync(0, "utf8"));
  const halk = retailer === "halkiadakis";
  const origin = halk ? "https://xalkiadakis.gr" : "https://www.market-in.gr";
  if ((!halk && retailer !== "market_in") || !matches.length || matches.length > 8 ||
      matches.some(m => !/^\d+$/.test(m.sku) || !m.source_url.startsWith(origin + (halk ? "/product/" : "/el-gr/")))) {
    throw Error("Invalid storefront queue");
  }
  const browser = await chromium.launch({ headless: false, executablePath: process.env.POSOKANEI_CHROMIUM_PATH });
  const results = [];
  try {
    for (const branch of halk ? branches : ["online"]) {
      const context = await browser.newContext({ locale: "el-GR" });
      try {
        context.setDefaultTimeout(12000);
        context.setDefaultNavigationTimeout(25000);
        if (halk) await selectPickup(await context.newPage(), branch);
        for (const match of matches) {
          const record = await visitProduct(context, match, branch, halk);
          if (record) results.push(record);
        }
      } catch (error) { console.error(branch, error.message.split("\n")[0]); }
      finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(JSON.stringify(results));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
