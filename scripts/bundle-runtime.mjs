import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import esbuild from "esbuild";

const ROOT = join(import.meta.dirname, "..");
const ENTRY = join(ROOT, "packages/core/src/runtime-entry.ts");
const OUT = join(ROOT, "docs/.vitepress/theme/components/runtime-inline.js");

function stripExportStatements(source) {
  const lines = source.split("\n");
  const out = [];
  let inExport = false;
  for (const line of lines) {
    if (inExport) {
      if (line.trim().endsWith("};")) inExport = false;
      continue;
    }
    if (line.trim().startsWith("export")) {
      if (line.trim().endsWith("};")) continue;
      inExport = true;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

async function main() {
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    format: "esm",
    write: false,
    resolveExtensions: [".ts", ".js", ".mjs"],
    logLevel: "silent",
  });

  const bundled = result.outputFiles[0].text;
  const plain = stripExportStatements(bundled);

  mkdirSync(join(ROOT, "docs/.vitepress/theme/components"), {
    recursive: true,
  });
  writeFileSync(OUT, plain, "utf8");

  const encoder = new TextEncoder();
  console.log(
    `bundled runtime script: ${OUT} (${encoder.encode(plain).length} bytes)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
