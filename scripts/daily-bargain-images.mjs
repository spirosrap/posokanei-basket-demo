import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cacheMissingCatalogImages, normalizeImageCandidate } from "./catalog-image-fallbacks.mjs";

const exec = promisify(execFile);

// Use the same runner that collected the prices. Proxy availability is checked
// from the scheduler so each public site is checked before downloading a photo.
export async function stageDailyBargainImages({ pick, host, proxyUrls, outputDirectory }) {
  const candidates = new Map();
  for (const row of [pick, ...(pick.bargains || [])]) {
    const image = normalizeImageCandidate(row.product);
    if (image && row.product_id === image.id) candidates.set(image.id, image);
  }
  return cacheMissingCatalogImages({
    candidates: [...candidates.values()],
    proxyUrls,
    outputDirectory,
    sourceFetcher: (url, options) => fetchRunnerImage(host, url, options),
    concurrency: 2,
  });
}

async function fetchRunnerImage(host, url, options) {
  // Only fixed first-party product paths may become remote command arguments.
  if (!/^https:\/\/api\.posokanei\.gov\.gr\/images\/product\/[\w-]+(?:\?v=[\w.-]+)?$/u.test(url)) {
    throw new Error("Invalid official daily bargain image URL.");
  }
  const command = `if command -v wget >/dev/null 2>&1; then exec wget -q --timeout=15 --tries=1 -O - '${url}'; else exec curl -fsS --max-time 20 '${url}'; fi`;
  const local = host === "local";
  const args = local ? ["-c", command] : [
    "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8", "--", host, command,
  ];
  const { stdout } = await exec(local ? "sh" : "ssh", args, {
    encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 30000, signal: options.signal,
  });
  return new Response(stdout);
}
