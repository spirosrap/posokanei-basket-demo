// Regular Firefox running on a private Wayland display. The SSH runner sends only the gzipped result to stdout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";

const origin = "https://api.posokanei.gov.gr";

export async function collectGreekCatalogue(getDocument) {
  const stats = await getDocument("/meta/stats");
  const { categories } = await getDocument("/meta/categories");
  const { retailers } = await getDocument("/meta/retailers?countries=GR");
  const roots = categories.filter(row => row.depth === 0);
  assert.ok(roots.length && retailers.length && Number.isFinite(stats.active_products), "Missing catalogue metadata");
  const knownRetailers = new Set(retailers.map(row => row.id));
  const products = new Map();
  const counts = [];
  let pages = 0;
  for (const root of roots) {
    let count = 0;
    let total;
    for (let number = 1; ; number++) {
      const query = new URLSearchParams({
        category: root.category_id, countries: "GR", sort_by: "name", sort_order: "asc",
        page: String(number), page_size: "100",
      });
      const page = await getDocument("/products?" + query);
      total ??= page.total;
      assert.ok(Number.isSafeInteger(total) && total >= 0 && total === page.total, "Category total changed");
      assert.equal(page.page, number);
      assert.equal(page.page_size, 100);
      assert.equal(page.has_next, number * 100 < total);
      assert.equal(page.products.length, Math.min(100, Math.max(0, total - count)));
      for (const product of page.products) {
        assert.ok(product.id && !products.has(product.id), "Duplicate or missing product ID " + product.id);
        assert.ok(product.category_ids.includes(root.category_id), "Product category mismatch " + product.id);
        const shops = new Set();
        for (const offer of product.retailer_prices) {
          assert.ok(offer.country === "GR" && knownRetailers.has(offer.retailer) && !shops.has(offer.retailer), "Invalid retailer on " + product.id);
          assert.ok(Number.isFinite(offer.price) && offer.price > 0 && Number.isFinite(Date.parse(offer.last_updated)), "Missing price or source time on " + product.id);
          shops.add(offer.retailer);
        }
        assert.ok(shops.size, "Missing Greek price for " + product.id);
        products.set(product.id, product);
        count++;
      }
      pages++;
      if (!page.has_next) break;
    }
    assert.equal(count, total);
    assert.equal(count, root.product_count, "Category listing does not match category metadata: " + root.category_name);
    counts.push({ category_id: root.category_id, category_name: root.category_name, product_count: count });
  }
  assert.ok(products.size);
  return {
    source: origin, generated_at: new Date().toISOString(), stats, categories, retailers,
    coverage: { schema_version: 1, root_categories: counts },
    collection_method: "firefox_fallback", collection_page_count: pages,
    products: [...products.values()].sort((a, b) => a.name.localeCompare(b.name, "el") || a.id.localeCompare(b.id)),
  };
}

async function firefoxSession(work, children) {
  const env = { ...process.env, WAYLAND_DISPLAY: "", XDG_RUNTIME_DIR: work, WLR_BACKENDS: "headless", WLR_RENDERER: "pixman",
    WLR_LIBINPUT_NO_DEVICES: "1", MOZ_ENABLE_WAYLAND: "1", GDK_BACKEND: "wayland" };
  function start(program, args) {
    const child = spawn(program, args, { env, stdio: "ignore", detached: true });
    const ready = once(child, "spawn");
    children.push(child);
    return ready.then(() => child);
  }
  const config = join(work, "sway.conf");
  await writeFile(config, "output * mode 1440x1800\n");
  const sway = await start("sway", ["-c", config]);
  for (let i = 0; i < 100; i++) {
    const socket = (await readdir(work, { withFileTypes: true })).find(e => e.isSocket() && e.name.startsWith("wayland-"));
    if (socket) { env.WAYLAND_DISPLAY = socket.name; break; }
    if (sway.exitCode !== null) throw Error("Wayland display exited");
    await delay(100);
  }
  if (!env.WAYLAND_DISPLAY) throw Error("Wayland display did not start");
  const portProbe = createServer();
  portProbe.listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const profile = join(work, "profile");
  await mkdir(profile);
  const privateFirefox = join(homedir(), ".local/share/kalathitimon-firefox/current/firefox");
  const browser = await start(existsSync(privateFirefox) ? privateFirefox : "firefox",
    ["--no-remote", "--profile", profile, "--remote-debugging-port", String(port), "about:blank"]);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (browser.exitCode !== null) throw Error("Firefox exited at startup");
    const socket = new WebSocket("ws://127.0.0.1:" + port + "/session");
    const connected = await new Promise(resolve => {
      socket.onopen = () => resolve(true);
      socket.onerror = () => resolve(false);
    });
    if (connected) return socket;
    await delay(100);
  }
  throw Error("Firefox did not start");
}

async function readWithFirefox(socket) {
  const replies = new Map();
  let id = 0;
  let loaded;
  socket.onclose = () => {
    for (const pending of replies.values()) {
      clearTimeout(pending.timer);
      pending.reject(Error("Firefox closed the session"));
    }
    replies.clear();
  };
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === "network.responseCompleted" && msg.params.response.url === requested) loaded = msg.params.response;
    const pending = replies.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      replies.delete(msg.id);
      if (msg.type === "error") pending.reject(Error(msg.message));
      else pending.resolve(msg.result);
    }
  };
  function call(method, params) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { replies.delete(requestId); reject(Error("Firefox timed out on " + method)); }, 75000);
      replies.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
  }
  let requested;
  await call("session.new", { capabilities: { alwaysMatch: {} } });
  const { context } = await call("browsingContext.create", { type: "tab" });
  await call("session.subscribe", { events: ["network.responseCompleted"], contexts: [context] });
  await call("browsingContext.activate", { context });
  return async path => {
    requested = origin + path;
    loaded = null;
    await call("browsingContext.navigate", { context, url: requested, wait: "complete" });
    for (let i = 0; i < 50 && !loaded; i++) await delay(100);
    if (loaded?.status !== 200) throw Error(path.split("?")[0] + " returned HTTP " + (loaded?.status || "unknown"));
    assert.ok(loaded.url === requested && loaded.fromCache === false, "Unexpected or cached document");
    for (let i = 0; i < 30; i++) {
      const result = await call("script.evaluate", { target: { context }, awaitPromise: false,
        expression: `(() => {
          for (const text of [document.querySelector("#json")?.textContent, document.querySelector("#rawdata-panel pre, pre")?.textContent, document.body.innerText]) {
            if (text) { try { JSON.parse(text); return text; } catch {} }
          }
          document.querySelector('#rawdata-tab, [aria-controls="rawdata-panel"]')?.click();
          return "";
        })()` });
      if (result.type === "success" && result.result.value) {
        await delay(450);
        return JSON.parse(result.result.value);
      }
      await delay(250);
    }
    throw Error("No JSON document displayed by Firefox for " + path);
  };
}

async function exportCatalogue() {
  const work = await mkdtemp(join(tmpdir(), "kt-fx-"));
  const children = [];
  let socket;
  function stop() {
    for (const child of [...children].reverse()) {
      if (child.pid && child.exitCode === null) {
        try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
  }
  const interrupted = () => { stop(); process.exitCode = 1; socket?.close(); };
  process.once("SIGTERM", interrupted);
  process.once("SIGHUP", interrupted);
  try {
    socket = await firefoxSession(work, children);
    const result = await collectGreekCatalogue(await readWithFirefox(socket));
    process.stdout.write(gzipSync(JSON.stringify(result)));
  } finally {
    socket?.close();
    stop();
    await Promise.all(children.filter(c => c.pid && c.exitCode === null && c.signalCode === null)
      .map(c => Promise.race([once(c, "exit"), delay(3000)])));
    for (const child of children) if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv.includes("--collect-firefox")) await exportCatalogue();
