#!/usr/bin/env node
/**
 * Bundle src/index.ts into a single dependency-free ESM worker:
 *   dist/worker.mjs
 * Suitable for upload via the Cloudflare REST API (no wrangler required).
 */
import { build } from "esbuild";
import { mkdirSync, statSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "dist", "worker.mjs");

mkdirSync(dirname(outfile), { recursive: true });

const result = await build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts"],
  outfile,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});

if (result.errors.length > 0) {
  console.error(result.errors);
  process.exit(1);
}

const size = statSync(outfile).size;
const text = readFileSync(outfile, "utf8");
const leftoverImports = text.split("\n").filter((line) => /^\s*import\s.+from\s+["']/.test(line));
if (leftoverImports.length > 0) {
  console.error("build produced unresolved imports:\n" + leftoverImports.join("\n"));
  process.exit(1);
}

console.log(`built ${outfile} (${size} bytes)`);
