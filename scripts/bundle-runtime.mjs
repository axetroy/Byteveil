/**
 * 生成文档站内嵌运行时（`docs/.vitepress/theme/components/runtime-inline.js`）。
 *
 * 构建口径在 `runtime-bundle.mjs`（与 `check-runtime-strings.mjs` 共用一份），
 * 这里只负责写盘与报告体积。
 *
 * 用法：`pnpm run bundle:runtime`（`docs:dev` / `docs:build` 会自动执行）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname } from "node:path";
import { INLINE_PATH, buildInlineRuntime } from "./runtime-bundle.mjs";

const { source, bytes } = await buildInlineRuntime();
const gzipped = gzipSync(source).length;

mkdirSync(dirname(INLINE_PATH), { recursive: true });
writeFileSync(INLINE_PATH, source, "utf8");

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(
  `bundled runtime script: ${INLINE_PATH} (${kb(bytes)} 原始 / ${kb(gzipped)} gzip)`,
);
