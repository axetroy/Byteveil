/**
 * 插件共享的转换逻辑：Vite/Rollup 的 transform 钩子与 Webpack loader 复用。
 *
 * 打包器处理的是 ES 模块源码，因此默认使用 `format: "module"` 保留
 * import/export；`iife` 会把整个模块包进函数，遇到顶层 import/export 时
 * 产生非法语法。
 */

import { createHash } from "node:crypto";
import {
  MISSING_RUNTIME_MARKER,
  obfuscate,
  type Diagnostic,
  type ParseOptions,
} from "byteveil";

/**
 * 运行时输出方式。
 *
 * - `"import"`：产物写入 `import { createRuntime } from "byteveel/runtime"`（或自定义 `specifier`），交给打包器解析；
 * - `"inline"`：把运行时源码直接内联到产物头部，生成自包含文件，无需外部依赖。`source` 为已打包、含 `createRuntime` 的脚本字符串。
 */
export type RuntimeOutput =
  | {
      readonly mode: "import";
      readonly specifier?: string;
    }
  | {
      readonly mode: "inline";
      readonly source: string;
    };

/**
 * 构建插件配置。
 *
 * 构建插件只处理源码模块，与编程式调用的 `obfuscate()` 选项不同：
 * 只保留打包场景下有意义的字段，剔除 `format` / `sourceType` / `selection` /
 * `aggregate` / `moduleBody` / `functionName` 等在插件内部固定或不适用的字段。
 *
 * 插件层的生效默认值：
 *
 * | 选项 | 插件默认值 | 说明 |
 * | --- | --- | --- |
 * | `include` | 未配置 | 只有带 `@virtualize` / `@virtualize-file` 标注的文件才会进入编译 |
 * | `exclude` | `[/node_modules/]` | 任一条匹配即跳过，此外还会跳过打包器内部虚拟模块与 Byteveil 运行时自身 |
 * | `includeMode` | `"whole-file"` | `"whole-file"` 整文件虚拟化；`"annotated"` 只虚拟化标注函数 |
 * | `seed` | `0` | 混淆种子，同一构建产出稳定字节码 |
 * | `fallback` | `"error"` | 标注了但编译失败会中断构建 |
 * | `hostBindings` | `"bridge"` | 引用模块顶层绑定时生成 accessor 活桥接 |
 * | `compression` | `false` | 载荷不压缩 |
 * | `obfuscation` | `{ constantPoolShuffle: true }` | 常量池扰动默认开启 |
 * | `runtime` | `{ mode: "import" }` | 运行时输出方式 |
 * | `cache` | `true` | 是否启用 transform 结果缓存 |
 * | `maxCacheSize` | `256` | 缓存最大条目数，超出按 LRU 剔除 |
 * | `onDiagnostic` | 未配置 | 编译诊断回调，默认转成打包器 warning |
 */
export interface ByteveilPluginOptions {
  /**
   * 参与虚拟化的模块 id 正则。命中后是否整文件虚拟化由 {@link includeMode} 决定。
   * 不配置时，文件只有在带 `@virtualize-file` 或函数级 `@virtualize` 标注时
   * 才会进入编译。
   * @default undefined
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
   * 命中 `include` 的文件如何虚拟化：
   * - `"whole-file"`（默认）：整文件虚拟化，不需要任何注释。适合「一整类文件
   *   全部保护」的场景；
   * - `"annotated"`：文件进入编译，但只虚拟化带 `@virtualize` 的函数，其余
   *   函数保持原生。适合「按目录/扩展名圈定范围，再逐个标注」的场景。
   *
   * 不影响文件级 `@virtualize-file`：带该标注的文件始终整文件虚拟化。
   * @default "whole-file"
   */
  includeMode?: "whole-file" | "annotated";
  /**
   * 混淆种子：决定 opcode 物理编号与常量池置换，同一种子可复现同一份字节码。
   * 省略时等价于 `0`。
   * @default 0
   */
  seed?: number;
  /**
   * 候选函数无法编译时的回退策略。
   * - `"error"`：立即抛错中断构建；
   * - `"native"`：跳过该函数、保留原生实现，并给出 `BYV101` 诊断。
   * @default "error"
   */
  fallback?: "native" | "error";
  /**
   * 虚拟化函数引用宿主作用域绑定时如何处理。
   *
   * - `"bridge"`：为这些名字生成 getter / setter 活桥接，读写直达原绑定；
   * - `"off"`：不生成桥接，产物保持旧行为（只能读到全局对象上的同名属性，
   *   宿主局部绑定会在运行期抛 `ReferenceError`）；
   * - `"error"`：检测到宿主绑定引用就中断构建，适合不允许产物依赖宿主作用域的场景。
   *
   * 目前只桥接模块顶层声明；外层函数里的局部绑定会给出 `BYV107` 警告。
   * @default "bridge"
   */
  hostBindings?: "bridge" | "off" | "error";
  /**
   * 对字节码容器载荷使用 LZSS 压缩，仅在确实变小时采用。
   * @default false
   */
  compression?: boolean;
  /**
   * 字节码层的可选混淆项。
   * @default { constantPoolShuffle: true }
   */
  obfuscation?: {
    /**
     * 打乱常量池顺序。默认开启；传 `false` 可关闭。
     * 置换序列由 {@link seed} 决定，相同种子可复现。
     * @default true
     */
    constantPoolShuffle?: boolean;
  };
  /**
   * 运行时输出方式。
   * - `{ mode: "import" }`（默认）：产物写入 `import { createRuntime } from "byteveel/runtime"`（或自定义 `specifier`）；
   * - `{ mode: "inline", source }`：把运行时源码直接内联到产物头部，生成自包含文件，无需外部依赖。
   *   `source` 为已打包、含 `createRuntime` 的脚本字符串，可用 `scripts/bundle-runtime.mjs` 生成。
   * @default { mode: "import" }
   */
  runtime?: RuntimeOutput;
  /**
   * 是否启用 transform 结果缓存。缓存以「源码 + 生效选项」的内容哈希为 key，
   * 命中时直接复用上次结果，跳过 acorn 解析与 obfuscate 编译。
   * @default true
   */
  cache?: boolean;
  /**
   * 缓存最大条目数，超出按 LRU 剔除最旧条目。
   * @default 256
   */
  maxCacheSize?: number;
  /**
   * 编译诊断回调。不配置时，warning / error 会转成打包器 warning；
   * 配置后，所有诊断（包括 info）都会通过本回调发出，调用方可自行决定
   * 是否写入构建日志、转成 error 或静默忽略。
   * @default undefined
   */
  onDiagnostic?: (diagnostic: Diagnostic) => void;
}

/**
 * 文件级 `@virtualize-file` 指令：整文件虚拟化，不受 includeMode 影响。
 *
 * 指令正则必须与 core 的 `resolveDirective`（`@(virtualize|native)\b`）用词边界
 * 一致。扫描由 {@link MARKER_SCAN_RE} 一次性完成，不再用
 * `code.includes("@virtualize")` 那样会把 `@virtualized`、`@virtualizeXYZ`
 * 等误判为指令的写法，避免无标注文件也进入编译并产生 BYV102。
 */

/** 没有显式配置时，文件级指令只在默认候选扩展名上生效。 */
const DEFAULT_CANDIDATE = /\.(m?js)$/;

/** 默认排除目录。 */
const DEFAULT_EXCLUDE = [/node_modules/];

/**
 * 大于此体积的文件，若判定为「无需进入编译」的 null 结果，不写入缓存，
 * 避免对一次性出现的大文件做无效的 md5 哈希计算与缓存写入。
 */
const LARGE_FILE_LIMIT = 64 * 1024; // 64 KB

/**
 * 一次扫描源码，收集插件层需要的全部标记，避免多次全文线性扫描。
 *
 * 原先对 `code` 做了四次独立扫描（`PRODUCT_MARKER`、`RUNTIME_MARKER`、
 * `@virtualize-file`、`@virtualize`），这里合并为一次正则遍历。
 * 对超大文件（未命中缓存时）可显著降低扫描开销。
 */
const MARKER_SCAN_RE =
  /(\/\* byteveil:v1 \*\/)|(\/\* byteveil:runtime \*\/)|(@virtualize-file\b)|(@virtualize\b)/g;

interface CodeMarkers {
  /** 源码已含产物标记，已由本插件处理过。 */
  readonly hasProductMarker: boolean;
  /** 源码含运行时入口标记，即 Byteveil 运行时自身。 */
  readonly hasRuntimeMarker: boolean;
  /** 源码含文件级 `@virtualize-file` 指令。 */
  readonly hasFileDirective: boolean;
  /** 源码含函数级 `@virtualize` 指令。 */
  readonly hasFnDirective: boolean;
}

/** 一次遍历收集所有标记，提前退出：四个标记齐全即停止扫描。 */
function scanCodeMarkers(code: string): CodeMarkers {
  let hasProductMarker = false;
  let hasRuntimeMarker = false;
  let hasFileDirective = false;
  let hasFnDirective = false;

  MARKER_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKER_SCAN_RE.exec(code)) !== null) {
    if (match[1] !== undefined) hasProductMarker = true;
    else if (match[2] !== undefined) hasRuntimeMarker = true;
    else if (match[3] !== undefined) hasFileDirective = true;
    else if (match[4] !== undefined) hasFnDirective = true;

    if (
      hasProductMarker &&
      hasRuntimeMarker &&
      hasFileDirective &&
      hasFnDirective
    ) {
      break;
    }
  }

  return {
    hasProductMarker,
    hasRuntimeMarker,
    hasFileDirective,
    hasFnDirective,
  };
}

/**
 * 基于标记与路径做文件选择预判，决定该文件是否需要进入编译。
 *
 * @returns `{ process, wholeFile }`：`process` 为 true 时需要进入 obfuscate；
 *   `wholeFile` 为 true 时整文件虚拟化，否则只虚拟化标注函数。
 */
function selectFile(
  path: string,
  options: ByteveilPluginOptions,
  markers: CodeMarkers,
): { readonly process: boolean; readonly wholeFile: boolean } {
  const includeMode = options.includeMode ?? "whole-file";
  const explicitlySelected = isExplicitlySelected(path, options);
  const candidate = isDirectiveCandidate(path, options);

  const wholeFile =
    (explicitlySelected && includeMode === "whole-file") ||
    ((candidate || explicitlySelected) && markers.hasFileDirective);

  const process =
    wholeFile ||
    (candidate && markers.hasFnDirective) ||
    (explicitlySelected &&
      includeMode === "annotated" &&
      markers.hasFnDirective);

  return { process, wholeFile };
}

/**
 * transform 结果的内容缓存。
 *
 * `obfuscate()` 是 transform 链中最重的环节（acorn 解析、IR 构建、字节码生成），
 * 而同一模块在 watch / HMR / 重复构建下会被多次 transform。缓存以「源码 +
 * 生效选项」的内容哈希为 key，命中时直接复用上次结果，跳过整个编译流水线。
 *
 * 缓存随模块生命周期（单次构建进程），内存占用受 `MAX_CACHE_SIZE` 限制，
 * 超出时剔除最旧条目。
 *
 * 以下情况**不进缓存**：
 * - 仅由 `id` 决定的硬排除（`isHardExcluded`，如 `node_modules`、运行时自身）；
 * - 已含产物标记或运行时标记的文件（每次只需一次快速标记扫描，不值得占用缓存槽位）；
 * - 超过 {@link LARGE_FILE_LIMIT} 且判定为无需编译的 null 结果（避免对一次性大文件做无效哈希）。
 *
 * 仅与源码内容和选项相关，与模块 `id` 无关。
 */
const transformCache = new Map<string, TransformResult | null>();
const MAX_CACHE_SIZE = 256;

/** 把 `RegExp` 列表稳定化为可序列化形式，用于缓存 key。 */
function stableRegExpList(
  regexps?: RegExp[],
): Array<[string, string]> | undefined {
  if (!regexps) return undefined;
  return regexps.map((re) => [re.source, re.flags]);
}

/** 计算本次 transform 的缓存 key：源码 + 模块路径 + 生效选项的内容哈希。
 *
 * 路径必须入 key：文件选择（如默认候选扩展名 `.js/.mjs`、`include`/`exclude`）
 * 仅由路径决定，同一源码在不同路径上可能被不同对待，不能混用缓存。
 */
function cacheKey(
  code: string,
  options: ByteveilPluginOptions,
  path: string,
): string {
  const stable = {
    path,
    seed: options.seed,
    fallback: options.fallback,
    hostBindings: options.hostBindings,
    compression: options.compression,
    obfuscation: options.obfuscation,
    runtime: options.runtime,
    include: stableRegExpList(options.include),
    exclude: stableRegExpList(options.exclude),
    includeMode: options.includeMode,
  };
  return createHash("md5")
    .update(JSON.stringify(stable))
    .update("\0")
    .update(code)
    .digest("hex");
}

/**
 * 从缓存读取，或在未命中后将结果写入缓存。
 *
 * `compute` 返回的 `shouldCache` 决定是否写入缓存：对超大文件的一次性
 * null 结果不写入缓存，避免缓存污染与无效哈希。
 *
 * 未命中时执行完整 transform 并把结果存入缓存；超出上限时剔除最旧条目。
 */
function cachedTransform(
  code: string,
  options: ByteveilPluginOptions,
  path: string,
  compute: () => {
    readonly result: TransformResult | null;
    readonly shouldCache: boolean;
  },
): TransformResult | null {
  if (options.cache !== false) {
    const key = cacheKey(code, options, path);
    const cached = transformCache.get(key);
    if (cached !== undefined) {
      // 命中后重新插入，维持最近使用顺序，避免热模块被新条目挤出缓存。
      transformCache.delete(key);
      transformCache.set(key, cached);
      return cached;
    }
  }

  const { result, shouldCache } = compute();

  if (shouldCache && options.cache !== false) {
    const maxSize = options.maxCacheSize ?? MAX_CACHE_SIZE;
    if (transformCache.size >= maxSize) {
      const oldest = transformCache.keys().next().value;
      if (oldest !== undefined) transformCache.delete(oldest);
    }
    const key = cacheKey(code, options, path);
    transformCache.set(key, result);
  }
  return result;
}

/**
 * node_modules 下的运行时路径：快速跳过，避免多读一次文件。
 *
 * workspace 软链的路径不在这里，改由文件内的 {@link RUNTIME_MARKER} 判断，
 * 不再推断安装目录。
 */
const RUNTIME_IN_NODE_MODULES =
  /\/node_modules\/(?:byteveil|@byteveil\/[^/]+)\//;

/**
 * 安装在 `node_modules` 下的 byteveil 自身包：按安装路径快速跳过。
 * workspace 软链等非 `node_modules` 路径由文件内的 {@link RUNTIME_MARKER} 判断。
 */
function isRuntimeModule(id: string): boolean {
  return RUNTIME_IN_NODE_MODULES.test(id.replace(/\\/g, "/"));
}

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
 * 打包器硬排除：内部虚拟模块、资源查询与 Byteveil 运行时自身。
 * 这些路径无论怎么配置都不会处理。
 *
 * 这条判断只与 `id` 有关，与源码内容无关，因此其结果不进入内容缓存：
 * 同一份源码在不同 id 上的排除规则可能不同。
 */
function isHardExcluded(id: string): boolean {
  if (id.startsWith("\0")) return true;
  if (NON_SOURCE_QUERY.test(id)) return true;
  return isRuntimeModule(filePathOf(id));
}

/**
 * 用正则列表匹配路径。
 *
 * `test()` 会推进带 `g` / `y` 标志的正则的 `lastIndex`，同一正则重复使用时会
 * 交替命中与漏判；匹配前统一归零，保证用户传入任意标志都得到稳定结果。
 */
function matchesAny(regexps: readonly RegExp[], value: string): boolean {
  return regexps.some((re) => {
    if (re.global || re.sticky) re.lastIndex = 0;
    return re.test(value);
  });
}

/** 路径是否命中用户配置的 `exclude`。 */
function isExcluded(path: string, options: ByteveilPluginOptions): boolean {
  const exclude = options.exclude ?? DEFAULT_EXCLUDE;
  return matchesAny(exclude, path);
}

/** 文件路径是否被显式配置的 `include` 选中（不依赖文件级指令）。 */
function isExplicitlySelected(
  path: string,
  options: ByteveilPluginOptions,
): boolean {
  if (!options.include) return false;

  return !isExcluded(path, options) && matchesAny(options.include, path);
}

/** 默认候选文件：未配置 include 时，文件级指令只在这些路径上生效。 */
function isDirectiveCandidate(
  path: string,
  options: ByteveilPluginOptions,
): boolean {
  return !isExcluded(path, options) && DEFAULT_CANDIDATE.test(path);
}

/**
 * 生成路径级候选匹配函数。
 *
 * 只判断“有可能处理”，不读源码；真正是否处理由 {@link transformSource} 结合
 * 文件级 / 函数级标注决定。Webpack 没有源码可读，只能用它在 loader 之前
 * 筛选要交给 loader 的模块。
 *
 * @param options 插件配置，读取 `include` / `exclude`。
 * @returns Rollup 内部 `\0` 模块、资源查询与 Byteveil 运行时目录始终返回
 *   `false`；其余路径在显式选择命中或属于默认候选时返回 `true`。
 */
export function createMatcher(
  options: ByteveilPluginOptions,
): (id: string) => boolean {
  return (id) => {
    if (isHardExcluded(id)) return false;
    const path = filePathOf(id);
    return (
      isExplicitlySelected(path, options) || isDirectiveCandidate(path, options)
    );
  };
}

/**
 * Webpack loader 收到的配置：`obfuscate()` 选项加上插件自用的文件选择字段。
 *
 * Webpack 插件在注册 module rule 时由 {@link toLoaderOptions} 把
 * {@link ByteveilPluginOptions} 收敛成这份配置，loader 再用它调用
 * {@link transformSource}。`include` / `exclude` 必须随配置传递：Webpack 的
 * rule `test` 只做路径预筛，真正的范围判断在 loader 里完成。
 */
export type LoaderOptions = {
  /** 源码解析类型，构建插件固定为 `"module"`。 */
  readonly sourceType: "module";
  /** ECMAScript 解析版本，跟随内置 acorn。 */
  readonly ecmaVersion?: ParseOptions["ecmaVersion"];
  /** 产物模块格式，构建插件固定为 `"module"`。 */
  readonly format: "module";
  /** 混淆种子。 */
  readonly seed: number;
  /** 候选函数无法编译时的回退策略。 */
  readonly fallback: "native" | "error";
  /** 虚拟化函数引用宿主作用域绑定时如何处理。 */
  readonly hostBindings: "bridge" | "off" | "error";
  /** 是否启用 LZSS 压缩。 */
  readonly compression: boolean;
  /** 字节码层的可选混淆项。 */
  readonly obfuscation?: {
    readonly constantPoolShuffle?: boolean;
  };
  /** 运行时输出方式。 */
  readonly runtime:
    | {
        readonly mode: "import";
        readonly specifier?: string;
      }
    | {
        readonly mode: "inline";
        readonly source: string;
      };
  /** 参与虚拟化的模块 id 正则，任一条命中即视为显式选中。 */
  readonly include?: RegExp[];
  /** 命中 `include` 的文件如何虚拟化，见 {@link ByteveilPluginOptions.includeMode}。 */
  readonly includeMode?: "whole-file" | "annotated";
  /** 排除的模块 id 正则，任一条命中即跳过。 */
  readonly exclude?: RegExp[];
};

/**
 * 把插件配置收敛成 `obfuscate()` 的入参。
 *
 * 只挑选插件真正支持的字段，并为打包场景写入更安全的默认值：
 * `format` → `"module"`、`selection` → `"annotated"`、`moduleBody` → 由
 * `includeMode` 决定。
 *
 * @param options 插件配置
 * @returns 传给 `obfuscate()` 的选项对象
 */
export function toObfuscateOptions(
  options: ByteveilPluginOptions,
): LoaderOptions {
  const runtime: RuntimeOutput = options.runtime ?? { mode: "import" };
  return {
    sourceType: "module",
    ecmaVersion: "latest",
    format: "module",
    seed: options.seed ?? 0,
    fallback: options.fallback ?? "error",
    hostBindings: options.hostBindings ?? "bridge",
    compression: options.compression ?? false,
    obfuscation: options.obfuscation ?? { constantPoolShuffle: true },
    runtime:
      runtime.mode === "inline"
        ? { mode: "inline", source: runtime.source }
        : { mode: "import", specifier: runtime.specifier },
  };
}

/**
 * 把插件配置收敛成传给 Webpack loader 的 {@link LoaderOptions}。
 *
 * loader 里的 {@link transformSource} 还要判断文件是否被显式选中；Webpack 的
 * rule `test` 只做路径预筛，所以 `include` / `includeMode` / `exclude` 必须一起传下去。
 *
 * @param options 插件配置
 * @returns 收敛后的 loader 配置，供 loader.cjs 调用 {@link transformSource}
 */
export function toLoaderOptions(options: ByteveilPluginOptions): LoaderOptions {
  return {
    ...toObfuscateOptions(options),
    include: options.include,
    includeMode: options.includeMode,
    exclude: options.exclude,
  };
}

/**
 * 模块转换结果，由 {@link transformSource} 返回。
 *
 * 调用方（Vite/Rollup 的 `transform` 钩子与 Webpack loader）据此把代码交给
 * 打包器，并把诊断转成构建日志。`null` 结果表示模块无需改写，调用方应原样透传。
 */
export interface TransformResult {
  /** 改写后的模块源码（含自动注入的运行时 import）；无需改写时与入参一致。 */
  readonly code: string;
  /** 固定为 `null`：虚拟化发生在 transform 阶段，不产出 sourcemap。 */
  readonly map: null;
  /** 本次编译的诊断，供调用方转成打包器 warning。 */
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * 对单个模块执行虚拟化并注入运行时导入，Vite/Rollup 的 `transform` 钩子与
 * Webpack loader 共用。
 *
 * 返回 `null` 表示该模块无需进入编译（未命中 `include` 且没有文件级或函数级
 * 标注，或已由本插件处理过）。命中 `include` 或带 `@virtualize-file` 时整文件
 * 虚拟化；否则只虚拟化带 `@virtualize` 的函数。
 *
 * @param code 模块源码（应为 ES 模块）
 * @param options 插件配置
 * @param id 模块路径，仅用于报错定位
 * @returns 改写后的源码与诊断；无需进入编译时为 `null`
 * @throws 被标注函数编译失败（`fallback: "error"`），
 *   或模块自带 `createRuntime` 绑定导致运行时无法初始化时抛出
 */
export function transformSource(
  code: string,
  options: ByteveilPluginOptions,
  id = "<unknown>",
): TransformResult | null {
  // 仅由 id 决定的硬排除：不进内容缓存，直接返回（同一源码在不同 id 上排除规则可能不同）。
  if (isHardExcluded(id)) return null;

  const path = filePathOf(id);

  // 默认排除 node_modules 等用户配置的 exclude 路径：不进缓存、不扫描标记，
  // 直接返回 null，避免对 node_modules 下文件做任何无效工作（md5 哈希、
  // 标记正则扫描、缓存 Map 查找等）。
  if (isExcluded(path, options)) return null;

  // 一次扫描收集全部标记，避免对源码做多次全文线性扫描。
  const markers = scanCodeMarkers(code);

  // 已改写过的模块或运行时自身，直接放行，不进入缓存（每次只需一次快速扫描，
  // 比算 md5 哈希更快，且避免缓存被永远-null 的条目污染）。
  if (markers.hasProductMarker || markers.hasRuntimeMarker) return null;

  // 文件选择预判：决定是否需要进入 obfuscate 编译。
  const selection = selectFile(path, options, markers);

  // 明确无需编译且文件体积过大：直接返回 null，不计算缓存 key、不写缓存，
  // 避免对一次性出现的大文件做无效的 md5 哈希计算。
  if (!selection.process && code.length > LARGE_FILE_LIMIT) {
    return null;
  }

  // 缓存命中则直接复用，跳过 acorn 解析与 obfuscate 编译（性能热路径）。
  return cachedTransform(code, options, path, () => {
    if (!selection.process) return { result: null, shouldCache: false };

    let result;
    try {
      const runtime: RuntimeOutput = options.runtime ?? { mode: "import" };

      // 运行时 `import` / `inline` 交给 core 写入：它知道源码里哪些名字被引用 / 声明，
      // 能在必要时改用别名，插件不必再解析产物文本。
      result = obfuscate(code, {
        ...toObfuscateOptions(options),
        // 函数级路径固定用 annotated：源码里出现 `@virtualize` 字样但并未真正
        // 标注函数时，不能让 core 的 auto 退化成全量候选。
        selection: "annotated",
        // 命中的文件总是整模块虚拟化；moduleBody 模式会忽略 selection。
        moduleBody: selection.wholeFile,
        runtime,
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`byteveil: failed to virtualize ${id}: ${detail}`, {
        cause,
      });
    }

    // 源码自带 createRuntime 绑定时，core 不写初始化行，产物会在运行期抛
    // ReferenceError。core 为这种情况留下了标记，不必解析生成的代码形状。
    if (result.code.includes(MISSING_RUNTIME_MARKER)) {
      throw new Error(
        `byteveil: ${id} declares its own \`createRuntime\` binding; ` +
          `rename or remove it so the plugin can inject the runtime`,
      );
    }

    // 诊断回调：优先交给用户自定义处理，未配置时转成打包器 warning。
    const diagnostics = result.diagnostics;
    if (options.onDiagnostic) {
      for (const d of diagnostics) options.onDiagnostic(d);
    }

    return {
      result: { code: result.code, map: null, diagnostics },
      shouldCache: true,
    };
  });
}
