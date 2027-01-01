/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Byteveil 构建插件（M5）。
 *
 * - `byteveilPlugin()`：Vite / Rollup / Rolldown 插件（实现 `transform` 钩子）。
 * - `ByteveilWebpackPlugin` / `ByteveilRspackPlugin`：自动注册 loader 在模块
 *   编译阶段完成虚拟化，使运行时 import 能被打包器正常解析并打包。
 * - `byteveilEsbuildPlugin()`：esbuild 插件（`onLoad` 钩子，必要时先转译 TS/JSX）。
 *
 * 插件只负责“对匹配文件调用 obfuscate”，不实现编译逻辑。
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { Diagnostic } from "byteveil";
import type { Loader as EsbuildLoader, Plugin as EsbuildPlugin } from "esbuild";

import {
  createMatcher,
  toLoaderOptions,
  transformSource,
  type ByteveilPluginOptions,
} from "./transform.js";

export type { ByteveilPluginOptions } from "./transform.js";

/**
 * 创建 Vite / Rollup / Rolldown 插件，在 `transform` 阶段虚拟化模块。
 *
 * 默认不处理没有标注的文件：命中 `include` 或带文件级
 * `@virtualize-file` 时整文件虚拟化；否则只虚拟化带 `@virtualize` 标注的函数。
 * `include` 命中时可用 `includeMode: "annotated"` 改为只虚拟化标注函数、其余保持原生。
 * 产物中的运行时 `import` 由插件让 core 写入，入口固定为完整运行时。
 *
 * 插件以 `enforce: "post"` 注册，`transform` 排在其他插件之后，确保拿到的是
 * 转译完成的 ESM 源码。
 *
 * @param options 插件配置，默认值见 {@link ByteveilPluginOptions}
 * @returns 仅实现 `transform` 钩子的插件对象
 * @example
 * ```ts
 * // vite.config.ts
 * import { byteveilPlugin } from "@byteveil/plugin";
 *
 * export default defineConfig({
 *   plugins: [byteveilPlugin({ seed: 2026 })],
 * });
 * ```
 */
export function byteveilPlugin(options: ByteveilPluginOptions = {}) {
  return {
    name: "byteveil",
    /**
     * 排在其他插件之后执行，先让 esbuild / babel 等把 JSX、TS、新语法转成
     * 标准 ESM，再虚拟化；否则插件拿到的是尚未转译的源码，解析会失败。
     *
     * 注意不能用 `transform.order: "post"`：Vite 会把该钩子排到
     * `vite:import-analysis` 之后，注入的运行时 `import` 得不到改写，dev
     * 下浏览器会收到无法解析的裸模块名。Rollup 忽略该字段，直接使用 Rollup
     * 时请把插件放在 `plugins` 数组末尾。
     */
    enforce: "post",
    /**
     * @param code 模块源码
     * @param id 模块绝对路径（可能带查询串）
     * @returns 改写结果；不匹配模块或无需改写时返回 `null`，表示源码不变
     *
     * 运行时上下文由 Rollup / Vite 提供，只会用到 `warn`。
     */
    transform(code: string, id: string): { code: string; map: null } | null {
      const result = transformSource(code, options, id);
      if (!result) return null;

      // 不声明 `this` 形参：TS 会拿接收者类型去校验它，插件对象上并没有
      // `warn`，调用点会报 TS2559。这里按需取值即可。
      const warn = (
        this as unknown as { warn?: (warning: unknown) => void } | undefined
      )?.warn;

      // info 只是统计（BYV100），只有 warning 需要出现在构建日志里。
      for (const diagnostic of result.diagnostics) {
        if (diagnostic.severity === "info") continue;
        warn?.call(this, {
          code: diagnostic.code,
          message: diagnostic.message,
          id,
        });
      }

      if (result.code === code) return null;
      return { code: result.code, map: result.map };
    },
  };
}

/**
 * Rspack 插件：复用 Webpack 插件实现（Rspack 兼容 `compiler.options.module.rules`
 * 与 CJS loader 协议）。诊断、文件选择与运行时注入行为与 {@link ByteveilWebpackPlugin} 一致。
 *
 * @example
 * ```js
 * // rspack.config.mjs
 * import { ByteveilRspackPlugin } from "@byteveil/plugin";
 *
 * export default { plugins: [new ByteveilRspackPlugin({ seed: 2026 })] };
 * ```
 */
export { ByteveilWebpackPlugin as ByteveilRspackPlugin };

/** 从模块路径推断 esbuild loader；无法识别时按 JS 处理。 */
function esbuildLoaderOf(path: string): EsbuildLoader {
  const ext = path.split("?")[0]?.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "ts";
    case "tsx":
      return "tsx";
    case "jsx":
      return "jsx";
    default:
      return "js";
  }
}

/** 生成 esbuild `onLoad` 的 RE2 过滤器；未配置 `include` 时覆盖常见脚本扩展名。 */
function esbuildFilter(options: ByteveilPluginOptions): RegExp {
  if (options.include && options.include.length > 0) {
    // esbuild 的 filter 由 Go(RE2) 编译，传入用户正则的 source；
    // 真正的路径判断（含 exclude）仍在回调中由 createMatcher 完成。
    return new RegExp(
      options.include.map((re) => `(?:${re.source})`).join("|"),
    );
  }
  return /\.(?:[cm]?js|[cm]?ts|jsx|tsx)(?:\?.*)?$/;
}

/**
 * 创建 esbuild 插件，在 `onLoad` 阶段虚拟化模块。
 *
 * esbuild 的 `onLoad` 早于其自身 TS / JSX 转译，因此遇到 `.ts` / `.tsx` / `.jsx`
 * 时会先按需动态 `import("esbuild")` 调用 `transform()` 转成 ESM JS，再交给
 * `transformSource()`；纯 `.js` 模块不需要这一步。转译会剥离 `@virtualize` 注释，
 * 所以框架变体文件建议使用默认 `includeMode: "whole-file"`。
 *
 * esbuild 是可选 peer dependency：仅处理 TS / JSX 时才会动态加载它。
 * 诊断中的 warning / error 通过 `onEnd` 写入 `result.warnings`。
 *
 * @example
 * ```js
 * // build.mjs
 * import { build } from "esbuild";
 * import { byteveilEsbuildPlugin } from "@byteveil/plugin";
 *
 * await build({
 *   entryPoints: ["src/index.js"],
 *   bundle: true,
 *   format: "esm",
 *   plugins: [byteveilEsbuildPlugin({ seed: 2026, include: [/\.js$/] })],
 * });
 * ```
 */
export function byteveilEsbuildPlugin(
  options: ByteveilPluginOptions = {},
): EsbuildPlugin {
  return {
    name: "byteveil",
    setup(build) {
      const matcher = createMatcher(options);
      const diagnostics: Diagnostic[] = [];
      const filter = esbuildFilter(options);

      build.onLoad({ filter }, async (args) => {
        if (!matcher(args.path)) return null;
        let code: string;
        try {
          code = await readFile(args.path, "utf8");
        } catch {
          // 虚拟模块或无法读取的路径交给其它插件处理。
          return null;
        }

        const loader = esbuildLoaderOf(args.path);
        if (loader !== "js") {
          const esbuild = await import("esbuild");
          const transformed = await esbuild.transform(code, {
            loader,
            format: "esm",
            sourcefile: args.path,
            jsx: build.initialOptions.jsx,
            jsxFactory: build.initialOptions.jsxFactory,
            jsxFragment: build.initialOptions.jsxFragment,
            jsxImportSource: build.initialOptions.jsxImportSource,
            tsconfigRaw: build.initialOptions.tsconfigRaw,
          });
          code = transformed.code;
        }

        const result = transformSource(code, options, args.path);
        if (!result) return { contents: code, loader: "js" };
        diagnostics.push(...result.diagnostics);
        return { contents: result.code, loader: "js" };
      });

      build.onEnd((result) => {
        for (const diagnostic of diagnostics) {
          if (diagnostic.severity === "info") continue;
          result.warnings.push({
            id: `byteveil-${diagnostic.code}`,
            pluginName: "byteveil",
            text: `[${diagnostic.code}] ${diagnostic.message}`,
            // start/end 是转译前源码偏移，与当前 onLoad 内容不对应，不伪造行列号。
            location: null,
            notes: [],
            detail: undefined,
          });
        }
      });
    },
  };
}

/**
 * Webpack 插件：自动注册 `@byteveil/plugin/loader`，在模块编译阶段完成虚拟化，
 * 使插件注入的运行时 `import` 能被 webpack 正常解析并打包。
 *
 * 匹配规则与 {@link byteveilPlugin} 相同：命中 `include` 或带文件级
 * `@virtualize-file` 时整文件虚拟化，否则只虚拟化 `@virtualize` 标注的函数；
 * `includeMode: "annotated"` 可让命中文件只虚拟化标注函数。
 *
 * 注册的 module rule 带 `enforce: "post"`，在任何普通 loader（babel、
 * ts-loader 等）之后执行；前置 loader 需保持 ESM 输出，否则注入的运行时
 * `import` 会变成非法语法。
 *
 * @example
 * ```js
 * // webpack.config.mjs
 * import { ByteveilWebpackPlugin } from "@byteveil/plugin";
 *
 * export default { plugins: [new ByteveilWebpackPlugin({ seed: 2026 })] };
 * ```
 */
export class ByteveilWebpackPlugin {
  /**
   * @param options 插件配置，默认值见 {@link ByteveilPluginOptions}
   */
  constructor(private readonly options: ByteveilPluginOptions = {}) {}

  /**
   * 向 webpack 追加一条 module rule：命中匹配规则的模块交给 Byteveil loader。
   *
   * 会就地修改 `compiler.options.module.rules`，因此必须实例化后交给
   * `plugins` 数组，不能在其他时机手动调用。
   *
   * @param compiler webpack 的 Compiler 实例
   */
  apply(compiler: any): void {
    const matches = createMatcher(this.options);
    // dist/index.js → 包根目录的 loader.cjs；源码调试时同样解析到包根。
    const loader = fileURLToPath(new URL("../loader.cjs", import.meta.url));

    compiler.options.module ??= {};
    compiler.options.module.rules ??= [];
    compiler.options.module.rules.push({
      // post：在普通 loader（babel / ts-loader / vue 等）之后执行，拿到的
      // 已是转译完成的 ESM 代码；前置 loader 需保持 ESM 输出（babel 用
      // `modules: false`），否则注入的 import 会变成非法语法。
      enforce: "post",
      test: (resource: string) => matches(resource),
      use: [{ loader, options: toLoaderOptions(this.options) }],
    });
  }
}
