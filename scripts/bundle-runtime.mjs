/**
 * 生成文档站内嵌运行时（`docs/.vitepress/theme/components/runtime-inline.js`）
 * 与它的体积事实（同目录 `runtime-inline.json`）。
 *
 * 构建口径在 `runtime-bundle.mjs`（与 `check-runtime-strings.mjs` 共用一份），
 * 这里只负责写盘与报告体积。
 *
 * 体积为什么单独落成 JSON：Playground 的「体积分解」需要运行时的**真实**大小
 * （原始 / gzip），浏览器里现算既异步又要猜；打包时已经知道，就直接写下来。
 * 两份文件必须同批生成——`check-runtime-strings.mjs` 会逐字节比对，过期会红。
 *
 * 用法：`pnpm run bundle:runtime`（`docs:dev` / `docs:build` 会自动执行）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  INLINE_PATH,
  INLINE_STATS_PATH,
  buildInlineRuntime,
  runtimeStats,
  serializeRuntimeStats,
} from "./runtime-bundle.mjs";

const { source } = await buildInlineRuntime();
const stats = runtimeStats(source);

mkdirSync(dirname(INLINE_PATH), { recursive: true });
writeFileSync(INLINE_PATH, source, "utf8");
writeFileSync(INLINE_STATS_PATH, serializeRuntimeStats(stats), "utf8");

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(
  `bundled runtime script: ${INLINE_PATH} (${kb(stats.bytes)} 原始 / ${kb(
    stats.gzipBytes,
  )} gzip)`,
);
console.log(`runtime stats: ${INLINE_STATS_PATH}`);
