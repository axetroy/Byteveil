/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Byteveil 构建插件（M5）。
 *
 * - `byteveilPlugin()`：Vite / Rollup 插件（实现 `transform` 钩子）。
 * - `ByteveilWebpackPlugin`：Webpack 插件（在 processAssets 阶段处理 .js 资源）。
 *
 * 插件只负责“对匹配文件调用 obfuscate”，不实现编译逻辑。
 */

import {
  obfuscate,
  type ObfuscateOptions,
  type RuntimeFeatureSet,
} from "byteveil";

export interface ByteveilPluginOptions extends ObfuscateOptions {
  /** 匹配的 id 正则（默认 .js/.mjs）。 */
  include?: RegExp[];
  /** 排除的 id 正则（默认 node_modules）。 */
  exclude?: RegExp[];
  /** 自定义匹配函数（优先于 include/exclude）。 */
  test?: (id: string) => boolean;
}

/** 可选运行时特性 → 处理器模块与导出名。 */
const FEATURE_MODULES: readonly {
  readonly key: keyof RuntimeFeatureSet;
  readonly exportName: string;
  readonly path: string;
}[] = [
  {
    key: "classes",
    exportName: "classFeatureHandlers",
    path: "features/class",
  },
  {
    key: "iterators",
    exportName: "iteratorFeatureHandlers",
    path: "features/iterator",
  },
  {
    key: "methods",
    exportName: "methodsFeatureHandlers",
    path: "features/methods",
  },
];

function createMatcher(
  options: ByteveilPluginOptions,
): (id: string) => boolean {
  if (options.test) return options.test;
  const include = options.include ?? [/\.(m?js)$/];
  const exclude = options.exclude ?? [/node_modules/];
  return (id) =>
    !exclude.some((re) => re.test(id)) && include.some((re) => re.test(id));
}

function toObfuscateOptions(options: ByteveilPluginOptions): ObfuscateOptions {
  return {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion,
    format: options.format ?? "iife",
    seed: options.seed,
    functionName: options.functionName,
    fallback: options.fallback,
    compression: options.compression,
    obfuscation: options.obfuscation,
  };
}

/**
 * 插件负责自动插入运行时 import：obfuscate 产物只引用 `createRuntime`。
 *
 * 依据产物实际用到的特性选择入口：
 * - 无特性 → `byteveil/runtime/core`（仅核心）；
 * - 全部特性 → `byteveil/runtime`（预组合，向后兼容）；
 * - 部分特性 → 组合核心 + 用到的特性模块（打包器摇树剔除其余特性）。
 */
function injectRuntimeImport(
  code: string,
  options: ByteveilPluginOptions,
  runtimeFeatures: RuntimeFeatureSet,
): string {
  if (!/\bcreateRuntime\s*\(/.test(code)) return code;
  if (/\bimport\b[^\n]*\bcreateRuntime\b/.test(code)) return code;

  // 显式指定运行时标识符：直接使用，不做特性组合。
  if (options.runtimeSpecifier) {
    return `import { createRuntime } from ${JSON.stringify(
      options.runtimeSpecifier,
    )};\n${code}`;
  }

  const base = "byteveil/runtime";
  const active = FEATURE_MODULES.filter((m) => runtimeFeatures[m.key]);

  if (active.length === 0) {
    return `import { createRuntime } from ${JSON.stringify(
      `${base}/core`,
    )};\n${code}`;
  }

  // 全部特性（或源码已自带同名绑定）时使用预组合的完整入口，避免冲突。
  const declaresCreateRuntime =
    /\b(?:function|class|const|let|var)\s+createRuntime\b/.test(code);
  if (active.length === FEATURE_MODULES.length || declaresCreateRuntime) {
    return `import { createRuntime } from ${JSON.stringify(base)};\n${code}`;
  }

  const imports = [
    `import { createCoreRuntime } from ${JSON.stringify(`${base}/core`)};`,
    ...active.map(
      (m) =>
        `import { ${m.exportName} } from ${JSON.stringify(
          `${base}/${m.path}`,
        )};`,
    ),
  ].join("\n");
  const spread = active.map((m) => `...${m.exportName}`).join(", ");
  const factory =
    `const createRuntime = (bytes, opts = {}) => ` +
    `createCoreRuntime(bytes, { ...opts, featureHandlers: { ${spread} } });`;
  return `${imports}\n${factory}\n${code}`;
}

/** Vite / Rollup 插件。 */
export function byteveilPlugin(options: ByteveilPluginOptions = {}) {
  const matches = createMatcher(options);
  const obfuscateOptions = toObfuscateOptions(options);

  return {
    name: "byteveil",
    transform(code: string, id: string): { code: string; map: null } | null {
      if (!matches(id)) return null;
      const result = obfuscate(code, obfuscateOptions);
      return {
        code: injectRuntimeImport(result.code, options, result.runtimeFeatures),
        map: null,
      };
    },
  };
}

/** Webpack 插件（处理已生成的 .js 资源）。 */
export class ByteveilWebpackPlugin {
  constructor(private readonly options: ByteveilPluginOptions = {}) {}

  apply(compiler: any): void {
    const matches = createMatcher(this.options);
    const obfuscateOptions = toObfuscateOptions(this.options);
    const stage = compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE;

    compiler.hooks.thisCompilation.tap(
      "ByteveilWebpackPlugin",
      (compilation: any) => {
        compilation.hooks.processAssets.tap(
          { name: "ByteveilWebpackPlugin", stage },
          (assets: any) => {
            for (const name of Object.keys(assets)) {
              if (!matches(name)) continue;
              const asset = assets[name];
              const source = asset.source().toString();
              const result = obfuscate(source, obfuscateOptions);
              const injected = injectRuntimeImport(
                result.code,
                this.options,
                result.runtimeFeatures,
              );
              assets[name] = {
                source: () => injected,
                size: () => injected.length,
                map: asset.map,
              };
            }
          },
        );
      },
    );
  }
}
