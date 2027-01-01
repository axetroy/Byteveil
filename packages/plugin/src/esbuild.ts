/**
 * esbuild 插件：通过 `onLoad` 钩子虚拟化模块，并在必要时先转译 TS / JSX。
 */

import { readFile } from "node:fs/promises";

import type { Diagnostic } from "byteveil";
import type { Loader as EsbuildLoader, Plugin as EsbuildPlugin } from "esbuild";

import {
  createMatcher,
  transformSource,
  type ByteveilPluginOptions,
} from "./transform.js";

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
