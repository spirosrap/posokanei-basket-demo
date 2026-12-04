// Read only the bounded queue of changed packs through AB's normal pickup storefront.
const { chromium } = require(process.env.POSOKANEI_PLAYWRIGHT_MODULE || "playwright");
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

const stores = [
  ["Αθήνα", "11636 - ΑΘΗΝΑ - ΜΕΤΣ Λ. ΒΟΥΛΙΑΓΜΕΝΗΣ", "ΜΕΤΣ Λ. ΒΟΥΛΙΑΓΜΕΝΗΣ"],
  ["Πάτρα", "26500 - ΠΑΤΡΑ - ΠΑΤΡΑ 1 ΑΚΤΗ ΔΗΜΑΙΩΝ", "ΠΑΤΡΑ 1 ΑΚΤΗ ΔΗΜΑΙΩΝ"],
  ["Θεσσαλονίκη", "54622 - ΘΕΣΣΑΛΟΝΙΚΗ - ΘΕΣ/ΝΙΚΗ ΛΕΥΚΟΣ ΠΥΡΓΟΣ", "ΘΕΣ/ΝΙΚΗ ΛΕΥΚΟΣ ΠΥΡΓΟΣ"],
];

async function selectStore(page, url, [city, entry, label]) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded" });
  if (!response?.ok()) throw Error("Retail storefront unavailable");
  await page.getByRole("button", { name: "Ακύρωση", exact: true }).click({ timeout: 2000 }).catch(() => {});
  await page.getByTestId("ecom-date-time").click();
  await page.getByText("Παραλαβή", { exact: true }).first().click();
  await page.getByText("Χάρτης", { exact: true }).click();
  await page.getByPlaceholder("Κατάστημα, ΤΚ ή τοποθεσία").fill(city);
  await page.getByText(entry, { exact: true }).click();
  await delay(550);
  await page.getByTestId("map-view-toggle-button").click();
  await page.getByText(label, { exact: true }).first().click();
  await page.getByRole("button", { name: "Επιβεβαίωση διεύθυνσης" }).click();
  await page.getByText("Επίλεξε μέρα & ώρα", { exact: true }).waitFor();
  await page.getByTestId("close-drawer-header-cta").click();
}

function findProduct(value, sku) {
  if (!value || typeof value !== "object") return null;
  if (String(value.code) === sku && value.stock && value.price) return value;
  for (const child of Object.values(value)) {
    const product = findProduct(child, sku);
    if (product) return product;
  }
  return null;
}

async function checkProduct(page, match, branch) {
  const detail = page.waitForResponse(r => new URL(r.url()).searchParams.get("operationName") === "ProductDetails")
    .then(r => r.ok() ? r.json() : null).catch(() => null);
  const response = await page.goto(match.source_url, { waitUntil: "domcontentloaded" });
  if (!response?.ok() || page.url() !== match.source_url) throw Error("Product page unavailable");
  await page.getByText(branch, { exact: true }).first().waitFor();
  const product = findProduct((await detail)?.data, match.sku);
  if (!product?.available || !product.stock.inStock || product.price.variableStorePrice !== false) return null;
  const title = await page.locator("h1").innerText();
  const body = await page.locator("body").innerText();
  const start = body.lastIndexOf(title);
  if (start < 0) return null;
  const section = body.slice(start, start + 1450);
  if (!section.includes("Προσθήκη στο καλάθι") || section.includes("δεν είναι πλέον διαθέσιμο")) return null;
  return { sku: match.sku, branch, source_url: page.url(), name: product.name,
    manufacturer: product.manufacturerName, observed_at: new Date().toISOString(),
    price: product.price, terms: product.potentialPromotions || [] };
}

async function main() {
  const queue = JSON.parse(readFileSync(0, "utf8"));
  if (!queue.length || queue.length > 4 || queue.some(m => !/^\d+$/.test(m.sku) ||
      new URL(m.source_url).origin !== "https://www.ab.gr" || !m.source_url.endsWith("/p/" + m.sku))) {
    throw Error("Invalid AB pickup queue");
  }
  const browser = await chromium.launch({ channel: "chromium", executablePath: process.env.POSOKANEI_CHROMIUM_PATH });
  const results = [];
  try {
    for (const store of stores) {
      const context = await browser.newContext({ locale: "el-GR" });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(7500);
        await selectStore(page, queue[0].source_url, store);
        for (const item of queue) {
          const record = await checkProduct(page, item, store[2]);
          if (record) results.push(record);
          await delay(1000);
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(results));
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
