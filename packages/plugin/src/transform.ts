/**
 * 插件共享的转换逻辑：Vite/Rollup 的 transform 钩子与 Webpack loader 复用。
 *
 * 打包器处理的是 ES 模块源码，因此默认使用 `format: "module"` 保留
 * import/export；`iife` 会把整个模块包进函数，遇到顶层 import/export 时
 * 产生非法语法。
 */

import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RUNTIME_FEATURES,
  obfuscate,
  type ObfuscateOptions,
  type RuntimeFeatureSet,
} from "byteveil";

/**
 * 构建插件配置，继承 `ObfuscateOptions`。
 *
 * 插件层的默认值与直接调用 `obfuscate()` 不同，以下为生效值：
 *
 * | 选项 | 插件默认值 | 说明 |
 * | --- | --- | --- |
 * | `selection` | `"annotated"` | 只虚拟化带 `@virtualize` 的函数 |
 * | `format` | `"module"` | 打包器只接受 ES 模块产物 |
 * | `sourceType` | `"module"` | 源模块按 ES 模块解析 |
 * | `ecmaVersion` | `"latest"` | 跟随内置 acorn |
 * | `fallback` | `"error"` | 标注了但编译失败会中断构建 |
 * | `seed` | `undefined`（等价于 0） | 同一构建产出稳定 |
 * | `compression` | `false` | 载荷不压缩 |
 *
 * 以下选项由插件接管，传入不会生效：`emitRuntimeImport`（插件自动注入）、
 * `inlineRuntime` / `runtimeSource`（内联会与自动注入冲突）、`bytecode` /
 * `functionId` / `globalCode`（属于编程式与测试运行器场景）。
 */
export interface ByteveilPluginOptions extends ObfuscateOptions {
  /**
   * 参与虚拟化的模块 id 正则，任一条匹配即处理。
   * @default [/\.(m?js)$/]（只处理 .js / .mjs，不含 .cjs / .ts）
   */
  include?: RegExp[];
  /**
   * 排除的模块 id 正则，任一条匹配即跳过。
   * 默认排除 `node_modules`；此外引擎总会跳过 Rollup 内部 `\0` 虚拟模块与
   * Byteveil 运行时自身目录，避免重复虚拟化。
   * @default [/node_modules/]
   */
  exclude?: RegExp[];
  /**
   * 完全自定义的匹配函数，设置后忽略 {@link ByteveilPluginOptions.include}
   * 与 {@link ByteveilPluginOptions.exclude}（运行时目录与 `\0` 模块仍会被跳过）。
   * @default undefined
   */
  test?: (id: string) => boolean;
  /**
   * 候选选择模式，插件默认只处理显式标注的函数。
   * @default "annotated"
   */
  selection?: "auto" | "annotated";
}

/**
 * 插件只虚拟化被 `@virtualize` 标注的函数（`selection: "annotated"`）。
 * 未出现该标记的模块一律不改写，避免打包器把整个依赖图都送进编译器。
 */
const DIRECTIVE = "@virtualize";

/**
 * 打包器默认会把 workspace 软链解析成真实路径，此时运行时文件不再位于
 * node_modules 下。解析运行时入口目录并在默认匹配中排除，避免把字节码
 * 运行时自身再次虚拟化。
 */
function resolveRuntimeDirs(): string[] {
  const dirs = new Set<string>();
  const add = (dir: string) => dirs.add(dir.replace(/\\/g, "/"));

  const resolve = (
    import.meta as ImportMeta & {
      resolve?: (specifier: string) => string;
    }
  ).resolve;
  if (typeof resolve === "function") {
    for (const specifier of ["byteveil/runtime", "@byteveil/core/runtime"]) {
      try {
        add(dirname(fileURLToPath(resolve(specifier))));
      } catch {
        // 未安装对应入口时忽略。
      }
    }
  }

  // Vitest/Vite SSR 会把 import.meta.resolve 换成不支持的 stub；
  // workspace 下直接沿包内 node_modules 软链定位 dist 目录。
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const pkg of ["byteveil", "@byteveil/core"]) {
    try {
      add(join(realpathSync(join(packageRoot, "node_modules", pkg)), "dist"));
    } catch {
      // 提升安装（hoisting）时不存在；此时运行时位于 node_modules 内。
    }
  }

  return [...dirs];
}

const RUNTIME_DIRS = resolveRuntimeDirs();

function isRuntimeModule(id: string): boolean {
  const normalized = id.replace(/\\/g, "/");
  return RUNTIME_DIRS.some(
    (dir) => normalized === dir || normalized.startsWith(`${dir}/`),
  );
}

/** 可选运行时特性 → 处理器模块与导出名（派生自单一契约）。 */
const FEATURE_MODULES: readonly {
  readonly key: keyof RuntimeFeatureSet;
  readonly exportName: string;
  readonly path: string;
}[] = RUNTIME_FEATURES.map((f) => ({
  key: f.key,
  exportName: f.handlerExport,
  path: f.modulePath,
}));

/**
 * 生成模块匹配函数。
 *
 * @param options 插件配置，只读取 `test` / `include` / `exclude`。
 *   未提供 `test` 时按 include 与 exclude 求交集，默认 include 为
 *   `[/\.(m?js)$/]`、exclude 为 `[/node_modules/]`。
 * @returns 判定某个模块 id 是否需要虚拟化；Rollup 内部 `\0` 模块与
 *   Byteveil 运行时目录始终返回 `false`。
 */
export function createMatcher(
  options: ByteveilPluginOptions,
): (id: string) => boolean {
  if (options.test) return options.test;
  const include = options.include ?? [/\.(m?js)$/];
  const exclude = options.exclude ?? [/node_modules/];
  return (id) =>
    // Rollup/Rolldown 内部虚拟模块以 \0 开头，不能当作用户源码处理。
    !id.startsWith("\0") &&
    !isRuntimeModule(id) &&
    !exclude.some((re) => re.test(id)) &&
    include.some((re) => re.test(id));
}

/**
 * 把插件配置收敛成 `obfuscate()` 的入参。
 *
 * 只挑选插件真正支持的字段，并为打包场景写入更安全的默认值：
 * `selection` → `"annotated"`、`format` → `"module"`。
 *
 * @param options 插件配置
 * @returns 传给 `obfuscate()` 的选项对象
 */
export function toObfuscateOptions(
  options: ByteveilPluginOptions,
): ObfuscateOptions {
  return {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion,
    // 插件默认不越权：只有显式标注的函数才会被虚拟化。
    selection: options.selection ?? "annotated",
    format: options.format ?? "module",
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
 *
 * 若源码未调用 `createRuntime`、已自带该绑定，或显式设置了
 * {@link ByteveilPluginOptions.runtimeSpecifier}，则按对应分支直接返回。
 *
 * @param code `obfuscate()` 产出的模块源码
 * @param options 插件配置，只读取 `runtimeSpecifier`
 * @param runtimeFeatures 产物实际用到的运行时特性集合
 * @returns 注入了运行时 import 的源码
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
    // 精简入口导出的是 createCoreRuntime；用别名保持产物统一的 createRuntime 调用。
    return `import { createCoreRuntime as createRuntime } from ${JSON.stringify(
      `${base}/core`,
    )};\n${code}`;
  }

  // 全部特性（或源码已自带同名绑定）时使用预组合的完整运行时，避免冲突。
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

export interface TransformResult {
  /** 改写后的模块源码（含自动注入的运行时 import）。 */
  readonly code: string;
  /** 固定为 `null`：虚拟化发生在 transform 阶段，不产出 sourcemap。 */
  readonly map: null;
}

/**
 * 对单个模块执行虚拟化并注入运行时导入，Vite/Rollup 的 `transform` 钩子与
 * Webpack loader 共用。
 *
 * 返回 `null` 表示该模块无需改写（未出现 `@virtualize`，或标注均未命中
 * 可虚拟化的函数），由调用方原样透传源码。
 *
 * @param code 模块源码（应为 ES 模块，与 {@link ByteveilPluginOptions.format} 匹配）
 * @param options 插件配置；`selection` 默认 `"annotated"`，`format` 默认 `"module"`
 * @returns 改写后的源码与 `null` 的 sourcemap；无需改写时为 `null`
 * @throws 当被标注的函数编译失败且 `fallback` 为默认的 `"error"` 时抛出
 */
export function transformSource(
  code: string,
  options: ByteveilPluginOptions,
): TransformResult | null {
  // 快速路径：默认的 annotated 模式下，没有指令标记的模块不必进入解析 / 编译。
  if (
    (options.selection ?? "annotated") === "annotated" &&
    !code.includes(DIRECTIVE)
  ) {
    return null;
  }

  const result = obfuscate(code, toObfuscateOptions(options));
  // 选择 `annotated` 但标记未被任何函数命中时，产物与源码一致。
  if (result.code === code) return null;

  return {
    code: injectRuntimeImport(result.code, options, result.runtimeFeatures),
    map: null,
  };
}
