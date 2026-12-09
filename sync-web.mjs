// Copie l'application web dans le projet Xcode (dossier Web embarqué).
// Utilisé en local et par GitHub Actions avant `xcodegen generate`.
import { cp, mkdir, rm, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const from = join(root, "pwa");
const to = join(root, "ios", "Web");

const skip = new Set(["serve.mjs", ".DS_Store", "Thumbs.db"]);

async function copyDir(src, dest) {
  await mkdir(dest, { recursive: true });
  for (const entry of await readdir(src)) {
    if (skip.has(entry)) continue;
    const s = join(src, entry);
    const d = join(dest, entry);
    const info = await stat(s);
    if (info.isDirectory()) await copyDir(s, d);
    else await cp(s, d);
  }
}

if (!existsSync(from)) {
  console.error("pwa/ introuvable");
  process.exit(1);
}
await rm(to, { recursive: true, force: true });
await copyDir(from, to);
console.log("Web synchronisé :", to);
