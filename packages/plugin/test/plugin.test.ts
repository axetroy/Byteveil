import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PRODUCT_MARKER, RUNTIME_MARKER } from "byteveil";
import type { Diagnostic } from "@byteveil/core";

import {
  ByteveilWebpackPlugin,
  byteveilPlugin,
  type ByteveilPluginOptions,
} from "../src/index.js";

const FILE = "/* @virtualize-file */\n";
const PLAIN = "/* @virtualize */ function f(a){ return a + 1; }";
const ITER = "/* @virtualize */ function f(a){ return [...a]; }";
const CLASS =
  "/* @virtualize */ function f(){ class A { #x = 1; } return new A(); }";
const BOTH =
  "/* @virtualize */ function f(a){ class A { #x = 1; } return [...a] && new A(); }";
const METHODS =
  "/* @virtualize */ function f(){ return { m(){ return super.toString(); } }.m(); }";
/** 没有任何标注和文件选择的模块。 */
const NO_FILE = "function f(a){ return a + 1; }";

describe("byteveil 插件：完整的运行时入口", () => {
  it("任何产物都只插入完整运行时", () => {
    for (const [source, id] of [
      [PLAIN, "/src/a.js"],
      [ITER, "/src/iter.js"],
      [CLASS, "/src/cls.js"],
      [METHODS, "/src/methods.js"],
      [BOTH, "/src/both.js"],
    ] as const) {
      const code = byteveilPlugin().transform(source, id)?.code ?? "";
      expect(code).toContain(
        'import { createRuntime } from "byteveil/runtime"',
      );
      expect(code).not.toContain("runtime/core");
      expect(code).not.toContain("runtime/features/");
    }
  });

  it("运行时自身带标记时跳过，不看安装路径", () => {
    // workspace 软链下的运行时不在 node_modules 里，以前靠推断目录；
    // 现在认文件内的标记，路径怎么写都不影响。
    const runtimeId = join(
      import.meta.dirname,
      "..",
      "..",
      "core",
      "dist",
      "runtime-entry.js",
    );
    const source = `${RUNTIME_MARKER}\n${PLAIN}`;
    expect(byteveilPlugin().transform(source, runtimeId)).toBeNull();
  });

  it("构建出的运行时入口带标记", async () => {
    // 跳过运行时自身全靠这行标记；构建产物里丢了就退化。
    const file = join(
      import.meta.dirname,
      "..",
      "..",
      "core",
      "dist",
      "runtime-entry.js",
    );
    expect(await readFile(file, "utf8")).toContain(RUNTIME_MARKER);
  });

  it("忽略打包器内部虚拟模块", () => {
    const result = byteveilPlugin().transform(PLAIN, "\0rolldown/runtime.js");
    expect(result).toBeNull();
  });

  it("默认保留 ES 模块的 export 语法", () => {
    const result = byteveilPlugin().transform(
      "/* @virtualize */ export function f(a){ return a + 1; }",
      "/src/esm.js",
    );
    expect(result?.code).toContain("export function f");
    expect(result?.code).not.toMatch(/^\(function/);
  });

  it("源码只引用全局 createRuntime 时不遮蔽它", () => {
    // 注入同名 import 会把用户读的宿主全局换成 byteveil 运行时。
    const source =
      "/* @virtualize */ export function f(a) { return a + 1; }\n" +
      "export const hostRuntime = createRuntime;\n";
    const code =
      byteveilPlugin().transform(source, "/src/global.js")?.code ?? "";

    expect(code).toContain(
      'import { createRuntime as createRuntime1 } from "byteveil/runtime"',
    );
    expect(code).toContain("export const hostRuntime = createRuntime;");
  });

  it("别名注入的产物仍然幂等", () => {
    const source =
      "/* @virtualize */ function f(a) { return a + 1; }\n" +
      "const probe = createRuntime;\n";
    const once = byteveilPlugin().transform(source, "/src/a.js")?.code ?? "";
    expect(once).toContain("createRuntime as createRuntime1");
    expect(byteveilPlugin().transform(once, "/src/a.js")).toBeNull();
  });

  it("文件级指令整模块虚拟化，includeMode whole-file 也整模块处理", () => {
    const source = `${FILE}export const a = 1;\nexport const b = a + 1;\n`;
    const result = byteveilPlugin({ includeMode: "whole-file" }).transform(
      source,
      "/src/body.js",
    );
    expect(result?.code).toContain(
      'import { createRuntime } from "byteveil/runtime"',
    );
    expect(result?.code).toContain("function __bv_module");
    expect(result?.code).toContain("export { a, b }");
  });

  it("显式 runtime specifier 覆盖自动选择", () => {
    const result = byteveilPlugin({
      runtime: { mode: "import", specifier: "custom/runtime" },
    }).transform(PLAIN, "/src/c.js");
    expect(result?.code).toContain('from "custom/runtime"');
  });
});

describe("byteveil 插件：文件选择", () => {
  it("没有标注也不命中文件时不改写模块", () => {
    expect(byteveilPlugin().transform(NO_FILE, "/src/a.js")).toBeNull();
  });

  it("只有函数标注时只替换被标注的函数", () => {
    const source =
      "/* @virtualize */ function f(a) { return a + 1; }\n" +
      "function g(b) { return b * 2; }\n";
    const result = byteveilPlugin().transform(source, "/src/mixed.js");

    expect(result?.code).toContain("createRuntime");
    expect(result?.code).toContain("function g(b) { return b * 2; }");
    expect(result?.code).not.toContain("return a + 1;");
    expect(result?.code).not.toContain("function __bv_module");
  });

  it("文件级指令整文件虚拟化，不管有没有函数标注", () => {
    const source =
      `${FILE}function f(a) { return a + 1; }\n` +
      "function g(b) { return b * 2; }\n";
    const result = byteveilPlugin().transform(source, "/src/whole.js");

    expect(result?.code).toContain("createRuntime");
    expect(result?.code).toContain("function __bv_module");
    expect(result?.code).not.toContain("return a + 1;");
    expect(result?.code).not.toContain("return b * 2;");
  });
});

describe("byteveil 插件：includeMode", () => {
  // 框架文件（.vue / .tsx 等）不是默认候选，需靠 include 圈定范围；
  // includeMode 决定命中文件是整文件虚拟化还是只处理标注函数。
  const VUE_ID = "/src/App.vue?vue&type=script&lang.js";
  const MIXED =
    "function keep(a){ return a + 1; }\n" +
    "/* @virtualize */ function protect(a){ return a * 2; }\n" +
    "function keep2(a){ return a + 3; }";

  it("默认 whole-file：命中 include 即整文件虚拟化，无需指令", () => {
    const result = byteveilPlugin({ include: [/\.vue$/] }).transform(
      NO_FILE,
      VUE_ID,
    );
    expect(result?.code).toContain("function __bv_module");
  });

  it("显式 whole-file 与默认一致", () => {
    const result = byteveilPlugin({
      include: [/\.vue$/],
      includeMode: "whole-file",
    }).transform(NO_FILE, VUE_ID);
    expect(result?.code).toContain("function __bv_module");
  });

  it("annotated：命中 include 只虚拟化标注函数，其余保持原生", () => {
    const result = byteveilPlugin({
      include: [/\.vue$/],
      includeMode: "annotated",
    }).transform(MIXED, VUE_ID);

    expect(result?.code).toContain("createRuntime");
    expect(result?.code).not.toContain("function __bv_module");
    // 标注函数体已被字节码调用替换。
    expect(result?.code).not.toContain("return a * 2;");
    expect(result?.code).toMatch(/function protect\b/);
    // 未标注函数保留原生实现。
    expect(result?.code).toContain("function keep(a){ return a + 1; }");
    expect(result?.code).toContain("function keep2(a){ return a + 3; }");
  });

  it("annotated 模式下文件级 @virtualize-file 仍整文件虚拟化", () => {
    const result = byteveilPlugin({
      include: [/\.vue$/],
      includeMode: "annotated",
    }).transform(`${FILE}${MIXED}`, VUE_ID);
    expect(result?.code).toContain("function __bv_module");
    expect(result?.code).not.toContain("return a + 1;");
  });

  it("annotated 模式下命中 include 但没有有效指令时原样输出", () => {
    const plugin = byteveilPlugin({
      include: [/\.vue$/],
      includeMode: "annotated",
    });
    for (const src of [
      NO_FILE,
      "/* @native */ function f(a){ return a + 1; }",
      // 伪指令不能因子串匹配而误触发编译 / BYV102 诊断。
      "/* @virtualized */ function f(a){ return a + 1; }",
      "/* @virtualizeXYZ */ function f(a){ return a + 1; }",
    ]) {
      const warnings: unknown[] = [];
      const ctx = { warn: (w: unknown) => warnings.push(w) };
      expect(plugin.transform.call(ctx, src, VUE_ID)).toBeNull();
      expect(warnings).toHaveLength(0);
    }
  });

  it("annotated 可通过 Webpack loader 配置传递", () => {
    const compiler: { options: { module?: { rules: unknown[] } } } = {
      options: {},
    };
    new ByteveilWebpackPlugin({
      include: [/\.vue$/],
      includeMode: "annotated",
    }).apply(compiler as never);
    const rules = compiler.options.module?.rules as {
      use: { options: Record<string, unknown> }[];
    }[];
    expect(rules[0]!.use[0]!.options).toMatchObject({
      includeMode: "annotated",
    });
  });
});

describe("byteveil 插件：函数级标注", () => {
  it("未标注的箭头函数不会导致构建失败", () => {
    const source = "export const mul = (a, b) => a * b;";
    expect(byteveilPlugin().transform(source, "/src/arrow.js")).toBeNull();
  });

  it("未紧邻函数的标记不会触发改写", () => {
    const source =
      "// 这里的 @virtualize 只是文档说明\n\nconst a = 1;\nfunction f(x) { return x; }\n";
    expect(byteveilPlugin().transform(source, "/src/stray.js")).toBeNull();
  });

  it("只有 @native 标注时保持原生", () => {
    const source = "/* @native */ function f(a) { return a + 1; }";
    expect(byteveilPlugin().transform(source, "/src/native.js")).toBeNull();
  });
});

const VIRTUALIZE = "/* @virtualize */ export function f(a) { return a + 1; }";

describe("byteveil 插件：指令注释形式", () => {
  // 注释解析由 core 的 resolveDirective 完成：正则 @(virtualize|native)\b
  // 匹配注释正文（Acorn 已去掉分隔符），注释与函数之间只允许空白 / export。
  // 以下用例固化「已支持但未显式覆盖」的注释写法，防止回归。
  const annotate = (comment: string, decl = "function f(a){ return a + 1; }") =>
    `${comment}\n${decl}`;

  it("多行块注释中的 @virtualize 生效", () => {
    const src = annotate("/*\n * @virtualize\n */");
    expect(byteveilPlugin().transform(src, "/src/ml.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("单行 JSDoc /** @virtualize */ 生效", () => {
    const src = annotate("/** @virtualize */");
    expect(byteveilPlugin().transform(src, "/src/jsdoc.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("多行 JSDoc（含描述与 @param）中的 @virtualize 生效", () => {
    const src = annotate(
      "/**\n * Multiplies input.\n * @virtualize\n * @param {number} a\n */",
    );
    expect(byteveilPlugin().transform(src, "/src/jsdoc-ml.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("行注释 // @virtualize 生效", () => {
    const src = annotate("// @virtualize");
    expect(byteveilPlugin().transform(src, "/src/line.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("@virtualize 出现在描述文本中间也能识别", () => {
    const src = annotate("/** Use @virtualize to protect this function. */");
    expect(byteveilPlugin().transform(src, "/src/desc.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("@virtualized（词边界不匹配）不触发改写", () => {
    const src = annotate("/* @virtualized */");
    expect(byteveilPlugin().transform(src, "/src/boundary.js")).toBeNull();
  });

  it("JSDoc 与 export 之间的间隙不影响归属", () => {
    const src = annotate(
      "/**\n * @virtualize\n */",
      "export function f(a){ return a + 1; }",
    );
    expect(byteveilPlugin().transform(src, "/src/exported.js")?.code).toContain(
      "__byteveil",
    );
  });

  it("紧邻函数的 @native 覆盖更早的 @virtualize", () => {
    const src = "// @virtualize\n/* @native */\nfunction f(a){ return a + 1; }";
    expect(byteveilPlugin().transform(src, "/src/closest.js")).toBeNull();
  });
});

describe("byteveil 插件：模块匹配", () => {
  it("剥离 Vite 缓存参数后仍然处理", () => {
    for (const id of [
      "/src/a.js?v=1712",
      "/src/a.js?t=1712345678",
      "/src/a.js?import",
    ]) {
      expect(byteveilPlugin().transform(VIRTUALIZE, id)).not.toBeNull();
    }
  });

  it("跳过非 JS 的资源查询", () => {
    for (const id of [
      "/src/a.js?raw",
      "/src/a.js?url",
      "/src/a.js?worker",
      "/src/a.js?commonjs-proxy",
    ]) {
      expect(byteveilPlugin().transform(VIRTUALIZE, id)).toBeNull();
    }
  });

  it("默认只匹配 .js / .mjs，变体扩展名不处理", () => {
    for (const id of [
      "/src/a.cjs",
      "/src/a.ts",
      "/src/a.mts",
      "/src/a.cts",
      "/src/a.jsx",
      "/src/a.tsx",
      "/src/a.vue",
      "/src/a.svelte",
      "/src/a.astro",
    ]) {
      expect(byteveilPlugin().transform(VIRTUALIZE, id)).toBeNull();
    }
    expect(byteveilPlugin().transform(VIRTUALIZE, "/src/a.js")).not.toBeNull();
    expect(byteveilPlugin().transform(VIRTUALIZE, "/src/a.mjs")).not.toBeNull();
  });

  it("宽泛 include 覆盖 JS/TS 全部变体扩展名", () => {
    const plugin = byteveilPlugin({ include: [/\.[cm]?[jt]sx?$/] });
    for (const id of [
      "/src/a.js",
      "/src/a.mjs",
      "/src/a.cjs",
      "/src/a.ts",
      "/src/a.mts",
      "/src/a.cts",
      "/src/a.jsx",
      "/src/a.tsx",
    ]) {
      expect(plugin.transform(VIRTUALIZE, id)).not.toBeNull();
    }
    // .vue / .svelte 等不在该正则内；查询串剥离后按扩展名判定。
    expect(plugin.transform(VIRTUALIZE, "/src/a.vue")).toBeNull();
    expect(plugin.transform(VIRTUALIZE, "/src/a.ts?v=1712")).not.toBeNull();
  });

  it("应用侧另一份运行时同样被排除", () => {
    const id = "/p/node_modules/byteveil/dist/runtime-entry.js";
    const plugin = byteveilPlugin({ include: [/runtime/], exclude: [] });
    expect(plugin.transform(`${FILE}${NO_FILE}`, id)).toBeNull();
  });

  it("自定义 include / exclude 决定匹配", () => {
    const included = byteveilPlugin({ include: [/\.ts$/] }).transform(
      NO_FILE,
      "/src/a.ts",
    );
    expect(included?.code).toContain("function __bv_module");
    expect(
      byteveilPlugin({ include: [/\.ts$/] }).transform(NO_FILE, "/src/a.js"),
    ).toBeNull();
    expect(
      byteveilPlugin({ exclude: [/vendor/] }).transform(
        NO_FILE,
        "/vendor/a.js",
      ),
    ).toBeNull();
  });

  it("exclude 对文件级指令同样生效", () => {
    expect(
      byteveilPlugin({ exclude: [/vendor/] }).transform(
        `${FILE}${NO_FILE}`,
        "/vendor/a.js",
      ),
    ).toBeNull();
  });

  it("文件级指令让默认候选整文件虚拟化，不要求显式 include", () => {
    const source = `${FILE}${NO_FILE}`;
    const result = byteveilPlugin().transform(source, "/src/a.js");
    expect(result?.code).toContain("function __bv_module");
    expect(
      byteveilPlugin().transform(`${FILE}${NO_FILE}`, "/src/a.mjs"),
    ).not.toBeNull();
  });

  it("文件级指令只适用于默认候选扩展名", () => {
    expect(
      byteveilPlugin().transform(`${FILE}${NO_FILE}`, "/src/a.ts"),
    ).toBeNull();
    expect(
      byteveilPlugin().transform(`${FILE}${NO_FILE}`, "/src/a.cjs"),
    ).toBeNull();
  });

  it("硬排除优先于 include（虚拟模块 / 资源查询 / 运行时目录）", () => {
    const plugin = byteveilPlugin({ include: [/./], exclude: [] });
    expect(plugin.transform(PLAIN, "\0virtual.js")).toBeNull();
    expect(plugin.transform(PLAIN, "/src/a.js?raw")).toBeNull();
    expect(
      plugin.transform(PLAIN, "/app/node_modules/byteveil/dist/runtime.js"),
    ).toBeNull();
  });

  it("include 匹配前剥离查询串", () => {
    const plugin = byteveilPlugin({ include: [/\.ts$/] });
    expect(plugin.transform(NO_FILE, "/src/a.ts?v=1712")).not.toBeNull();
  });

  it("更多非源码资源查询同样跳过", () => {
    for (const id of [
      "/src/a.js?inline",
      "/src/a.js?sharedworker",
      "/src/a.js?commonjs-entry",
      "/src/a.js?worker&x",
      "/src/a.js?raw&x",
    ]) {
      expect(byteveilPlugin().transform(PLAIN, id)).toBeNull();
    }
  });
});

describe("byteveil 插件：产物约束", () => {
  it("以 enforce: post 注册，排在其它插件之后", () => {
    const plugin = byteveilPlugin();
    expect(plugin.enforce).toBe("post");
    // 用 enforce 而不是 transform.order: "post"，后者会排到 Vite 的
    // vite:import-analysis 之后，注入的运行时 import 无法被改写。
    expect(typeof plugin.transform).toBe("function");
  });

  // format 已从插件选项中剔除，传入会是类型错误
  // @ts-expect-error format 不再是插件选项
  const _format: ByteveilPluginOptions = { format: "iife" };

  it("保留 shebang 在首行", () => {
    const source =
      "#!/usr/bin/env node\n/* @virtualize */ function f(a) { return a + 1; }\n";
    const code = byteveilPlugin().transform(source, "/bin/cli.js")?.code ?? "";

    expect(code.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(code).toContain('import { createRuntime } from "byteveil/runtime"');
  });

  it("按产物标记判定已处理，与生成的变量名无关", () => {
    const marked = `${PRODUCT_MARKER}\n// @virtualize\nfunction f(){ return 1; }`;
    expect(byteveilPlugin().transform(marked, "/src/marked.js")).toBeNull();
  });

  it("重复处理同一模块时不再改写（幂等）", () => {
    const once = byteveilPlugin().transform(VIRTUALIZE, "/src/a.js")?.code;
    expect(once).toBeTruthy();
    expect(byteveilPlugin().transform(once ?? "", "/src/a.js")).toBeNull();
  });
});

describe("byteveil 插件：诊断与错误上下文", () => {
  it("把 warning 透传给打包器", () => {
    const warnings: { code?: string; message?: string }[] = [];
    const plugin = byteveilPlugin({ fallback: "native" });
    const ctx = { warn: (warning: unknown) => warnings.push(warning ?? {}) };

    // eval 被拒绝虚拟化，fallback native 时产生 BYV101 警告
    const _result = plugin.transform.call(
      ctx,
      "/* @virtualize */ function f(s) { return eval(s); }",
      "/src/bad.js",
    );

    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.some((w) => String(w.code).startsWith("BYV"))).toBe(true);
  });

  it("onDiagnostic 回调接收所有诊断（含 info）", () => {
    const diagnostics: Diagnostic[] = [];
    const plugin = byteveilPlugin({
      onDiagnostic: (d) => diagnostics.push(d),
    });
    const ctx = { warn: () => undefined };

    plugin.transform.call(ctx, VIRTUALIZE, "/src/diag.js");

    expect(diagnostics.length).toBeGreaterThan(0);
    // info 级别的诊断（如 BYV100）也会通过 onDiagnostic 发出
    expect(diagnostics.some((d) => d.severity === "info")).toBe(true);
  });

  it("正常虚拟化不产生 warning", () => {
    const warnings: unknown[] = [];
    const ctx = { warn: (warning: unknown) => warnings.push(warning) };

    byteveilPlugin().transform.call(ctx, VIRTUALIZE, "/src/ok.js");

    expect(warnings).toHaveLength(0);
  });

  it("编译失败时错误信息带上模块路径", () => {
    const source = "/* @virtualize */ function f(o) { with (o) { return 1; } }";
    expect(() => byteveilPlugin().transform(source, "/src/bad.js")).toThrow(
      /\/src\/bad\.js/,
    );
  });

  it("源码自带 createRuntime 时报错而不是产出坏代码", () => {
    const source =
      "/* @virtualize */ export function f(a) { return a + 1; }\n" +
      "const createRuntime = () => ({ call() {} });\n";
    expect(() => byteveilPlugin().transform(source, "/src/own.js")).toThrow(
      /createRuntime/,
    );
  });
});

describe("byteveil 插件：正则标志", () => {
  it("带 g 标志的 include / exclude 重复匹配结果稳定", () => {
    // 每次换源码避开内容缓存，同一路径重复匹配，验证 lastIndex 不会造成交替命中。
    const plugin = byteveilPlugin({ include: [/\.vue$/g] });
    for (let i = 0; i < 3; i++) {
      const result = plugin.transform(
        `export function f${i}(a) { return a + 1; }`,
        "/src/global-flag.vue",
      );
      expect(result?.code).toContain("function __bv_module");
    }

    const excluding = byteveilPlugin({ exclude: [/vendor/g] });
    for (let i = 0; i < 3; i++) {
      const result = excluding.transform(
        `/* @virtualize-file */\nexport const v${i} = 1;`,
        `/src/vendor-${i}.js`,
      );
      expect(result).toBeNull();
    }
  });
});

describe("byteveil 插件：配置类型", () => {
  it("由插件接管的字段不属于插件配置", () => {
    // 运行时 import 与内联源码由插件处理，编程式字段也不适用于构建插件；
    // 这些字段被剔除，传入应当是类型错误而不是静默忽略。
    // @ts-expect-error runtime.mode "none" 不在插件支持范围内
    const inline: ByteveilPluginOptions = { runtime: { mode: "none" } };
    // @ts-expect-error bytecode 只用于编程式调用
    const bytecode: ByteveilPluginOptions = { bytecode: new Uint8Array() };
    // @ts-expect-error functionName 不再是插件选项
    const fnName: ByteveilPluginOptions = { functionName: "foo" };
    // @ts-expect-error format 不再是插件选项
    const fmt: ByteveilPluginOptions = { format: "iife" };

    // 有效字段仍然可用。
    const valid: ByteveilPluginOptions = { seed: 1, fallback: "native" };

    expect([inline, bytecode, fnName, fmt, valid]).toHaveLength(5);
    expect(valid.seed).toBe(1);
  });
});

describe("byteveil 插件：确定性产出", () => {
  it("相同 seed 产出一致，不同 seed 产出不同", () => {
    const a = byteveilPlugin({ seed: 42 }).transform(VIRTUALIZE, "/src/a.js");
    const b = byteveilPlugin({ seed: 42 }).transform(VIRTUALIZE, "/src/a.js");
    const c = byteveilPlugin({ seed: 7 }).transform(VIRTUALIZE, "/src/a.js");
    expect(a?.code).toBe(b?.code);
    expect(a?.code).not.toBe(c?.code);
  });
});

describe("ByteveilWebpackPlugin", () => {
  it("以 post 规则注册 loader，并把配置收敛为 loader options", () => {
    const compiler: { options: { module?: { rules: unknown[] } } } = {
      options: {},
    };
    const include = [/\.ts$/];
    new ByteveilWebpackPlugin({ seed: 1, include }).apply(compiler as never);

    const rules = compiler.options.module?.rules as {
      enforce: string;
      test: (id: string) => boolean;
      use: { loader: string; options: Record<string, unknown> }[];
    }[];
    expect(rules).toHaveLength(1);
    expect(rules[0]!.enforce).toBe("post");
    expect(typeof rules[0]!.test).toBe("function");
    expect(rules[0]!.test("/src/a.js")).toBe(true);
    expect(rules[0]!.test("/src/a.ts")).toBe(true);
    expect(rules[0]!.test("/app/node_modules/x/a.js")).toBe(false);
    const use = rules[0]!.use[0]!;
    expect(use.loader).toContain("loader.cjs");
    // loader 收到的是收敛后的 obfuscate 选项（默认 module）和路径选择配置。
    expect(use.options).toMatchObject({
      format: "module",
      seed: 1,
      include,
    });
    expect(use.options).not.toHaveProperty("selection");
  });
});
