// Offline regression for the one-piece price block that Bazaar serves on its product pages.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.POSOKANEI_PLAYWRIGHT_MODULE || "playwright");
const { readOffer } = require("./read-retailer-pack.cjs");

function bazaarProduct(minimum) {
  return `<div id="content">
    <h1>Misko Μακαρόνια Σπαγγέτι No.6 500gr</h1><p>Κωδικός Προϊόντος: 5201010103063</p>
    <p>1,18€</p><p>Τελική τιμή</p><p>2,36€/Κιλό</p><p>1 Τεμάχια</p>
    <p>${minimum}</p><p>500</p><button>Προσθήκη στο καλάθι</button>
    <h2>Σχετικά προϊόντα</h2><p>9,99€</p></div>`;
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.POSOKANEI_CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(bazaarProduct("1.0000"));
    const record = await page.evaluate(readOffer, "bazaar");
    assert.deepEqual([record.sku, record.price, record.unit_price], ["5201010103063", "1,18€", "2,36€/Κιλό"]);
    await page.setContent(bazaarProduct("2.0000"));
    assert.equal(await page.evaluate(readOffer, "bazaar"), null);
    console.log("Bazaar exact pack and minimum order verified");
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
