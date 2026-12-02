import test from "node:test";
import { Buffer } from "node:buffer";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishCatalogueArchive } from "../scripts/publish-catalogue-archive.mjs";

test("archive preserves the first Athens-day JSON and retries a failed publication", async (t) => {
  const spool = await mkdtemp(join(tmpdir(), "catalogue-archive-"));
  t.after(() => rm(spool, { recursive: true, force: true }));
  const snapshot = join(spool, "catalog.json");
  const data = {
    generated_at: "2026-06-23T21:15:00Z", source: "https://api.posokanei.gov.gr",
    categories: [{ id: 1 }], retailers: [{ id: 1 }],
    products: Array.from({ length: 1000 }, (_, id) => ({ id })),
  };
  const raw = JSON.stringify(data, null, 1);
  const stage = () => execFileSync("python3", ["scripts/stage-catalogue-archive.py", spool, snapshot]);
  await writeFile(snapshot, raw);
  stage();
  await writeFile(snapshot, JSON.stringify({ ...data, generated_at: "2026-06-24T08:00:00Z" }));
  stage();
  const name = "posokanei-2026-06-24.zip";
  const pending = join(spool, "pending", name);
  assert.deepEqual(await readdir(join(spool, "pending")), [name]);
  assert.equal(execFileSync("unzip", ["-p", pending, name.replace(".zip", ".json")], { encoding: "utf8" }), raw);
  const bytes = await readFile(pending);
  let download = Buffer.from("unavailable");
  let dates = [];
  const requested = [];
  t.mock.method(globalThis, "fetch", async url => {
    requested.push(String(url));
    return String(url).includes("format=json") ? Response.json(dates) : new Response(download);
  });
  const catalogueUrl = "https://example.org/data/catalog.json";
  const upload = async (file, remote) => {
    assert.equal(file, pending);
    assert.equal(remote, "catalogue-archive/2026/" + name);
  };
  await assert.rejects(publishCatalogueArchive({ spool, catalogueUrl, upload }), /verification failed/);
  assert.deepEqual(await readFile(pending), bytes);
  download = bytes;
  await publishCatalogueArchive({ spool, catalogueUrl, upload });
  stage();
  assert.deepEqual(await readdir(join(spool, "pending")), []);
  assert.deepEqual(await readFile(join(spool, "published", name)), bytes);
  // Rebuilding the local cache from a later hour must preserve the public ZIP.
  await rm(join(spool, "published", name));
  stage();
  assert.notDeepEqual(await readFile(pending), bytes);
  dates = ["2026-06-24"];
  await publishCatalogueArchive({ spool, catalogueUrl, upload: () => assert.fail("would overwrite existing ZIP") });
  assert.deepEqual(await readFile(join(spool, "published", name)), bytes);
  assert.equal(requested[0], "https://example.org/api/catalogue-archive.php?format=json");
});
