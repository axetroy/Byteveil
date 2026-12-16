<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { useData } from "vitepress";
import { compile, decode, disassemble, rewriteModuleBody } from "byteveil";
import { createRuntime } from "byteveil/runtime";
import ConfigPanel from "./ConfigPanel.vue";
import inlineRuntimeSource from "./runtime-inline.js?raw";
// 内嵌运行时的真实体积由打包脚本同批生成（scripts/bundle-runtime.mjs），
// 不在面板里现算，也不写死「87 KB」这类会过期的常数。
import runtimeStats from "./runtime-inline.json";
import { formatBytes } from "./format-bytes";
import { foldInlineRuntime } from "./fold-inline-runtime";
import { computeSizeBreakdown, type SizePart } from "./size-breakdown";

interface DiagnosticLike {
  code?: string;
  severity: string;
  message: string;
}

interface ObfuscateResultLike {
  code: string;
  diagnostics: DiagnosticLike[];
}

type ObfuscateFn = (
  source: string,
  options?: Record<string, unknown>,
) => ObfuscateResultLike;

type CreateRuntimeFn = (
  bytes: Uint8Array,
  options?: Record<string, unknown>,
) => { call: (id: number, args: unknown[], thisArg?: unknown) => unknown };

interface Example {
  name: string;
  desc: string;
  code: string;
}

const { lang, isDark } = useData();
const isZh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const labels = computed(() =>
  isZh.value
    ? {
        seed: "随机种子",
        fallback: "无法编译时保留原生",
        hostBindings: "宿主绑定",
        functionName: "函数名（可选）",
        functionNamePlaceholder: "留空则使用注释",
        moduleBody: "虚拟化整个模块",
        sourceType: "源类型",
        format: "输出格式",
        compression: "压缩字节码",
        constantPool: "常量池扰动",
        inlineRuntime: "内嵌运行时",
        expandRuntime: "展开内嵌运行时",
        foldRuntime: "折叠内嵌运行时",
        runtimeFoldNote:
          "内嵌运行时 {size}：VM 解释器、解码器与特性处理器，机器代码，与下面的业务代码无关。",
        runtimeFoldHint: "仅展示层折叠；“复制产物”与“下载产物”仍是完整文本。",
        sizeBefore: "编译前",
        sizeAfter: "编译后",
        sizeDelta: "相对编译前大小",
        run: "混淆并运行",
        running: "运行中…",
        copy: "复制产物",
        copied: "已复制",
        download: "下载产物",
        retry: "重试",
        reset: "重置示例",
        input: "输入（JavaScript）",
        output: "虚拟化产物",
        ir: "IR 中间产物",
        stack: "调用栈",
        diff: "原生 vs VM",
        bytecode: "字节码",
        size: "体积分解",
        sizeParts: {
          bytecode: "字节码",
          runtime: "内嵌运行时",
          wrapper: "包装器与源码",
        },
        sizeNoteInline:
          "体积按完整产物计：折叠起来的运行时 {size}（gzip {gzip}）照样算在里面。",
        sizeNoteExternal:
          "运行时由宿主提供（构建期 {size} / gzip {gzip}），不属于产物，所以没有那一栏。",
        console: "运行输出",
        stackEmpty: "无调用栈记录",
        diffEmpty: "无对比数据",
        diffTitle: "原生 vs VM 对比",
        diffNative: "原生执行",
        diffVm: "VM 执行",
        diffTime: "耗时",
        diffLines: "行",
        diffMatch: "一致",
        diffMismatch: "不一致",
        diffSummary: "对比摘要",
        diffTotal: "总行数",
        diffSame: "完全一致",
        diffDiff: "存在差异",
        diffRate: "一致率",
        emptyOutput: "选择一个示例或输入代码，然后点击“混淆并运行”。",
        emptyConsole: "运行后，这里会显示 console 输出与异常信息。",
        loading: "正在加载编译器与运行时…",
        loadFailed: "加载编译器或运行时失败。",
        example: "示例",
        examples: {
          sum: "求和（基础算术）",
          factorial: "阶乘（循环）",
          abs: "绝对值（条件分支）",
          closure: "闭包计数器",
          array: "数组与对象操作",
          cls: "闭包与对象方法",
          async: "异步 async/await",
          generator: "生成器 yield*",
          trycatch: "try/catch/finally",
          recursion: "递归（斐波那契）",
          unsupported: "不支持语法（with 语句）",
          class: "类与私有字段",
          host: "宿主绑定桥接（模块顶层 const）",
          moduleBody: "整模块虚拟化（勾选后启用）",
          esm: "ESM 导入与导出",
        },
        unsavedChanges: "您有未保存的更改，确定要切换示例吗？",
      }
    : {
        seed: "Seed",
        fallback: "Keep native when a function cannot compile",
        hostBindings: "Host bindings",
        functionName: "Function name (optional)",
        functionNamePlaceholder: "empty = use directives",
        moduleBody: "Virtualize entire module",
        sourceType: "Source type",
        format: "Output format",
        compression: "Compress bytecode",
        constantPool: "Shuffle constant pool",
        inlineRuntime: "Inline runtime",
        expandRuntime: "Expand inline runtime",
        foldRuntime: "Fold inline runtime",
        runtimeFoldNote:
          "Inline runtime {size}: VM interpreter, decoder and feature handlers — machine code, unrelated to the business code below.",
        runtimeFoldHint:
          "Display-only fold; copy and download still give the full text.",
        sizeBefore: "Before",
        sizeAfter: "After",
        sizeDelta: "relative to source size",
        run: "Obfuscate & Run",
        running: "Running…",
        copy: "Copy output",
        copied: "Copied",
        download: "Download output",
        retry: "Retry",
        reset: "Reset example",
        input: "Input (JavaScript)",
        output: "Virtualized output",
        ir: "IR (intermediate representation)",
        stack: "Call stack",
        diff: "Native vs VM",
        bytecode: "Bytecode",
        size: "Size breakdown",
        sizeParts: {
          bytecode: "Bytecode",
          runtime: "Inline runtime",
          wrapper: "Wrapper & source",
        },
        sizeNoteInline:
          "Sizes count the full product: the folded runtime ({size}, {gzip} gzip) is included.",
        sizeNoteExternal:
          "The runtime is supplied by the host ({size} at build time, {gzip} gzip), so the product does not carry it.",
        console: "Console output",
        stackEmpty: "No call stack recorded",
        diffEmpty: "No comparison data",
        diffTitle: "Native vs VM Comparison",
        diffNative: "Native Execution",
        diffVm: "VM Execution",
        diffTime: "Time",
        diffLines: "lines",
        diffMatch: "Match",
        diffMismatch: "Mismatch",
        diffSummary: "Comparison Summary",
        diffTotal: "Total Lines",
        diffSame: "Fully Match",
        diffDiff: "Has Differences",
        diffRate: "Match Rate",
        emptyOutput:
          "Select an example or type code, then click “Obfuscate & Run”.",
        emptyConsole:
          "Console output and errors from the generated code appear here.",
        loading: "Loading compiler and runtime…",
        loadFailed: "Failed to load the compiler or runtime.",
        example: "Example",
        examples: {
          sum: "Sum (basic arithmetic)",
          factorial: "Factorial (loop)",
          abs: "Absolute value (condition)",
          closure: "Closure counter",
          array: "Array & object",
          cls: "Closure & object method",
          async: "Async/await",
          generator: "Generator yield*",
          trycatch: "try/catch/finally",
          recursion: "Recursion (Fibonacci)",
          unsupported: "Unsupported syntax (with statement)",
          class: "Class & private fields",
          host: "Host binding bridge (module-level const)",
          moduleBody: "Whole module virtualization (enable checkbox)",
          esm: "ESM import & export",
        },
        unsavedChanges:
          "You have unsaved changes. Are you sure you want to switch examples?",
      },
);

const examples: Example[] = [
  {
    name: "sum",
    desc: labels.value.examples.sum,
    code: `// @virtualize
function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) {
    total += i;
  }
  return total;
}

console.log("sumTo(100) =", sumTo(100));`,
  },
  {
    name: "factorial",
    desc: labels.value.examples.factorial,
    code: `// @virtualize
function factorial(n) {
  let result = 1;
  while (n > 1) {
    result *= n;
    n -= 1;
  }
  return result;
}

console.log("factorial(5) =", factorial(5));`,
  },
  {
    name: "abs",
    desc: labels.value.examples.abs,
    code: `// @virtualize
function abs(x) {
  if (x < 0) {
    return -x;
  }
  return x;
}

console.log("abs(-7) =", abs(-7));
console.log("abs(7) =", abs(7));`,
  },
  {
    name: "closure",
    desc: labels.value.examples.closure,
    code: `// @virtualize
function makeCounter() {
  let count = 0;
  return function () {
    count += 1;
    return count;
  };
}

const c = makeCounter();
console.log("c() =", c());
console.log("c() =", c());
console.log("c() =", c());`,
  },
  {
    name: "array",
    desc: labels.value.examples.array,
    code: `// @virtualize
function processArray() {
  const items = [1, 2, 3, 4, 5];
  let sum = 0;
  for (let i = 0; i < items.length; i++) {
    sum += items[i];
  }
  const obj = { a: 1, b: 2 };
  obj.c = obj.a + obj.b;
  return { sum, objC: obj.c };
}

const result = processArray();
console.log("sum =", result.sum);
console.log("obj.c =", result.objC);`,
  },
  {
    name: "cls",
    desc: labels.value.examples.cls,
    code: `// @virtualize
function makePoint(x, y) {
  return {
    x,
    y,
    distance() {
      return Math.sqrt(x * x + y * y);
    },
  };
}

const p = makePoint(3, 4);
console.log("p.x =", p.x);
console.log("p.y =", p.y);
console.log("p.distance() =", p.distance());`,
  },
  {
    name: "async",
    desc: labels.value.examples.async,
    code: `// @virtualize
async function fetchValue() {
  return new Promise((resolve) => {
    setTimeout(() => resolve(42), 10);
  });
}

async function main() {
  const v = await fetchValue();
  console.log("async value =", v);
}

await main();`,
  },
  {
    name: "generator",
    desc: labels.value.examples.generator,
    code: `// @virtualize
function* countUp(limit) {
  for (let i = 1; i <= limit; i++) {
    yield i;
  }
}

const gen = countUp(3);
console.log("gen.next() =", gen.next().value);
console.log("gen.next() =", gen.next().value);
console.log("gen.next() =", gen.next().value);`,
  },
  {
    name: "trycatch",
    desc: labels.value.examples.trycatch,
    code: `// @virtualize
function safeDivide(a, b) {
  try {
    if (b === 0) throw new Error("divide by zero");
    return a / b;
  } catch (e) {
    console.log("caught:", e.message);
    return NaN;
  } finally {
    console.log("finally");
  }
}

console.log("safeDivide(10, 2) =", safeDivide(10, 2));
console.log("safeDivide(10, 0) =", safeDivide(10, 0));`,
  },
  {
    name: "recursion",
    desc: labels.value.examples.recursion,
    code: `// @virtualize
function fib(n) {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

console.log("fib(10) =", fib(10));`,
  },
  {
    name: "unsupported",
    desc: labels.value.examples.unsupported,
    code: `// @virtualize
function withDemo(obj) {
  with (obj) {
    return x + y;
  }
}

console.log(withDemo({ x: 1, y: 2 }));`,
  },
  {
    name: "class",
    desc: labels.value.examples.class,
    code: `// @virtualize
function distance(x, y) {
  class Point {
    #x;
    #y;

    constructor(x, y) {
      this.#x = x;
      this.#y = y;
    }

    length() {
      return Math.sqrt(this.#x * this.#x + this.#y * this.#y);
    }
  }

  return new Point(x, y).length();
}

console.log("distance(3, 4) =", distance(3, 4));`,
  },
  {
    name: "host",
    desc: labels.value.examples.host,
    code: `// Module-level bindings: the bridge reads and writes them live.
const RATE = 3;
let calls = 0;

/* @virtualize */
function scale(n) {
  calls += 1;
  return n * RATE;
}

console.log("scale(4) =", scale(4));
console.log("calls =", calls);`,
  },
  {
    name: "moduleBody",
    desc: labels.value.examples.moduleBody,
    code: `// 勾选“虚拟化整个模块”后，模块体的顶层语句会整体进入虚拟函数。
export const TAX = 0.2;
let total = 0;

function add(price) {
  const withTax = price * (1 + TAX);
  total += withTax;
  return withTax;
}

const first = add(100);
const second = add(50);

export { total };
console.log("first =", first);
console.log("second =", second);
console.log("total =", total);`,
  },
  {
    name: "esm",
    desc: labels.value.examples.esm,
    code: `// @virtualize
import { add } from "./math.js";
import { PI } from "./constants.js";

function circleArea(radius) {
  return PI * add(radius, radius);
}

export { circleArea };

console.log("circleArea(5) =", circleArea(5));`,
  },
];

const t = labels;
const source = ref(examples[0]!.code);
const inputEditorEl = ref<HTMLElement | null>(null);
const diffEditorEl = ref<HTMLElement | null>(null);
const outputEditorEl = ref<HTMLElement | null>(null);
const nativeOutput = ref("");
const vmOutput = ref("");
interface MonacoEditorLike {
  getValue(): string;
  setValue(value: string): void;
  onDidChangeModelContent(listener: (e: unknown) => void): { dispose(): void };
  dispose(): void;
  getModel(): unknown;
  setModel(model: unknown): void;
}

interface MonacoDiffEditorLike {
  setModel(model: unknown): void;
  getModel(): { original: unknown; modified: unknown } | null;
  dispose(): void;
}

interface MonacoModuleLike {
  editor: {
    create(element: HTMLElement, options: unknown): MonacoEditorLike;
    createDiffEditor(
      element: HTMLElement,
      options: unknown,
    ): MonacoDiffEditorLike;
    createModel(value: string, language: string): unknown;
    setTheme(theme: string): void;
  };
}

let inputEditor: MonacoEditorLike | null = null;
let diffEditor: MonacoDiffEditorLike | null = null;
let outputEditor: MonacoEditorLike | null = null;
let monacoModule: MonacoModuleLike | null = null;
let handleKeyDown: ((e: KeyboardEvent) => void) | null = null;
let updatingFromEditor = false;
let updatingFromSource = false;
const selectedExample = ref(examples[0]!.name);
const originalSource = ref(examples[0]!.code);
const output = ref("");
const irText = ref("");
const irError = ref("");
const logs = ref<string[]>([]);
const error = ref("");
const diagnostics = ref<DiagnosticLike[]>([]);
const seed = ref(2026);
const fallbackNative = ref(true);
const hostBindings = ref<"bridge" | "off" | "error">("bridge");
const functionName = ref("");
const moduleBody = ref(false);
const sourceType = ref<"module" | "script">("module");
const outputFormat = ref<"module" | "iife">("module");
const compression = ref(false);
const constantPoolShuffle = ref(false);
const inlineRuntime = ref(false);
const compiledSourceSize = ref(0);
const copied = ref(false);
const busy = ref(false);
const ready = ref(false);
const loadError = ref("");
type TabId = "output" | "ir" | "stack" | "bytecode" | "size";

const activeTab = ref<TabId>("output");
const monacoTheme = computed(() => (isDark.value ? "vs-dark" : "vs"));

// 分割条拖拽状态
const splitterDragging = ref(false);
const inputFlex = ref(38); // 输入面板初始百分比

interface StackFrame {
  id: number;
  name: string;
  args: unknown[];
  event: "enter" | "exit";
  returnValue?: unknown;
  time: number;
}

const stackFrames = ref<StackFrame[]>([]);
const nativeLogs = ref<string[]>([]);
const nativeTime = ref(0);
const vmTime = ref(0);
const diffItems = ref<
  {
    index: number;
    native: string;
    vm: string;
    match: boolean;
  }[]
>([]);
const bytecodeHex = ref("");
const bytecodeDisasm = ref("");
const sizeBreakdown = ref<SizePart[]>([]);

let obfuscateFn: ObfuscateFn | undefined;
let createRuntimeFn: CreateRuntimeFn | undefined;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let isLoadingExample = false;

const textEncoder = new TextEncoder();
const sourceSize = computed(() => textEncoder.encode(source.value).length);
const outputSize = computed(() =>
  output.value ? textEncoder.encode(output.value).length : 0,
);
// 编辑输入后仍用最近一次编译的源码大小，避免拿旧产物与新源码比较。
const displayedSourceSize = computed(() =>
  output.value ? compiledSourceSize.value : sourceSize.value,
);
const sizeDifference = computed(() =>
  output.value ? outputSize.value - displayedSourceSize.value : null,
);

/** 输出面板里是否展开内嵌运行时原文；默认折叠，见 {@link foldInlineRuntime}。 */
const showInlineRuntimeSource = ref(false);

/** 将产物代码中嵌入的 base64 字节码解码为 Uint8Array，避免重新编译源码。 */
function decodeBase64FromProduct(code: string): Uint8Array | null {
  const match = code.match(/createRuntime\("([A-Za-z0-9+/=]+)"/);
  if (!match) return null;
  const base64 = match[1]!;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const sizeDeltaLabel = computed(() => {
  const difference = sizeDifference.value;
  if (difference === null || displayedSourceSize.value === 0) return "";
  const sign = difference > 0 ? "+" : difference < 0 ? "-" : "";
  const ratio = outputSize.value / compiledSourceSize.value;
  return `${sign}${formatBytes(Math.abs(difference))} (${ratio.toFixed(2)}×)`;
});

const sizeDeltaClass = computed(() => {
  const difference = sizeDifference.value;
  if (difference === null) return "";
  if (difference > 0) return "is-larger";
  if (difference < 0) return "is-smaller";
  return "is-equal";
});

const matchedCount = computed(() => {
  return diffItems.value.filter((item) => item.match).length;
});

const mismatchCount = computed(() => {
  return diffItems.value.filter((item) => !item.match).length;
});

const matchRate = computed(() => {
  const total = diffItems.value.length;
  if (total === 0) return "0%";
  return `${((matchedCount.value / total) * 100).toFixed(1)}%`;
});

/** 生成统一 diff 格式文本：空格=相同，-=仅原生，+=仅 VM。 */
const diffText = computed(() => {
  const lines: string[] = [];
  for (const item of diffItems.value) {
    if (item.match) {
      lines.push(`  ${item.native}`);
    } else {
      if (item.native) lines.push(`- ${item.native}`);
      if (item.vm) lines.push(`+ ${item.vm}`);
    }
  }
  return lines;
});

/** 把运行时值转成可读文本；字符串保持原样，其余尽量 JSON 化。 */
function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function appendLog(prefix: string, args: unknown[]): void {
  logs.value.push(prefix + args.map(formatValue).join(" "));
}

interface PlaygroundRuntimeGlobals {
  __byteveilPlaygroundRuntime?: CreateRuntimeFn;
  __byteveilPlaygroundConsole?: Record<string, (...args: unknown[]) => void>;
}

/** 在隔离的作用域里执行产物，并注入完整运行时与 console 收集器。 */
async function execute(code: string, format: "iife" | "module"): Promise<void> {
  if (!createRuntimeFn) throw new Error(t.value.loadFailed);
  const sandboxConsole = {
    log: (...args: unknown[]) => appendLog("", args),
    info: (...args: unknown[]) => appendLog("", args),
    debug: (...args: unknown[]) => appendLog("", args),
    warn: (...args: unknown[]) => appendLog("[warn] ", args),
    error: (...args: unknown[]) => appendLog("[error] ", args),
  };

  /** 包装 createRuntime，在 VM 调用边界记录调用栈帧（仅 Playground 演示用）。 */
  // 必须把 options 原样传下去：产物靠它拿到宿主绑定桥接用的 globals 对象。
  const tracedCreateRuntime = (
    bytes: Uint8Array,
    options?: Record<string, unknown>,
  ) => {
    const rt = createRuntimeFn!(bytes, options);
    const originalCall = rt.call.bind(rt);
    rt.call = (id: number, args: unknown[], thisArg?: unknown) => {
      const name = `f${id}`;
      stackFrames.value.push({
        id,
        name,
        args: args.slice(),
        event: "enter",
        time: Date.now(),
      });
      const ret = originalCall(id, args, thisArg);
      stackFrames.value.push({
        id,
        name,
        args: [],
        event: "exit",
        returnValue: ret,
        time: Date.now(),
      });
      return ret;
    };
    return rt;
  };

  if (format === "iife") {
    // VM 内部使用 LOAD_GLOBAL "console"，需要把沙箱 console 挂到全局，
    // 否则虚拟化函数内部的 console 会绕过沙箱收集器。
    const previousGlobalConsole = globalThis.console;
    (globalThis as any).console = sandboxConsole;
    try {
      // 支持产物中的顶层 await：将 IIFE 改为 async，并等待其完成。
      // 产物末尾是 `})();`，这里要把它当表达式求值，先去掉结尾分号——
      // 否则拼出 `((async function () { … })();)`，括号里的分号是语法错误。
      const asyncCode = code
        .replace("(function () {", "(async function () {")
        .replace(/;\s*$/, "");
      const run = new Function(
        "createRuntime",
        "console",
        "return (async () => { return await (" + asyncCode + "); })();",
      );
      await run(tracedCreateRuntime, sandboxConsole);
    } finally {
      globalThis.console = previousGlobalConsole;
    }
    return;
  }

  // module 产物可能含 import/export，不能交给 new Function；
  // 用 Blob 模块执行，并通过全局变量注入运行时与 console。
  const scope = globalThis as typeof globalThis & PlaygroundRuntimeGlobals;
  const previousRuntime = scope.__byteveilPlaygroundRuntime;
  const previousConsole = scope.__byteveilPlaygroundConsole;
  const previousGlobalConsole = globalThis.console;
  scope.__byteveilPlaygroundRuntime = tracedCreateRuntime;
  scope.__byteveilPlaygroundConsole = sandboxConsole;
  (globalThis as any).console = sandboxConsole;

  const blob = new Blob(
    [
      "const createRuntime = globalThis.__byteveilPlaygroundRuntime;\n",
      "const console = globalThis.__byteveilPlaygroundConsole;\n",
      code,
    ],
    { type: "text/javascript" },
  );
  const url = URL.createObjectURL(blob);
  try {
    await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
    globalThis.console = previousGlobalConsole;
    if (previousRuntime === undefined) {
      delete scope.__byteveilPlaygroundRuntime;
    } else {
      scope.__byteveilPlaygroundRuntime = previousRuntime;
    }
    if (previousConsole === undefined) {
      delete scope.__byteveilPlaygroundConsole;
    } else {
      scope.__byteveilPlaygroundConsole = previousConsole;
    }
  }
}

/** 编译源码为 IR，并反汇编为可读文本。失败时记录错误但不中断主流程。 */
async function compileIr(): Promise<void> {
  irText.value = "";
  irError.value = "";
  try {
    let target = source.value;
    let targetName: string | undefined;
    let parseType = sourceType.value;
    if (moduleBody.value) {
      const rewritten = rewriteModuleBody(source.value, {
        sourceType: "module",
      });
      target = rewritten.code;
      targetName = rewritten.functionName;
      parseType = "module";
    }
    const { module } = compile(target, {
      sourceType: parseType,
      functionName: targetName,
    });
    const dis = disassemble(module);
    irText.value = dis;
  } catch (err) {
    irError.value =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
  }
}

/** 从 URL hash 恢复配置状态。 */
function loadStateFromHash(): void {
  const hash = window.location.hash.slice(1);
  if (!hash) return;
  try {
    const params = new URLSearchParams(hash);
    if (params.has("seed")) seed.value = Number(params.get("seed")) || 2026;
    if (params.has("functionName"))
      functionName.value = params.get("functionName") ?? "";
    if (params.has("moduleBody"))
      moduleBody.value = params.get("moduleBody") === "1";
    if (params.has("sourceType"))
      sourceType.value =
        (params.get("sourceType") as "module" | "script") ?? "module";
    if (params.has("format"))
      outputFormat.value =
        (params.get("format") as "module" | "iife") ?? "module";
    if (params.has("fallback"))
      fallbackNative.value = params.get("fallback") === "1";
    if (params.has("hostBindings"))
      hostBindings.value =
        params.get("hostBindings") === "off" ||
        params.get("hostBindings") === "error"
          ? (params.get("hostBindings") as "off" | "error")
          : "bridge";
    if (params.has("compression"))
      compression.value = params.get("compression") === "1";
    if (params.has("constantPool"))
      constantPoolShuffle.value = params.get("constantPool") === "1";
    if (params.has("inlineRuntime"))
      inlineRuntime.value = params.get("inlineRuntime") === "1";
    if (params.has("example"))
      selectedExample.value = params.get("example") ?? examples[0]!.name;
    if (moduleBody.value) {
      sourceType.value = "module";
      outputFormat.value = "module";
    }
  } catch {
    /* 忽略解析错误，保持默认值。 */
  }
}

/** 将当前配置写入 URL hash（不包含源码，源码过长不适合存 hash）。 */
function saveStateToHash(): void {
  const params = new URLSearchParams();
  params.set("seed", String(seed.value));
  params.set("functionName", functionName.value);
  params.set("moduleBody", moduleBody.value ? "1" : "0");
  params.set("sourceType", sourceType.value);
  params.set("format", outputFormat.value);
  params.set("fallback", fallbackNative.value ? "1" : "0");
  params.set("hostBindings", hostBindings.value);
  params.set("compression", compression.value ? "1" : "0");
  params.set("constantPool", constantPoolShuffle.value ? "1" : "0");
  params.set("inlineRuntime", inlineRuntime.value ? "1" : "0");
  params.set("example", selectedExample.value);
  window.location.replace(`#${params.toString()}`);
}

/** 防抖包装：延迟 500ms 后自动重新编译运行。 */
function scheduleAutoRun(): void {
  if (isLoadingExample) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (!ready.value || busy.value) return;
    void run();
  }, 500);
}

async function run(): Promise<void> {
  if (!ready.value) return;
  busy.value = true;
  error.value = "";
  logs.value = [];
  diagnostics.value = [];
  copied.value = false;
  irText.value = "";
  irError.value = "";
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  sizeBreakdown.value = [];

  try {
    // P0：编译源码为虚拟化产物
    const result = await compileProduct();
    compiledSourceSize.value = sourceSize.value;
    output.value = result.code;
    diagnostics.value = result.diagnostics;

    // 编译 IR 并反汇编（用于 IR 标签页展示）
    await compileIr();

    // 执行虚拟化产物
    const vmResult = await runVMExecution(result.code);

    // 执行原生代码对比
    const nativeResult = await runNativeExecution();

    // 构建结构化 diff 数据
    buildDiffData(nativeResult.logs, vmResult.logs);

    // 生成字节码显示
    await generateBytecodeDisplay();

    // 体积分解
    sizeBreakdown.value = computeSizeBreakdown(result.code);

    // 恢复 VM logs 显示（P0 的 console 输出）
    logs.value = vmResult.logs;

    // 配置变更后同步到 URL
    saveStateToHash();
  } catch (err) {
    const errMsg =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    error.value = errMsg;
    output.value = `// 编译或执行失败:\n// ${errMsg}`;
    // 自动切换到输出面板，让用户立即看到错误
    activeTab.value = "output";
  } finally {
    busy.value = false;
  }
}

/** 编译源码为虚拟化产物。 */
async function compileProduct() {
  if (!obfuscateFn) throw new Error(t.value.loadFailed);
  return obfuscateFn(source.value, {
    format: moduleBody.value ? "module" : outputFormat.value,
    fallback: fallbackNative.value ? "native" : "error",
    hostBindings: hostBindings.value,
    seed: Number(seed.value) || 0,
    sourceType: moduleBody.value ? "module" : sourceType.value,
    functionName: moduleBody.value
      ? undefined
      : functionName.value.trim() || undefined,
    moduleBody: moduleBody.value,
    compression: compression.value,
    obfuscation: { constantPoolShuffle: constantPoolShuffle.value },
    runtime: inlineRuntime.value
      ? { mode: "inline", source: inlineRuntimeSource }
      : { mode: "none" },
  });
}

/** 执行虚拟化产物，返回执行时间和日志。 */
async function runVMExecution(code: string) {
  const vmStart = performance.now();
  await execute(code, moduleBody.value ? "module" : outputFormat.value);
  const vmEnd = performance.now();
  vmTime.value = vmEnd - vmStart;
  return { time: vmTime.value, logs: [...logs.value] };
}

/** 执行原生代码对比，返回执行时间和日志。 */
async function runNativeExecution() {
  nativeLogs.value = [];
  const nativeStart = performance.now();
  try {
    const nativeSource = source.value.replace(/\/\/\s*@virtualize\s*/g, "");
    const nativeConsole = {
      log: (...args: unknown[]) =>
        nativeLogs.value.push(args.map(formatValue).join(" ")),
      info: (...args: unknown[]) =>
        nativeLogs.value.push(args.map(formatValue).join(" ")),
      debug: (...args: unknown[]) =>
        nativeLogs.value.push(args.map(formatValue).join(" ")),
      warn: (...args: unknown[]) =>
        nativeLogs.value.push("[warn] " + args.map(formatValue).join(" ")),
      error: (...args: unknown[]) =>
        nativeLogs.value.push("[error] " + args.map(formatValue).join(" ")),
    };
    if (/^\s*(?:import|export)\b/m.test(nativeSource)) {
      // 含 import/export 的模块不能交给 new Function，改用 Blob 模块执行。
      const scope = globalThis as typeof globalThis & PlaygroundRuntimeGlobals;
      const previousConsole = scope.__byteveilPlaygroundConsole;
      const previousGlobalConsole = globalThis.console;
      scope.__byteveilPlaygroundConsole = nativeConsole;
      (globalThis as any).console = nativeConsole;
      const blob = new Blob(
        [
          "const console = globalThis.__byteveilPlaygroundConsole;\n",
          nativeSource,
        ],
        { type: "text/javascript" },
      );
      const url = URL.createObjectURL(blob);
      try {
        await import(/* @vite-ignore */ url);
      } finally {
        URL.revokeObjectURL(url);
        globalThis.console = previousGlobalConsole;
        if (previousConsole === undefined) {
          delete scope.__byteveilPlaygroundConsole;
        } else {
          scope.__byteveilPlaygroundConsole = previousConsole;
        }
      }
    } else {
      const runNative = new Function(
        "console",
        "return (async () => { " + nativeSource + " })();",
      );
      await runNative(nativeConsole);
    }
    const nativeEnd = performance.now();
    nativeTime.value = nativeEnd - nativeStart;
  } catch (err) {
    nativeLogs.value.push(
      `Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
  }
  return { time: nativeTime.value, logs: [...nativeLogs.value] };
}

/** 从原生日志和 VM 日志构建 diff 数据。 */
function buildDiffData(nativeLogs: string[], vmLogs: string[]) {
  const n = Math.max(nativeLogs.length, vmLogs.length);
  const items: {
    index: number;
    native: string;
    vm: string;
    match: boolean;
  }[] = [];
  for (let i = 0; i < n; i++) {
    const nativeLine = nativeLogs[i] ?? "";
    const vmLine = vmLogs[i] ?? "";
    items.push({
      index: i + 1,
      native: nativeLine,
      vm: vmLine,
      match: nativeLine === vmLine,
    });
  }
  diffItems.value = items;
  nativeOutput.value = nativeLogs.join("\n");
  vmOutput.value = vmLogs.join("\n");
}

/** 生成字节码十六进制和反汇编显示。
 *
 * 从产物代码中嵌入的 base64 字节码提取，避免重新编译源码。
 */
async function generateBytecodeDisplay() {
  try {
    const bytes = decodeBase64FromProduct(output.value);
    if (!bytes) {
      bytecodeHex.value = "";
      bytecodeDisasm.value = "";
      return;
    }
    const lines: string[] = [];
    for (let i = 0; i < bytes.length; i += 16) {
      const chunk = bytes.slice(i, i + 16);
      const hexParts: string[] = [];
      const asciiParts: string[] = [];
      for (let j = 0; j < chunk.length; j++) {
        const b = chunk[j]!;
        hexParts.push(b.toString(16).padStart(2, "0"));
        asciiParts.push(b >= 32 && b < 127 ? String.fromCharCode(b) : ".");
      }
      const addr = i.toString(16).padStart(6, "0");
      lines.push(
        `${addr}  ${hexParts.join(" ").padEnd(49)}  ${asciiParts.join("")}`,
      );
    }
    bytecodeHex.value = lines.join("\n") || "(empty)";

    // 尝试从字节码反汇编（部分产物可能无法解析）
    try {
      const module = decode(bytes);
      bytecodeDisasm.value = disassemble(module);
    } catch {
      bytecodeDisasm.value = "";
    }
  } catch (err) {
    bytecodeHex.value = "";
    bytecodeDisasm.value = String(
      err instanceof Error ? (err.stack ?? err.message) : err,
    );
  }
}

/** 把调用栈帧渲染为可读文本。 */
function renderStack(frames: StackFrame[]): string {
  const lines: string[] = [];
  let depth = 0;
  for (const fr of frames) {
    const indent = "  ".repeat(Math.max(0, depth));
    if (fr.event === "enter") {
      const argsText = fr.args.map(formatValue).join(", ");
      lines.push(`${indent}▶ ${fr.name}(${argsText})`);
      depth++;
    } else {
      depth--;
      const ret = formatValue(fr.returnValue);
      lines.push(`${indent}◀ ${fr.name} → ${ret}`);
    }
  }
  return lines.join("\n") || "(no frames)";
}

/** 折叠后的产物（未内嵌运行时则与原文相同），见 fold-inline-runtime.ts。 */
const outputFolded = computed(() =>
  foldInlineRuntime(output.value, {
    note: t.value.runtimeFoldNote,
    hint: t.value.runtimeFoldHint,
  }),
);

/** 当前产物是否真的内嵌了运行时（决定是否显示折叠开关）。 */
const hasInlineRuntime = computed(() => outputFolded.value !== output.value);
/** 体积分解的计量口径：折叠只改展示；未内嵌时运行时不在产物里。复制时一并带上。 */
const sizeNote = computed(() => {
  const template = hasInlineRuntime.value
    ? t.value.sizeNoteInline
    : t.value.sizeNoteExternal;
  return template
    .replace("{size}", formatBytes(runtimeStats.bytes))
    .replace("{gzip}", formatBytes(runtimeStats.gzipBytes));
});
/** 编辑器与只读展示使用的文本；始终从 `output` 派生，不反向写回。 */
const outputDisplay = computed(() =>
  showInlineRuntimeSource.value ? output.value : outputFolded.value,
);

async function copyOutput(): Promise<void> {
  let text: string;
  if (activeTab.value === "ir") text = irText.value || irError.value || "";
  else if (activeTab.value === "bytecode") text = bytecodeHex.value || "";
  else if (activeTab.value === "size") {
    if (!sizeBreakdown.value.length) return;
    text = [
      ...sizeBreakdown.value.map(
        (p) =>
          `${t.value.sizeParts[p.kind]}: ${formatBytes(p.bytes)} (${p.percent.toFixed(1)}%)`,
      ),
      "",
      sizeNote.value,
    ].join("\n");
  } else text = output.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copied.value = true;
    window.setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    /* 剪贴板不可用时忽略。 */
  }
}

async function downloadOutput(): Promise<void> {
  if (!output.value) return;
  try {
    const blob = new Blob([output.value], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `byteveil-output-${Date.now()}.js`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch {
    /* 下载失败时忽略。 */
  }
}

async function retryLoad(): Promise<void> {
  loadError.value = "";
  error.value = "";
  output.value = "";
  logs.value = [];
  ready.value = false;
  try {
    const [core, runtime] = await Promise.all([
      import("byteveil"),
      import("byteveil/runtime"),
    ]);
    obfuscateFn = core.obfuscate as ObfuscateFn;
    createRuntimeFn = runtime.createRuntime as CreateRuntimeFn;
    ready.value = true;
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : t.value.loadFailed;
  }
}

function reset(): void {
  const ex = examples.find((e) => e.name === selectedExample.value);
  if (!ex) return;
  if (source.value.trim() !== originalSource.value.trim()) {
    if (!window.confirm(t.value.unsavedChanges)) return;
  }
  source.value = ex.code;
  output.value = "";
  irText.value = "";
  irError.value = "";
  compiledSourceSize.value = 0;
  logs.value = [];
  diagnostics.value = [];
  nativeLogs.value = [];
  error.value = "";
  copied.value = false;
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  sizeBreakdown.value = [];
  nativeTime.value = 0;
  vmTime.value = 0;
  diffItems.value = [];
  nativeOutput.value = "";
  vmOutput.value = "";
  inlineRuntime.value = false;
}

function loadExample(name: string): void {
  const ex = examples.find((e) => e.name === name);
  if (!ex) return;
  // 检查未保存更改
  if (source.value.trim() !== originalSource.value.trim()) {
    if (!window.confirm(t.value.unsavedChanges)) return;
  }
  isLoadingExample = true;
  selectedExample.value = name;
  source.value = ex.code;
  originalSource.value = ex.code;
  output.value = "";
  irText.value = "";
  irError.value = "";
  compiledSourceSize.value = 0;
  logs.value = [];
  diagnostics.value = [];
  nativeLogs.value = [];
  error.value = "";
  copied.value = false;
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  sizeBreakdown.value = [];
  nativeTime.value = 0;
  vmTime.value = 0;
  diffItems.value = [];
  nativeOutput.value = "";
  vmOutput.value = "";
  inlineRuntime.value = false;
  // 示例切换后同步 URL 中的 example 选中状态
  saveStateToHash();
  setTimeout(() => {
    isLoadingExample = false;
    scheduleAutoRun();
  }, 100);
}

/** 分割条拖拽：mousedown/touchstart 开始，mousemove/touchmove 调整，mouseup/touchend 结束。 */
function startSplitterDrag(event: MouseEvent | TouchEvent): void {
  splitterDragging.value = true;
  document.addEventListener("mousemove", onSplitterMove);
  document.addEventListener("touchmove", onSplitterMove, { passive: false });
  document.addEventListener("mouseup", stopSplitterDrag);
  document.addEventListener("touchend", stopSplitterDrag);
}

function onSplitterMove(event: MouseEvent | TouchEvent): void {
  if (!splitterDragging.value) return;
  event.preventDefault();
  const main = document.querySelector(".bv-pg-main") as HTMLElement | null;
  if (!main) return;
  const rect = main.getBoundingClientRect();
  const clientX =
    event instanceof TouchEvent
      ? event.touches[0]!.clientX
      : (event as MouseEvent).clientX;
  let percent = ((clientX - rect.left) / rect.width) * 100;
  percent = Math.max(25, Math.min(75, percent));
  inputFlex.value = percent;
}

function stopSplitterDrag(): void {
  splitterDragging.value = false;
  document.removeEventListener("mousemove", onSplitterMove);
  document.removeEventListener("touchmove", onSplitterMove);
  document.removeEventListener("mouseup", stopSplitterDrag);
  document.removeEventListener("touchend", stopSplitterDrag);
}

async function loadMonaco(): Promise<any> {
  if (monacoModule) return monacoModule;
  if (typeof window !== "undefined") {
    (window as any).MonacoEnvironment = {
      getWorker(_moduleId: string, label: string) {
        if (label === "typescript" || label === "javascript") {
          return new Worker(
            new URL(
              "../../../node_modules/monaco-editor/esm/vs/language/typescript/ts.worker.js",
              import.meta.url,
            ),
            { type: "module" },
          );
        }
        return new Worker(
          new URL(
            "../../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js",
            import.meta.url,
          ),
          { type: "module" },
        );
      },
    };
  }
  // 编辑器界面（右键菜单、命令面板等）跟随文档语言：Monaco 在首次 import 时读取
  // `globalThis._VSCODE_NLS_*`，所以语言包必须在此之前加载。
  if (isZh.value) {
    await import("monaco-editor/nls/lang/zh-cn.js");
  }
  monacoModule = await import("monaco-editor");
  return monacoModule;
}

onMounted(async () => {
  // 先恢复 URL 状态（包括选中示例），再加载示例代码
  loadStateFromHash();

  try {
    const [core, runtime] = await Promise.all([
      import("byteveil"),
      import("byteveil/runtime"),
    ]);
    obfuscateFn = core.obfuscate as ObfuscateFn;
    createRuntimeFn = runtime.createRuntime as CreateRuntimeFn;
    ready.value = true;
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : t.value.loadFailed;
  }
});

/** 只拦截 Ctrl/Cmd+Enter。Ctrl/Cmd+C 必须留给浏览器：劫持它会让编辑器里选中的
 * 文本无法复制（之前这里调 copyOutput() 并 preventDefault()）。复制产物走按钮。 */
handleKeyDown = (e: KeyboardEvent) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    void run();
  }
};

onMounted(async () => {
  document.body.classList.add("bv-playground-page");
  const m = await loadMonaco();
  if (inputEditorEl.value) {
    inputEditor = m.editor.create(inputEditorEl.value, {
      value: source.value,
      language: "javascript",
      theme: monacoTheme.value,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      scrollBeyondLastLine: false,
    });
    inputEditor!.onDidChangeModelContent(() => {
      if (updatingFromSource) return;
      updatingFromEditor = true;
      source.value = inputEditor!.getValue();
      updatingFromEditor = false;
      scheduleAutoRun();
    });
  }

  window.addEventListener("keydown", handleKeyDown);
});

onBeforeUnmount(() => {
  document.body.classList.remove("bv-playground-page");
  if (inputEditor) inputEditor.dispose();
  if (diffEditor) diffEditor.dispose();
  if (outputEditor) outputEditor.dispose();
  if (handleKeyDown) window.removeEventListener("keydown", handleKeyDown);
});

function updateDiffEditor(): void {
  if (!diffEditor || !monacoModule) return;
  const oldModel = diffEditor.getModel();
  const originalModel = monacoModule.editor.createModel(
    nativeOutput.value,
    "plaintext",
  );
  const modifiedModel = monacoModule.editor.createModel(
    vmOutput.value,
    "plaintext",
  );
  diffEditor.setModel({ original: originalModel, modified: modifiedModel });
  if (oldModel) {
    (oldModel.original as { dispose?: () => void })?.dispose?.();
    (oldModel.modified as { dispose?: () => void })?.dispose?.();
  }
}

watch(
  [diffItems, nativeOutput, vmOutput],
  async () => {
    // 数据清空时也要同步：让 Monaco 显示空白，而不是保留上一次的 diff。
    // 仅当两根输出模型都为空且编辑器尚未创建时，才无需加载 Monaco。
    if (
      !diffItems.value.length &&
      !nativeOutput.value &&
      !vmOutput.value &&
      !diffEditor
    ) {
      return;
    }
    await nextTick();
    const m = await loadMonaco();
    if (!diffEditorEl.value) return;
    if (!diffEditor) {
      diffEditor = m.editor.createDiffEditor(diffEditorEl.value, {
        readOnly: true,
        theme: monacoTheme.value,
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        scrollBeyondLastLine: false,
      });
    }
    updateDiffEditor();
  },
  { flush: "post" },
);

async function ensureOutputEditor() {
  if (activeTab.value !== "output" || !output.value) return;
  await nextTick();
  if (!outputEditorEl.value) return;
  if (outputEditor) {
    outputEditor.setValue(outputDisplay.value);
    return;
  }
  const m = await loadMonaco();
  if (!outputEditorEl.value) return;
  outputEditor = m.editor.create(outputEditorEl.value, {
    value: outputDisplay.value,
    language: "javascript",
    readOnly: true,
    theme: monacoTheme.value,
    automaticLayout: true,
    minimap: { enabled: false },
    lineNumbers: "on",
    fontSize: 13,
    scrollBeyondLastLine: false,
  });
}

watch(output, () => {
  if (!output.value) {
    if (outputEditor) {
      outputEditor.dispose();
      outputEditor = null;
    }
    return;
  }
  void ensureOutputEditor();
});

// 折叠 / 展开只换展示文本，不碰 `output`（复制与下载始终取原文）。
watch(outputDisplay, () => {
  if (outputEditor) outputEditor.setValue(outputDisplay.value);
});

watch(activeTab, (tab) => {
  if (tab !== "output" && outputEditor) {
    outputEditor.dispose();
    outputEditor = null;
  }
  void ensureOutputEditor();
});

watch(monacoTheme, (theme) => {
  if (monacoModule) monacoModule.editor.setTheme(theme);
});

// 整模块虚拟化只支持 module 源类型与 module 输出格式。
watch(moduleBody, (enabled) => {
  if (!enabled) return;
  sourceType.value = "module";
  outputFormat.value = "module";
});

// 选中示例变化时加载对应代码。
watch(
  selectedExample,
  (name) => {
    if (name) loadExample(name);
  },
  { flush: "post" },
);

// 源码手动编辑时自动 debounce 重新编译；加载示例或程序化修改不触发。
watch(
  source,
  (newVal) => {
    if (updatingFromEditor) return;
    // 编辑器可能还没创建（首次加载、从 URL hash 恢复示例），这时只需更新 source：
    // 创建编辑器时直接拿当时的 source 作为初始文本。
    if (inputEditor && inputEditor.getValue() !== newVal) {
      updatingFromSource = true;
      inputEditor.setValue(newVal);
      updatingFromSource = false;
    }
    if (isLoadingExample) return;
    scheduleAutoRun();
  },
  { flush: "post" },
);

// 组件卸载时清理定时器
onMounted(() => {
  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
  };
});
</script>

<template>
  <div class="bv-playground">
    <ConfigPanel
      :labels="t"
      v-model:seed="seed"
      v-model:functionName="functionName"
      v-model:moduleBody="moduleBody"
      v-model:sourceType="sourceType"
      v-model:outputFormat="outputFormat"
      v-model:fallbackNative="fallbackNative"
      v-model:hostBindings="hostBindings"
      v-model:compression="compression"
      v-model:constantPoolShuffle="constantPoolShuffle"
      v-model:inlineRuntime="inlineRuntime"
      :busy="busy"
      :ready="ready"
      :copied="copied"
      :loadFailed="!!loadError"
      :output="output"
      :examples="examples"
      v-model:selectedExample="selectedExample"
      @run="run"
      @copy="copyOutput"
      @download="downloadOutput"
      @reset="reset"
      @retry="retryLoad"
    />

    <p v-if="!ready" class="bv-pg-hint">
      {{ loadError ? `${t.loadFailed} ${loadError}` : t.loading }}
    </p>

    <div class="bv-pg-main">
      <section
        class="bv-pg-pane bv-pg-pane-input"
        :style="{ flex: `1 1 ${inputFlex}%` }"
      >
        <header>{{ t.input }}</header>
        <div
          ref="inputEditorEl"
          class="bv-pg-monaco bv-pg-input-editor"
          :aria-label="t.input"
        ></div>
      </section>

      <div
        class="bv-pg-splitter"
        :class="{ dragging: splitterDragging }"
        @mousedown="startSplitterDrag"
        @touchstart="startSplitterDrag"
      ></div>

      <section
        class="bv-pg-pane bv-pg-pane-output"
        :style="{ flex: `1 1 ${100 - inputFlex}%` }"
      >
        <header class="bv-pg-pane-header">
          <div class="bv-pg-tabs">
            <button
              class="bv-pg-tab"
              :class="{ active: activeTab === 'output' }"
              @click="activeTab = 'output'"
            >
              {{ t.output }}
            </button>
            <button
              class="bv-pg-tab"
              :class="{ active: activeTab === 'ir' }"
              @click="activeTab = 'ir'"
            >
              {{ t.ir }}
            </button>
            <button
              class="bv-pg-tab"
              :class="{ active: activeTab === 'stack' }"
              @click="activeTab = 'stack'"
            >
              {{ t.stack }}
            </button>
            <button
              class="bv-pg-tab"
              :class="{ active: activeTab === 'bytecode' }"
              @click="activeTab = 'bytecode'"
            >
              {{ t.bytecode }}
            </button>
            <button
              class="bv-pg-tab"
              :class="{ active: activeTab === 'size' }"
              @click="activeTab = 'size'"
            >
              {{ t.size }}
            </button>
          </div>
          <button
            v-if="activeTab === 'output' && hasInlineRuntime"
            type="button"
            class="bv-pg-fold"
            :aria-pressed="showInlineRuntimeSource"
            @click="showInlineRuntimeSource = !showInlineRuntimeSource"
          >
            {{ showInlineRuntimeSource ? t.foldRuntime : t.expandRuntime }}
          </button>
          <span class="bv-pg-sizes" :title="t.sizeDelta">
            <span
              >{{ t.sizeBefore }} {{ formatBytes(displayedSourceSize) }}</span
            >
            <span class="bv-pg-size-arrow" aria-hidden="true">→</span>
            <span>
              {{ t.sizeAfter }}
              {{ output ? formatBytes(outputSize) : "—" }}
            </span>
            <span
              v-if="sizeDifference !== null"
              class="bv-pg-delta"
              :class="sizeDeltaClass"
            >
              {{ sizeDeltaLabel }}
            </span>
          </span>
        </header>
        <div class="bv-pg-code-wrap">
          <div
            v-if="activeTab === 'output' && output"
            ref="outputEditorEl"
            class="bv-pg-monaco bv-pg-output-editor"
          ></div>
          <pre
            v-if="activeTab === 'ir'"
            class="bv-pg-code bv-pg-output"
          ><code v-if="irText">{{ irText }}</code><code v-else-if="irError" class="bv-pg-error">{{ irError }}</code></pre>

          <pre
            v-if="activeTab === 'stack'"
            class="bv-pg-code bv-pg-output"
          ><code>{{ stackFrames.length ? renderStack(stackFrames) : t.stackEmpty }}</code></pre>

          <!-- P2 字节码物理视图 -->
          <pre
            v-if="activeTab === 'bytecode'"
            class="bv-pg-code bv-pg-output"
          ><code v-if="bytecodeHex">{{ bytecodeHex }}</code></pre>

          <!-- P3 体积分解 -->
          <div v-if="activeTab === 'size'" class="bv-pg-size-panel">
            <div
              v-for="part in sizeBreakdown"
              :key="part.kind"
              class="bv-pg-size-bar"
            >
              <span class="bv-pg-size-label">{{ t.sizeParts[part.kind] }}</span>
              <div class="bv-pg-size-track">
                <div
                  class="bv-pg-size-fill"
                  :style="{ width: part.percent + '%' }"
                ></div>
              </div>
              <span class="bv-pg-size-value"
                >{{ formatBytes(part.bytes) }} ({{
                  part.percent.toFixed(1)
                }}%)</span
              >
            </div>
            <!-- 计量口径：折叠只改展示；未内嵌时运行时不在产物里（数字取自构建期统计） -->
            <p v-if="sizeBreakdown.length" class="bv-pg-size-note">
              {{ sizeNote }}
            </p>
          </div>

          <p v-if="activeTab === 'output' && !output" class="bv-pg-empty">
            {{ t.emptyOutput }}
          </p>
        </div>
      </section>

      <section class="bv-pg-pane bv-pg-pane-console">
        <header>
          {{ t.console }}
          <span class="bv-pg-times"
            >{{ t.diffNative }} {{ nativeTime.toFixed(2) }} ms / {{ t.diffVm }}
            {{ vmTime.toFixed(2) }} ms</span
          >
        </header>
        <!-- 明确标注 diff 两列：左侧原生、右侧 VM（与 DiffEditor 的左右面板对齐） -->
        <div v-if="diffItems.length" class="bv-pg-diff-labels">
          <span class="bv-pg-diff-label bv-pg-diff-label-native">
            {{ t.diffNative }}
          </span>
          <span class="bv-pg-diff-label bv-pg-diff-label-vm">
            {{ t.diffVm }}
          </span>
        </div>
        <div
          v-show="diffItems.length"
          ref="diffEditorEl"
          class="bv-pg-monaco bv-pg-diff-editor"
        ></div>
        <pre
          v-if="!diffItems.length && error"
          class="bv-pg-code bv-pg-output bv-pg-error"
        ><code>{{ error }}</code></pre>
        <p v-if="!diffItems.length && !error" class="bv-pg-empty">
          {{ t.emptyConsole }}
        </p>
      </section>
    </div>

    <ul v-if="diagnostics.length" class="bv-pg-diagnostics">
      <li
        v-for="(item, index) in diagnostics"
        :key="`${item.code ?? index}-${index}`"
        :class="`is-${item.severity}`"
      >
        <code>{{ item.code ?? "BYV" }}</code>
        <span>{{ item.message }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.bv-playground {
  margin: 24px 0;
  padding: 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
  max-width: none;
}

/* ConfigPanel 的样式已移至该子组件自身，此处保留主布局样式。 */

.bv-pg-main {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin-top: 12px;
  position: relative;
}

.bv-pg-pane {
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.bv-pg-pane-input {
  flex: 1 1 38%;
  min-width: 0;
  max-width: 100%;
}

.bv-pg-pane-output {
  flex: 1 1 62%;
  min-width: 0;
  max-width: 100%;
}

.bv-pg-pane-console {
  flex: 1 1 100%;
  min-width: 100%;
  margin-top: 12px;
}

.bv-pg-pane > header,
.bv-pg-pane-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.bv-pg-tabs {
  display: inline-flex;
  gap: 0;
}

.bv-pg-tab {
  padding: 4px 10px;
  border: 1px solid transparent;
  border-bottom: 1px solid var(--vp-c-divider);
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  margin-right: -1px;
}

.bv-pg-tab.active {
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-divider);
  border-bottom-color: var(--vp-c-bg-alt);
}

.bv-pg-fold {
  margin-left: auto;
  padding: 2px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 999px;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: normal;
  cursor: pointer;
}

.bv-pg-fold:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-pg-fold[aria-pressed="true"] {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-pg-sizes {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: var(--vp-c-text-3);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  letter-spacing: normal;
}

.bv-pg-size-arrow {
  color: var(--vp-c-text-3);
}

.bv-pg-delta {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  font-size: 11px;
  font-weight: 600;
}

.bv-pg-delta.is-larger {
  color: var(--vp-c-warning-1);
}

.bv-pg-delta.is-smaller {
  color: var(--vp-c-brand-1);
}

.bv-pg-delta.is-equal {
  color: var(--vp-c-text-3);
}

.bv-pg-code {
  display: block;
  margin: 0;
  padding: 12px;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 1.6;
  resize: vertical;
}

textarea.bv-pg-code {
  min-height: 220px;
  outline: none;
}

.bv-pg-monaco {
  width: 100%;
  min-height: 220px;
  flex: 1 1 auto;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  overflow: hidden;
}

.bv-pg-input-editor {
  min-height: 320px;
}

.bv-pg-diff-editor {
  min-height: 260px;
}

/* diff 两列标注：左原生、右 VM，与 DiffEditor 左右面板等宽对齐 */
.bv-pg-diff-labels {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0;
  border: 1px solid var(--vp-c-divider);
  border-bottom: 0;
  border-radius: 8px 8px 0 0;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.bv-pg-diff-label {
  padding: 6px 12px;
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-2);
}
.bv-pg-diff-label + .bv-pg-diff-label {
  border-left: 1px solid var(--vp-c-divider);
}
.bv-pg-diff-label-native {
  color: var(--vp-c-text-1);
}
.bv-pg-diff-label-vm {
  color: var(--vp-c-brand-1);
}
/* 标注条与编辑器拼接成一体：编辑器上沿去掉圆角 */
.bv-pg-diff-labels + .bv-pg-diff-editor {
  border-radius: 0 0 8px 8px;
}

.bv-pg-output-editor {
  min-height: 240px;
}

.bv-pg-code-wrap {
  flex: 1;
  min-height: 200px;
  max-height: 420px;
  overflow: auto;
}

.bv-pg-output {
  max-height: none;
  overflow: auto;
  resize: none;
  white-space: pre;
}

.bv-pg-console {
  max-height: 260px;
  overflow: auto;
  resize: none;
  white-space: pre;
}

.bv-pg-error {
  color: var(--vp-c-danger-1);
}

.bv-pg-mt {
  margin-top: 8px;
}

.bv-pg-size-panel {
  padding: 12px;
  background: var(--vp-c-bg-soft);
  border-radius: 8px;
}

.bv-pg-size-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  font-size: 13px;
}

.bv-pg-size-label {
  width: 150px;
  color: var(--vp-c-text-2);
}

.bv-pg-size-track {
  flex: 1;
  height: 10px;
  background: var(--vp-c-divider);
  border-radius: 5px;
  overflow: hidden;
}

.bv-pg-size-fill {
  height: 100%;
  background: var(--vp-c-brand-1);
  border-radius: 5px;
}

.bv-pg-size-value {
  width: 110px;
  text-align: right;
  color: var(--vp-c-text-1);
  font-variant-numeric: tabular-nums;
}

.bv-pg-size-note {
  margin: 0;
  color: var(--vp-c-text-3);
  font-size: 12px;
  line-height: 1.6;
}

.bv-pg-empty,
.bv-pg-hint {
  margin: 0;
  padding: 12px;
  color: var(--vp-c-text-3);
  font-size: 13px;
}

.bv-pg-hint {
  padding: 0 0 12px;
}

.bv-pg-diagnostics {
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
  font-size: 13px;
}

.bv-pg-diagnostics li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  color: var(--vp-c-text-2);
}

.bv-pg-diagnostics li code {
  flex: 0 0 auto;
}

.bv-pg-diagnostics li span {
  flex: 1;
  min-width: 0;
}

.bv-pg-diagnostics li.is-warning code,
.bv-pg-diagnostics li.is-warning span {
  color: var(--vp-c-warning-1);
}

.bv-pg-diagnostics li.is-error code,
.bv-pg-diagnostics li.is-error span {
  color: var(--vp-c-danger-1);
}

/* 分割条：输入与输出面板之间的可拖拽条 */
.bv-pg-splitter {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: ew-resize;
  z-index: 10;
  background: transparent;
}

.bv-pg-splitter.dragging {
  background: var(--vp-c-brand-1);
  opacity: 0.6;
}

.bv-pg-splitter:hover {
  background: var(--vp-c-divider);
}

/* 响应式：窄屏时上下堆叠，隐藏分割条 */
@media (max-width: 900px) {
  .bv-pg-main {
    flex-direction: column;
  }
  .bv-pg-pane-input,
  .bv-pg-pane-output,
  .bv-pg-pane-console {
    flex: none;
    width: 100%;
    min-width: unset;
    max-width: none;
  }
  .bv-pg-pane-console {
    margin-top: 12px;
  }
  .bv-pg-splitter {
    display: none;
  }
}
</style>
