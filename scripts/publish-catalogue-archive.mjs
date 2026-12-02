import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const exec = promisify(execFile);
const archiveFile = /^posokanei-(\d{4}-\d{2}-\d{2})\.zip$/u;

export async function publishCatalogueArchive({ spool, catalogueUrl, upload }) {
  const pending = resolve(spool, "pending");
  const published = resolve(spool, "published");
  await mkdir(pending, { recursive: true });
  const files = (await readdir(pending)).filter(name => archiveFile.test(name)).sort();
  if (!files.length) return;
  const index = await fetch(new URL("../api/catalogue-archive.php?format=json", catalogueUrl), {
    cache: "no-store", signal: AbortSignal.timeout(30000),
  });
  if (!index.ok) throw new Error(`Archive index returned HTTP ${index.status}`);
  const dates = await index.json();
  if (!Array.isArray(dates) || !dates.every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day))) {
    throw new Error("Invalid catalogue archive index");
  }
  const existing = new Set(dates);
  await mkdir(published, { recursive: true });
  for (const name of files) {
    const [, day] = archiveFile.exec(name);
    const file = resolve(pending, name);
    const remote = `catalogue-archive/${day.slice(0, 4)}/${name}`;
    if (!existing.has(day)) await upload(file, remote);
    const response = await fetch(new URL(remote, catalogueUrl), {
      cache: "no-store", signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error(`Archive ${day} returned HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.equals(await readFile(file))) {
      if (!existing.has(day)) throw new Error(`Archive verification failed for ${day}`);
      // A second scheduler may have saved another hour of the same day.
      const restored = resolve(published, name + ".partial");
      try {
        await writeFile(restored, bytes);
        const { stdout } = await exec("unzip", ["-Z1", restored]);
        if (stdout.trim() !== `posokanei-${day}.json`) {
          throw new Error(`Invalid existing archive for ${day}`);
        }
        await exec("unzip", ["-tqq", restored]);
        await rename(restored, resolve(published, name));
      } finally {
        await rm(restored, { force: true });
      }
      await rm(file);
    } else {
      await rename(file, resolve(published, name));
    }
    console.log(`Verified daily catalogue for ${day}`);
  }
}
