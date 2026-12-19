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
  PRODUCT_MARKER,
  RUNTIME_MARKER,
  type Diagnostic,
  type ObfuscateOptions,
} from "byteveil";

/**
 * 插件接管或不适用的选项：从配置类型中剔除，避免「传了但静默无效」。
 *
 * - `runtime`：构建插件默认写成 `import`，可用 `runtimeMode` 切换为 `inline`；
 * - `bytecode` / `functionId` / `globalCode`：属于编程式调用与测试运行器场景，
 *   构建插件只处理源码模块。
 */
type PluginManagedOption = "runtime" | "bytecode" | "functionId" | "globalCode";

/** 运行时输出模式：`import`（默认）或 `inline`（自包含单文件场景）。 */
export type RuntimeMode = "import" | "inline";

/**
 * 构建插件配置，继承 `ObfuscateOptions`（已剔除由插件接管的字段）。
 *
 * 插件层的默认值与直接调用 `obfuscate()` 不同，以下为生效值：
 *
 * | 选项 | 插件默认值 | 说明 |
 * | --- | --- | --- |
 * | `format` | `"module"` | 打包器只接受 ES 模块产物 |
 * | `sourceType` | `"module"` | 源模块按 ES 模块解析 |
 * | `ecmaVersion` | `"latest"` | 跟随内置 acorn |
 * | `fallback` | `"error"` | 标注了但编译失败会中断构建 |
 * | `seed` | `undefined`（等价于 0） | 同一构建产出稳定字节码 |
 * | `compression` | `false` | 载荷不压缩 |
 * | `hostBindings` | `"bridge"` | 引用模块顶层绑定时生成 accessor 活桥接 |
 * | `moduleBody` | `false` | 显式开启整模块虚拟化；是否生效还取决于文件选择（见 {@link includeMode}） |
 * | `runtimeMode` | `"import"` | 运行时输出方式：`import` 写 import 语句，`inline` 内联运行时源码 |
 *
 * `runtime`、`bytecode`、`functionId`、`globalCode` 不在本类型中：插件默认把
 * 运行时写成 `import`，或这些字段只用于编程式调用，传入会得到类型错误而不是静默忽略。
 */
export interface ByteveilPluginOptions extends Omit<
  ObfuscateOptions,
  PluginManagedOption
> {
  /**
   * 参与虚拟化的模块 id 正则。命中后是否整文件虚拟化由 {@link includeMode} 决定。
   * 不配置时，文件只有在带 `@virtualize-file` 或函数级 `@virtualize` 标注时
   * 才会进入编译。
   * @default undefined
   */
  include?: RegExp[];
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
   * 排除的模块 id 正则，任一条匹配即跳过。
   * 默认排除 `node_modules`；此外引擎总会跳过 Rollup 内部 `\0` 虚拟模块与
   * Byteveil 运行时自身目录，避免重复虚拟化。
   * @default [/node_modules/]
   */
  exclude?: RegExp[];
  /**
   * 运行时模块标识符，插件据此写入 `import { createRuntime } from …`。
   * @default "byteveil/runtime"
   */
  runtimeSpecifier?: string;
  /**
   * 运行时输出模式。
   * - `"import"`（默认）：产物写入 `import { createRuntime } from "byteveil/runtime"`；
   * - `"inline"`：把运行时源码直接内联到产物头部，生成自包含文件，无需外部依赖。
   *   适合单文件场景或不想引入运行时依赖的场景。内联模式下 `runtimeSpecifier` 无效。
   *
   * 当前版本 `inline` 尚未内置已 bundle 的运行时源码，选 `"inline"` 会抛错，
   * 提示使用 `"import"` 或直接调用 `@byteveil/core` 的 `obfuscate()` 并自行
   * 传入运行时源码。后续版本会按需补全内联能力。
   * @default "import"
   */
  runtimeMode?: RuntimeMode;
}

/**
 * 文件级 `@virtualize-file` 指令：整文件虚拟化，不受 includeMode 影响。
 *
 * 指令正则必须与 core 的 `resolveDirective`（`@(virtualize|native)\b`）用词边界
 * 一致。用 `code.includes("@virtualize")` 会把 `@virtualized`、`@virtualizeXYZ`
 * 等误判为指令，导致无标注文件也进入编译并产生 BYV102。
 */
const FILE_DIRECTIVE_RE = /@virtualize-file\b/;
/** 函数级 `@virtualize` 指令：只虚拟化紧邻该注释的函数。 */
const DIRECTIVE_RE = /@virtualize\b/;

/** 没有显式配置时，文件级指令只在默认候选扩展名上生效。 */
const DEFAULT_CANDIDATE = /\.(m?js)$/;

/** 默认排除目录。 */
const DEFAULT_EXCLUDE = [/node_modules/];

/**
 * node_modules 下的运行时路径：快速跳过，避免多读一次文件。
 *
 * workspace 软链的路径不在这里，改由文件内的 {@link RUNTIME_MARKER} 判断，
 * 不再推断安装目录。
 */
const RUNTIME_IN_NODE_MODULES =
  /\/node_modules\/(?:byteveil|@byteveil\/[^/]+)\//;

/** 运行时自身模块：按文件内的标记判断，不看安装路径。 */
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

/** 路径是否命中用户配置的 `exclude`。 */
function isExcluded(path: string, options: ByteveilPluginOptions): boolean {
  const exclude = options.exclude ?? DEFAULT_EXCLUDE;
  return exclude.some((re) => re.test(path));
}

/** 文件路径是否被显式配置的 `include` 选中（不依赖文件级指令）。 */
function isExplicitlySelected(
  path: string,
  options: ByteveilPluginOptions,
): boolean {
  if (!options.include) return false;

  return (
    !isExcluded(path, options) && options.include.some((re) => re.test(path))
  );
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
export type LoaderOptions = ObfuscateOptions & {
  /** 运行时 import 使用的模块标识符，随配置透传给 core 写入。 */
  readonly runtimeSpecifier?: string;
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
 * 只挑选插件真正支持的字段，并为打包场景写入更安全的默认值：`format` →
 * `"module"`。运行时写入方式不在这里决定，由 {@link transformSource} 统一
 * 固定为 `import`。
 *
 * @param options 插件配置
 * @returns 传给 `obfuscate()` 的选项对象
 */
export function toObfuscateOptions(
  options: ByteveilPluginOptions,
): LoaderOptions {
  return {
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion,
    format: options.format ?? "module",
    seed: options.seed,
    functionName: options.functionName,
    fallback: options.fallback,
    hostBindings: options.hostBindings,
    moduleBody: options.moduleBody,
    compression: options.compression,
    aggregate: options.aggregate,
    obfuscation: options.obfuscation,
    runtimeSpecifier: options.runtimeSpecifier,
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
 * transform 结果的内容缓存。
 *
 * `obfuscate()` 是 transform 链中最重的环节（acorn 解析、IR 构建、字节码生成），
 * 而同一模块在 watch / HMR / 重复构建下会被多次 transform。缓存以「源码 +
 * 生效选项」的内容哈希为 key，命中时直接复用上次结果，跳过整个编译流水线。
 *
 * 缓存随模块生命周期（单次构建进程），内存占用受 `MAX_CACHE_SIZE` 限制，
 * 超出时剔除最旧条目。`null` 结果（无需进入编译的模块）同样会被缓存，
 * 避免重复执行文件选择与标记扫描。
 *
 * 仅与源码内容和选项相关，与模块 `id` 无关：仅由 `id` 决定的硬排除
 *（`isHardExcluded`）不进入缓存，直接返回。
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
    sourceType: options.sourceType ?? "module",
    ecmaVersion: options.ecmaVersion,
    format: options.format ?? "module",
    seed: options.seed,
    functionName: options.functionName,
    fallback: options.fallback,
    hostBindings: options.hostBindings,
    moduleBody: options.moduleBody,
    compression: options.compression,
    aggregate: options.aggregate,
    obfuscation: options.obfuscation,
    runtimeSpecifier: options.runtimeSpecifier,
    runtimeMode: options.runtimeMode ?? "import",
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
 * 未命中时执行完整 transform 并把结果存入缓存；超出上限时剔除最旧条目。
 */
function cachedTransform(
  code: string,
  options: ByteveilPluginOptions,
  path: string,
  compute: () => TransformResult | null,
): TransformResult | null {
  const key = cacheKey(code, options, path);
  const cached = transformCache.get(key);
  if (cached !== undefined) return cached;

  const result = compute();

  if (transformCache.size >= MAX_CACHE_SIZE) {
    const oldest = transformCache.keys().next().value;
    if (oldest !== undefined) transformCache.delete(oldest);
  }
  transformCache.set(key, result);
  return result;
}

/**
 * 对单个模块执行虚拟化并注入运行时导入，Vite/Rollup 的 `transform` 钩子与
 * Webpack loader 共用。
 *
 * 返回 `null` 表示该模块无需进入编译（未命中 `include` 且没有文件级或函数级
 * 标注，或已由本插件处理过）。命中 `include` 或带 `@virtualize-file` 时整文件
 * 虚拟化；否则只虚拟化带 `@virtualize` 的函数。
 *
 * @param code 模块源码（应为 ES 模块，与 {@link ByteveilPluginOptions.format} 匹配）
 * @param options 插件配置；`format` 默认 `"module"`，运行时固定写成 `import`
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

  // 仅由 id 决定的硬排除：不进内容缓存，直接返回（同一源码在不同 id 上排除规则可能不同）。
  if (isHardExcluded(id)) return null;

  const path = filePathOf(id);

  // 缓存命中则直接复用，跳过 acorn 解析与 obfuscate 编译（性能热路径）。
  return cachedTransform(code, options, path, () => {
    // 已改写过的模块直接放行，避免重复虚拟化（插件被注册两次等）。
    // 按 core 写入的标记判断，不去认生成代码里的名字。
    if (code.includes(PRODUCT_MARKER)) return null;
    if (code.includes(RUNTIME_MARKER)) return null;

    // 文件选择：命中 include 或带文件级标注的文件进入编译；否则看函数级标注。
    // includeMode 决定命中 include 的文件是整文件虚拟化，还是只处理标注函数。
    const candidate = isDirectiveCandidate(path, options);
    const explicitlySelected = isExplicitlySelected(path, options);
    const includeMode = options.includeMode ?? "whole-file";
    const wholeFile =
      (explicitlySelected && includeMode === "whole-file") ||
      ((candidate || explicitlySelected) && FILE_DIRECTIVE_RE.test(code));
    const hasFnDirective = DIRECTIVE_RE.test(code);
    // 默认候选文件带函数标注，或命中 include 且 annotated 模式下带函数标注，
    // 才进入编译；两者都没有则跳过。
    if (
      !wholeFile &&
      !(candidate && hasFnDirective) &&
      !(explicitlySelected && includeMode === "annotated" && hasFnDirective)
    ) {
      return null;
    }

    let result;
    try {
      const runtimeMode = options.runtimeMode ?? "import";
      if (runtimeMode === "inline") {
        throw new Error(
          `byteveil: runtimeMode "inline" requires a bundled runtime source string; ` +
            `the plugin does not bundle the runtime yet. Use the default "import" mode, ` +
            `or call \`obfuscate()\` from @byteveil/core directly with a bundled runtime source.`,
        );
      }
      const runtime: { readonly mode: "import"; readonly specifier?: string } =
        {
          mode: "import",
          specifier: options.runtimeSpecifier,
        };

      // 运行时 `import` 交给 core 写入：它知道源码里哪些名字被引用 / 声明，
      // 能在必要时改用别名，插件不必再解析产物文本。
      result = obfuscate(code, {
        ...toObfuscateOptions(options),
        // 函数级路径固定用 annotated：源码里出现 `@virtualize` 字样但并未真正
        // 标注函数时，不能让 core 的 auto 退化成全量候选。
        selection: "annotated",
        // 命中的文件总是整模块虚拟化；moduleBody 模式会忽略 selection。
        moduleBody: wholeFile ? true : options.moduleBody,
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

    return { code: result.code, map: null, diagnostics: result.diagnostics };
  });
}
