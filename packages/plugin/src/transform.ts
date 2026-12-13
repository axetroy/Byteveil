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
  type Diagnostic,
  type ObfuscateOptions,
  type RuntimeFeatureSet,
} from "byteveil";

/**
 * 插件接管或不适用的选项：从配置类型中剔除，避免「传了但静默无效」。
 *
 * - `emitRuntimeImport` / `inlineRuntime` / `runtimeSource`：运行时 `import` 与
 *   内联源码由插件自动处理，自行设置会与自动注入冲突；
 * - `bytecode` / `functionId` / `globalCode`：属于编程式调用与测试运行器场景，
 *   构建插件只处理源码模块。
 */
type PluginManagedOption =
  | "emitRuntimeImport"
  | "inlineRuntime"
  | "runtimeSource"
  | "bytecode"
  | "functionId"
  | "globalCode";

/**
 * 构建插件配置，继承 `ObfuscateOptions`（已剔除由插件接管的字段）。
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
 * `emitRuntimeImport`、`inlineRuntime`、`runtimeSource`、`bytecode`、
 * `functionId`、`globalCode` 不在本类型中：插件已接管运行时注入，或这些字段
 * 只用于编程式调用，传入会得到类型错误而不是静默忽略。
 */
export interface ByteveilPluginOptions extends Omit<
  ObfuscateOptions,
  PluginManagedOption
> {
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

/**
 * 应用侧可能解析到另一份 `byteveil`（pnpm 多副本、提升安装或版本不一致），
 * 此时 {@link RUNTIME_DIRS} 覆盖不到。再按 node_modules 路径段兜底，避免把
 * 运行时自身再虚拟化一次。
 */
const RUNTIME_PACKAGES = /\/node_modules\/(?:byteveil|@byteveil\/[^/]+)\//;

function isRuntimeModule(id: string): boolean {
  const normalized = id.replace(/\\/g, "/");
  if (RUNTIME_PACKAGES.test(normalized)) return true;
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
 * 非 JS 模块的资源查询：打包器同样会把它们交给 transform，但内容不是可编译
 * 的 JS（`?raw` 是字符串、`?url` 是 URL、`?worker` 是包装代码）。这类 id 直接
 * 跳过；`?v=` / `?t=` 等缓存参数不影响，匹配前剥离即可。
 */
const NON_SOURCE_QUERY =
  /[?&](?:raw|url|inline|worker|sharedworker|commonjs-proxy|commonjs-entry)\b/;

/** 去掉查询串，得到真实文件路径。 */
function filePathOf(id: string): string {
  const index = id.indexOf("?");
  return index === -1 ? id : id.slice(0, index);
}

/**
 * 生成模块匹配函数。
 *
 * @param options 插件配置，只读取 `test` / `include` / `exclude`。
 *   未提供 `test` 时按 include 与 exclude 求交集，默认 include 为
 *   `[/\.(m?js)$/]`、exclude 为 `[/node_modules/]`。
 * @returns 判定某个模块 id 是否需要虚拟化；Rollup 内部 `\0` 模块、资源查询
 *   （`?raw` / `?url` / `?worker` / commonjs 代理）与 Byteveil 运行时目录
 *   始终返回 `false`，自定义 `test` 也不例外。
 */
export function createMatcher(
  options: ByteveilPluginOptions,
): (id: string) => boolean {
  const include = options.include ?? [/\.(m?js)$/];
  const exclude = options.exclude ?? [/node_modules/];
  const custom = options.test;

  return (id) => {
    // Rollup/Rolldown 内部虚拟模块以 \0 开头，不能当作用户源码处理。
    if (id.startsWith("\0")) return false;
    if (NON_SOURCE_QUERY.test(id)) return false;

    const path = filePathOf(id);
    if (isRuntimeModule(path)) return false;
    if (custom) return custom(path);

    return (
      !exclude.some((re) => re.test(path)) &&
      include.some((re) => re.test(path))
    );
  };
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
    aggregate: options.aggregate,
    obfuscation: options.obfuscation,
  };
}

/**
 * 在源码最前面插入一段代码，保留 `#!` 必须位于首行的约束。
 */
function prepend(code: string, text: string): string {
  if (!code.startsWith("#!")) return `${text}${code}`;

  const newline = code.indexOf("\n");
  if (newline === -1) return `${code}\n${text}`;
  return `${code.slice(0, newline + 1)}${text}${code.slice(newline + 1)}`;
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
    return prepend(
      code,
      `import { createRuntime } from ${JSON.stringify(
        options.runtimeSpecifier,
      )};\n`,
    );
  }

  const base = "byteveil/runtime";
  const active = FEATURE_MODULES.filter((m) => runtimeFeatures[m.key]);

  if (active.length === 0) {
    // 精简入口导出的是 createCoreRuntime；用别名保持产物统一的 createRuntime 调用。
    return prepend(
      code,
      `import { createCoreRuntime as createRuntime } from ${JSON.stringify(
        `${base}/core`,
      )};\n`,
    );
  }

  // 全部特性（或源码已自带同名绑定）时使用预组合的完整运行时，避免冲突。
  const declaresCreateRuntime =
    /\b(?:function|class|const|let|var)\s+createRuntime\b/.test(code);
  if (active.length === FEATURE_MODULES.length || declaresCreateRuntime) {
    return prepend(
      code,
      `import { createRuntime } from ${JSON.stringify(base)};\n`,
    );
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
  return prepend(code, `${imports}\n${factory}\n`);
}

export interface TransformResult {
  /** 改写后的模块源码（含自动注入的运行时 import）；无需改写时与入参一致。 */
  readonly code: string;
  /** 固定为 `null`：虚拟化发生在 transform 阶段，不产出 sourcemap。 */
  readonly map: null;
  /** 本次编译的诊断，供调用方转成打包器 warning。 */
  readonly diagnostics: readonly Diagnostic[];
}

/** 已由本插件改写过的模块特征：运行时初始化行。 */
const ALREADY_VIRTUALIZED = /\b__byteveil\d*\s*=\s*createRuntime\s*\(/;

/**
 * 对单个模块执行虚拟化并注入运行时导入，Vite/Rollup 的 `transform` 钩子与
 * Webpack loader 共用。
 *
 * 返回 `null` 表示该模块无需进入编译（未出现 `@virtualize`，或已由本插件
 * 处理过）；标注存在但没有编译出任何函数时，返回与输入一致的 `code` 并附带
 * 诊断，由调用方决定透传与上报。
 *
 * @param code 模块源码（应为 ES 模块，与 {@link ByteveilPluginOptions.format} 匹配）
 * @param options 插件配置；`selection` 默认 `"annotated"`，`format` 默认 `"module"`
 * @param id 模块路径，仅用于报错定位
 * @returns 改写后的源码与诊断；无需进入编译时为 `null`
 * @throws 当 `format` 不是 `"module"`、被标注函数编译失败（`fallback: "error"`），
 *   或模块自带 `createRuntime` 绑定导致运行时无法初始化时抛出
 */
export function transformSource(
  code: string,
  options: ByteveilPluginOptions,
  id = "<unknown>",
): TransformResult | null {
  const format = options.format ?? "module";
  if (format !== "module") {
    throw new Error(
      `byteveil: @byteveil/plugin only supports format "module" (received "${format}")`,
    );
  }

  // 已改写过的模块直接放行，避免重复虚拟化（插件被注册两次等）。
  if (ALREADY_VIRTUALIZED.test(code)) return null;

  // 快速路径：默认的 annotated 模式下，没有指令标记的模块不必进入解析 / 编译。
  if (
    (options.selection ?? "annotated") === "annotated" &&
    !code.includes(DIRECTIVE)
  ) {
    return null;
  }

  let result;
  try {
    result = obfuscate(code, toObfuscateOptions(options));
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`byteveil: failed to virtualize ${id}: ${detail}`, {
      cause,
    });
  }

  // 源码自带 createRuntime 绑定时，core 不生成 `var __byteveil=createRuntime(…)`，
  // 插件也无法再注入同名 import，产物会在运行期抛 ReferenceError。
  if (
    /\b__byteveil\d*\.call\(/.test(result.code) &&
    !/\bcreateRuntime\s*\(/.test(result.code)
  ) {
    throw new Error(
      `byteveil: ${id} declares its own \`createRuntime\` binding; ` +
        `rename or remove it so the plugin can inject the runtime`,
    );
  }

  if (result.code === code) {
    return { code, map: null, diagnostics: result.diagnostics };
  }

  return {
    code: injectRuntimeImport(result.code, options, result.runtimeFeatures),
    map: null,
    diagnostics: result.diagnostics,
  };
}
