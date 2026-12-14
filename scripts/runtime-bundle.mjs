/**
 * 文档站内嵌运行时的**唯一构建口径**。
 *
 * 这份产物有两个消费方：
 * 1. `Playground.vue` 以 `?raw` 引入，作为 `inlineRuntime` 选项的 `runtimeSource`；
 * 2. 因此它同时就是用户导出产物里内嵌的那段运行时（产物自包含）。
 *
 * 两个消费方想要同一样东西：**越小越好、不需要人读**。运行时是机器代码，
 * 用户读的是上面那段虚拟化后的业务代码；未压缩的 200 KB 文本只是白占产物体积
 * 与文档站首屏流量（min + gzip 后的实际数字见生成的 `runtime-inline.json`）。
 *
 * 形态：`format: "iife"` + `globalName`，产物是一句 `var __bvRuntime = (() => …)();`，
 * 再由末尾一行把 `createRuntime` 提成同作用域的局部变量。这样避免了对压缩后
 * `export { x as createRuntime }` 做字符串手术——标识符已被压缩，导出名是唯一稳定
 * 的锚点，而 `globalName` 对象的属性名就是入口导出的原名。
 */
import esbuild from "esbuild";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

export const ROOT = join(import.meta.dirname, "..");
export const ENTRY = join(ROOT, "packages/core/src/runtime-entry.ts");
export const INLINE_PATH = join(
  ROOT,
  "docs/.vitepress/theme/components/runtime-inline.js",
);
/** 与 {@link INLINE_PATH} 同批产出的体积事实，供 Playground 直接 import。 */
export const INLINE_STATS_PATH = join(
  ROOT,
  "docs/.vitepress/theme/components/runtime-inline.json",
);

/** 全局名：产物内部使用，不外泄（最终仍被包进 `__bv_createRuntime` 的闭包里）。 */
const GLOBAL_NAME = "__bvRuntime";

/**
 * 构建内嵌运行时代码。
 *
 * @returns {{ source: string, inputs: string[], minifiedBytes: number, bytes: number }}
 *   `source` 是可直接写盘的文本；`inputs` 用于断言打包图里没有编译器侧模块。
 */
export async function buildInlineRuntime() {
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    format: "iife",
    globalName: GLOBAL_NAME,
    minify: true,
    // 运行时没有任何许可证注释需要保留；留着只会白占字节。
    legalComments: "none",
    write: false,
    metafile: true,
    resolveExtensions: [".ts", ".js", ".mjs"],
    logLevel: "silent",
  });

  const minified = result.outputFiles[0].text.trimEnd();
  // 消费方（`obfuscate` 的 inlineRuntime 包装）只认作用域内的 `createRuntime`。
  const source = `${minified}\nvar createRuntime=${GLOBAL_NAME}.createRuntime;\n`;

  return {
    source,
    inputs: Object.keys(result.metafile.inputs).map((p) =>
      p.replace(/\\/g, "/"),
    ),
    minifiedBytes: Buffer.byteLength(minified, "utf8"),
    bytes: Buffer.byteLength(source, "utf8"),
  };
}

/**
 * 内嵌运行时的**构建期体积事实**：原始字节与 gzip 后字节。
 *
 * 为什么不在展示层现算：浏览器里量 gzip 得走 `CompressionStream`（异步，还得先
 * 从产物里切出运行时段），而这两件事打包时都已经知道。Playground 直接读这份
 * JSON，口径天然与产物一致，也不需要在面板里维护"87 KB"这类会过期的常数。
 */
export function runtimeStats(source) {
  return {
    bytes: Buffer.byteLength(source, "utf8"),
    gzipBytes: gzipSync(source).length,
  };
}

/**
 * 体积事实的**稳定文本**：写盘（`bundle-runtime.mjs`）与门禁
 * （`check-runtime-strings.mjs`）共用一份，过期才能被逐字节比对发现。
 */
export function serializeRuntimeStats(stats) {
  return `${JSON.stringify(stats, null, 2)}\n`;
}
