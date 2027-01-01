<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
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
import { computeSizeBreakdown, type SizePart } from "./size-breakdown";
import {
  extractProductBytecode,
  readBytecodeMeta,
  type BytecodeMeta,
} from "./bytecode-file";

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
        sizeBefore: "输入大小",
        sizeAfter: "输出大小",
        run: "混淆并运行",
        running: "运行中…",
        copy: "复制产物",
        copied: "已复制",
        download: "下载产物",
        bytecodeDownload: "下载 .byteveil",
        bytecodeEmpty: "编译成功后，这里会显示产物内嵌字节码的十六进制视图。",
        bytecodeRunnerTitle: "从字节码文件运行",
        bytecodeRunnerDesc:
          "载入 .byteveil 文件，在 VM 中调用入口函数并显示返回值与控制台输出。字节码只包含被虚拟化的函数，不含源码顶层语句（例如示例末尾的 console.log）；若希望顶层语句也随字节码一起导出，编译时勾选「虚拟化整个模块」。文件只在浏览器本地处理。",
        bytecodeDrop: "拖入 .byteveil 文件，或点击选择",
        bytecodeDropHint: "文件仅含字节码容器，不含运行时与源码补丁",
        bytecodeReplace: "更换文件",
        bytecodeClear: "清除",
        bytecodeArgs: "入口参数（JSON 数组）",
        bytecodeArgsPlaceholder: "留空 = 无参数，例如 [100]",
        bytecodeArgsInvalid: '入口参数需为 JSON 数组，例如 [100] 或 [1, "a"]',
        bytecodeRun: "运行入口函数",
        bytecodeReturn: "返回值",
        bytecodeLogs: "控制台输出",
        bytecodeNoLogsHint:
          "VM 内 console.* 的输出会收集到这里。若仍为空，可能是入口函数没有调用 console：默认模式只导出虚拟化函数的函数体，源码顶层的 console.log 不在字节码内，勾选「虚拟化整个模块」重新编译导出即可一并运行。",
        bytecodeInvalid: "无法解析字节码文件",
        bytecodeNoFunctions: "字节码文件中没有可执行的函数",
        retry: "重试",
        reset: "重置示例",
        input: "输入（JavaScript）",
        output: "虚拟化产物",
        ir: "IR 中间产物",
        irEmpty: "当前源码没有可编译的函数，暂无 IR 产物。",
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
        diffInit: "运行时初始化",
        diffExec: "执行",
        diffRatio: "慢率（执行）",
        diffTimingNote:
          "慢率只按执行阶段计算；运行时初始化在真实接入时每个受保护模块只做一次，小示例若计入初始化，倍率会明显偏高。",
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
        sizeBefore: "Input size",
        sizeAfter: "Output size",
        run: "Obfuscate & Run",
        running: "Running…",
        copy: "Copy output",
        copied: "Copied",
        download: "Download output",
        bytecodeDownload: "Download .byteveil",
        bytecodeEmpty:
          "Once the source compiles, the embedded bytecode appears here as hex.",
        bytecodeRunnerTitle: "Run from a bytecode file",
        bytecodeRunnerDesc:
          "Load a .byteveil file, call its entry function in the VM, and show the return value and console output. A bytecode file only contains virtualized functions, not top-level statements (such as the console.log at the end of the example); enable “Virtualize entire module” before compiling if you want those included. The file stays in your browser.",
        bytecodeDrop: "Drop a .byteveil file, or click to choose",
        bytecodeDropHint:
          "Contains the bytecode container only — no runtime or source patch",
        bytecodeReplace: "Replace file",
        bytecodeClear: "Clear",
        bytecodeArgs: "Entry arguments (JSON array)",
        bytecodeArgsPlaceholder: "Empty = no args, e.g. [100]",
        bytecodeArgsInvalid:
          'Entry arguments must be a JSON array, e.g. [100] or [1, "a"]',
        bytecodeRun: "Call entry function",
        bytecodeReturn: "Return value",
        bytecodeLogs: "Console output",
        bytecodeNoLogsHint:
          "Output from console.* inside the VM is collected here. If it stays empty, the entry function probably did not call console: by default only virtualized function bodies are exported, so a top-level console.log is not in the bytecode. Enable “Virtualize entire module” and export again to include it.",
        bytecodeInvalid: "Cannot parse bytecode file",
        bytecodeNoFunctions: "The bytecode file has no executable function",
        retry: "Retry",
        reset: "Reset example",
        input: "Input (JavaScript)",
        output: "Virtualized output",
        ir: "IR (intermediate representation)",
        irEmpty: "No compilable function in the source, so no IR is available.",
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
        diffInit: "Runtime init",
        diffExec: "Execution",
        diffRatio: "Slowdown (exec)",
        diffTimingNote:
          "Slowdown compares execution only; runtime init runs once per protected module in real use, so including it would inflate small examples.",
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

interface MonacoModuleLike {
  editor: {
    create(element: HTMLElement, options: unknown): MonacoEditorLike;
    setTheme(theme: string): void;
  };
}

let inputEditor: MonacoEditorLike | null = null;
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
/** 无可编译函数时的友好提示，与普通错误分开，避免把空文件渲染成红色堆栈。 */
const irEmpty = ref("");

/** 当前产物内嵌的字节码：与「字节码」页签展示的是同一份，「下载 .byteveil」直接用它。 */
const bytecodeBytes = ref<Uint8Array | null>(null);
const bytecodeMeta = ref<BytecodeMeta | null>(null);

/** 从字节码文件运行（独立于上方源码）的状态。 */
const uploadedRun = ref<{
  meta: BytecodeMeta;
  fileName: string;
  returnValue: string;
  logs: string[];
} | null>(null);
const uploadedName = ref<string | null>(null);
/** 已载入字节码的原始字节，修改入口参数后可再次运行，无需重新选择文件。 */
const uploadedBytes = shallowRef<Uint8Array | null>(null);
/** 入口参数文本（JSON 数组），留空表示无参数调用。 */
const uploadedArgs = ref("");
const uploadError = ref<string | null>(null);
const uploading = ref(false);
const dropActive = ref(false);
const bytecodeFileInput = ref<HTMLInputElement | null>(null);

const logs = ref<string[]>([]);
const error = ref("");
const diagnostics = ref<DiagnosticLike[]>([]);
const seed = ref(2026);
const fallbackNative = ref(true);
const hostBindings = ref<"bridge" | "off" | "error">("bridge");
const functionName = ref("");
const moduleBody = ref(false);
const sourceType = ref<"module" | "script">("module");
type OutputFormat = "module" | "iife" | "commonjs";
const outputFormat = ref<OutputFormat>("module");
const compression = ref(false);
const constantPoolShuffle = ref(true);
const inlineRuntime = ref(false);
const compiledSourceSize = ref(0);
const copied = ref(false);
const busy = ref(false);
const ready = ref(false);
const loadError = ref("");
type TabId = "output" | "ir" | "stack" | "bytecode" | "size";

const activeTab = ref<TabId>("output");
const monacoTheme = computed(() => (isDark.value ? "vs-dark" : "vs"));

interface StackFrame {
  id: number;
  name: string;
  args: unknown[];
  event: "enter" | "exit";
  returnValue?: unknown;
  time: number;
}

const stackFrames = ref<StackFrame[]>([]);
const nativeTime = ref(0);
const vmTime = ref(0);
const vmInitTime = ref(0);
const vmExecTime = ref(0);
const hasMeasured = ref(false);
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

/** 一次执行中拆分出的两个 VM 阶段耗时（单次均值，单位 ms）。 */
interface PhaseTimes {
  initMs: number;
  execMs: number;
}

interface MeasureResult extends PhaseTimes {
  time: number;
  logs: string[];
}

/** 右侧对比面板一次完整测量得到的计时数据；测量期间保留旧值，完成后一次性提交。 */
interface CompareTiming {
  nativeTime: number;
  vmTime: number;
  vmInitTime: number;
  vmExecTime: number;
  measureNativeRuns: number;
  measureVmRuns: number;
  hasMeasured: boolean;
}

/** 采样期间把日志写入局部数组，避免海量重复执行触发响应式更新。 */
let captureLogs: string[] | null = null;

function appendLog(prefix: string, args: unknown[]): void {
  const sink = captureLogs ?? logs.value;
  sink.push(prefix + args.map(formatValue).join(" "));
}

/** 仅在需要等待异步结果时才产生 Promise，避免同步代码被微任务开销污染计时。 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

interface PlaygroundRuntimeGlobals {
  __byteveilPlaygroundRuntime?: CreateRuntimeFn;
  __byteveilPlaygroundConsole?: Record<string, (...args: unknown[]) => void>;
}

/** 在隔离的作用域里执行产物，并注入完整运行时与 console 收集器。 */
function execute(
  code: string,
  format: OutputFormat,
  quiet: boolean,
  phases?: PhaseTimes,
): void | Promise<void> {
  if (!createRuntimeFn) throw new Error(t.value.loadFailed);
  const sandboxConsole = {
    log: (...args: unknown[]) => appendLog("", args),
    info: (...args: unknown[]) => appendLog("", args),
    debug: (...args: unknown[]) => appendLog("", args),
    warn: (...args: unknown[]) => appendLog("[warn] ", args),
    error: (...args: unknown[]) => appendLog("[error] ", args),
  };

  // 采样阶段关闭调用栈追踪：它只是 Playground 的演示插桩，
  // 每次 VM 调用额外推送两条响应式记录，会污染慢率测量。
  const traceStack = !quiet;

  /**
   * 包装 createRuntime：把运行时初始化（解码/反序列化/建 Runtime）与
   * 字节码解释执行（rt.call）分开计时，同时按需记录调用栈帧。
   * 必须把 options 原样传下去：产物靠它拿到宿主绑定桥接用的 globals 对象。
   */
  const runtimeFactory: CreateRuntimeFn = (bytes, options) => {
    const initStart = phases ? performance.now() : 0;
    const rt = createRuntimeFn!(bytes, options);
    if (phases) phases.initMs += performance.now() - initStart;
    const originalCall = rt.call.bind(rt);
    rt.call = (id: number, args: unknown[], thisArg?: unknown) => {
      if (traceStack) {
        stackFrames.value.push({
          id,
          name: `f${id}`,
          args: args.slice(),
          event: "enter",
          time: Date.now(),
        });
      }
      const execStart = phases ? performance.now() : 0;
      const ret = originalCall(id, args, thisArg);
      if (phases) {
        // 异步函数要等 Promise 落定才算执行结束，否则 async 示例的耗时全被漏掉。
        if (isThenable(ret)) {
          return Promise.resolve(ret).then(
            (value) => {
              phases.execMs += performance.now() - execStart;
              return value;
            },
            (err: unknown) => {
              phases.execMs += performance.now() - execStart;
              throw err;
            },
          );
        }
        phases.execMs += performance.now() - execStart;
      }
      if (traceStack) {
        stackFrames.value.push({
          id,
          name: `f${id}`,
          args: [],
          event: "exit",
          returnValue: ret,
          time: Date.now(),
        });
      }
      return ret;
    };
    return rt;
  };

  if (format === "iife") {
    // VM 内部使用 LOAD_GLOBAL "console"，需要把沙箱 console 挂到全局，
    // 否则虚拟化函数内部的 console 会绕过沙箱收集器。
    const previousGlobalConsole = globalThis.console;
    (globalThis as any).console = sandboxConsole;
    const restore = () => {
      globalThis.console = previousGlobalConsole;
    };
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
        "return (" + asyncCode + ");",
      );
      const pending = run(runtimeFactory, sandboxConsole);
      if (isThenable(pending)) {
        return Promise.resolve(pending).then(restore, (err: unknown) => {
          restore();
          throw err;
        });
      }
      restore();
    } catch (err) {
      restore();
      throw err;
    }
    return;
  }

  if (format === "commonjs") {
    const previousGlobalConsole = globalThis.console;
    (globalThis as any).console = sandboxConsole;
    const restore = () => {
      globalThis.console = previousGlobalConsole;
    };
    const moduleObject = { exports: {} as Record<string, unknown> };
    const requireFn = (id: string): unknown => {
      if (id === "byteveil/runtime") {
        return { createRuntime: runtimeFactory };
      }
      throw new Error(`Cannot find module '${id}'`);
    };
    try {
      let run: (...args: unknown[]) => unknown;
      try {
        run = new Function(
          "require",
          "module",
          "exports",
          "console",
          "createRuntime",
          code,
        ) as typeof run;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        // 顶层 await 在 CommonJS 里不是合法语法，改用 async 包装执行。
        run = new Function(
          "require",
          "module",
          "exports",
          "console",
          "createRuntime",
          "return (async function () {\n" + code + "\n})();",
        ) as typeof run;
      }
      const pending = run(
        requireFn,
        moduleObject,
        moduleObject.exports,
        sandboxConsole,
        runtimeFactory,
      );
      if (isThenable(pending)) {
        return Promise.resolve(pending).then(restore, (err: unknown) => {
          restore();
          throw err;
        });
      }
      restore();
    } catch (err) {
      restore();
      throw err;
    }
    return;
  }

  // module 产物可能含 import/export，不能交给 new Function；
  // 用 Blob 模块执行，并通过全局变量注入运行时与 console。
  const scope = globalThis as typeof globalThis & PlaygroundRuntimeGlobals;
  const previousRuntime = scope.__byteveilPlaygroundRuntime;
  const previousConsole = scope.__byteveilPlaygroundConsole;
  const previousGlobalConsole = globalThis.console;
  scope.__byteveilPlaygroundRuntime = runtimeFactory;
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
  const restore = () => {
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
  };
  return import(/* @vite-ignore */ url).then(restore, (err: unknown) => {
    restore();
    throw err;
  });
}

/** 编译源码为 IR，并反汇编为可读文本。失败时记录错误但不中断主流程。 */
async function compileIr(): Promise<void> {
  irText.value = "";
  irError.value = "";
  irEmpty.value = "";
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
    const message = err instanceof Error ? err.message : String(err);
    // 空文件 / 无函数属于预期情况：IR 本来就不存在，给提示而不是抛栈给用户看。
    if (/没有可编译的函数|未找到函数/.test(message)) {
      irEmpty.value = t.value.irEmpty;
    } else {
      irError.value =
        err instanceof Error ? (err.stack ?? err.message) : String(err);
    }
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
    if (params.has("format")) {
      const value = params.get("format");
      outputFormat.value =
        value === "iife" || value === "commonjs" ? value : "module";
    }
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
  diagnostics.value = [];
  copied.value = false;
  irText.value = "";
  irError.value = "";
  irEmpty.value = "";
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  bytecodeBytes.value = null;
  bytecodeMeta.value = null;
  sizeBreakdown.value = [];

  try {
    // P0：编译源码为虚拟化产物
    const result = await compileProduct();
    compiledSourceSize.value = sourceSize.value;
    output.value = result.code;
    diagnostics.value = result.diagnostics;

    // 与执行无关的展示内容：即使后面运行失败，也要保留已编译的产物与这些视图。
    // compileIr / generateBytecodeDisplay 内部各自有 try/catch，不会向外抛错。
    await compileIr();
    await generateBytecodeDisplay();
    sizeBreakdown.value = computeSizeBreakdown(result.code);

    // 执行阶段单独容错：运行失败（例如 ESM 示例里相对 import 无法在 Blob 模块中解析）
    // 只记录错误，不清空或覆盖已经成功生成的产物。
    try {
      const { vmResult, nativeResult, timing } = await measureExecutions(
        result.code,
      );
      // 整次测量结束后一次性替换右侧两块，运行中不出现「—」或指标卡闪烁。
      applyCompareResult(nativeResult, vmResult, timing);
    } catch (err) {
      error.value =
        err instanceof Error ? (err.stack ?? err.message) : String(err);
      // 清掉可能残留的上次运行结果，让错误提示出现在运行输出栏。
      clearCompareResult();
    }

    // 配置变更后同步到 URL
    saveStateToHash();
  } catch (err) {
    // 只有编译阶段失败才把产物替换成错误，让用户看到失败原因。
    const errMsg =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    error.value = errMsg;
    clearCompareResult();
    output.value = `// 编译失败:\n// ${errMsg}`;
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
    // 常量池扰动默认开启，与 core 默认配置一致；关闭时显式传 false。
    obfuscation: { constantPoolShuffle: constantPoolShuffle.value },
    runtime: inlineRuntime.value
      ? { mode: "inline", source: inlineRuntimeSource }
      : { mode: "none" },
  });
}

/**
 * 计时采样参数。
 * 浏览器可能把 performance.now() 降精度到 100µs 甚至 1ms，原生单次执行常读到 0；
 * 因此两侧各自独立批量执行，让每侧累计耗时都远超时钟精度，再除以各自次数求单次均值。
 */
const MEASURE_TARGET_MS = 20;
const MEASURE_NATIVE_BUDGET_MS = 120;
const MEASURE_VM_BUDGET_MS = 500;
const MEASURE_MAX_NATIVE_RUNS = 20_000;
const MEASURE_MAX_VM_RUNS = 2_000;

const measureNativeRuns = ref(1);
const measureVmRuns = ref(1);

/** 在指定日志接收器下执行回调，兼容同步与异步返回。 */
function withCapture<T>(sink: string[] | null, fn: () => T): T {
  const previous = captureLogs;
  captureLogs = sink;
  const restore = () => {
    captureLogs = previous;
  };
  try {
    const result = fn();
    if (isThenable(result)) {
      return result.then(
        (value) => {
          restore();
          return value;
        },
        (err: unknown) => {
          restore();
          throw err;
        },
      ) as T;
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

/** 执行虚拟化产物；quiet 模式跳过响应式写入与调用栈插桩，专用于批量计时。 */
function runVMExecution(
  code: string,
  format: OutputFormat,
  quiet: boolean,
): MeasureResult | Promise<MeasureResult> {
  const captured: string[] = [];
  const phases: PhaseTimes = { initMs: 0, execMs: 0 };
  // 每次执行都写局部缓冲；显示数据统一在测量完成后由 applyCompareResult 提交。
  const vmStart = performance.now();
  const makeResult = (time: number): MeasureResult => ({
    time,
    initMs: phases.initMs,
    execMs: phases.execMs,
    logs: [...captured],
  });
  return withCapture(captured, () => {
    const pending = execute(code, format, quiet, phases);
    if (isThenable(pending)) {
      return pending.then(() => makeResult(performance.now() - vmStart));
    }
    return makeResult(performance.now() - vmStart);
  });
}

/** 执行原生代码对比；仅含顶层 await 或模块语法时才走异步路径。 */
function runNativeExecution(
  quiet: boolean,
): MeasureResult | Promise<MeasureResult> {
  const captured: string[] = [];
  const sink = captured;
  const nativeStart = performance.now();
  const makeResult = (time: number): MeasureResult => ({
    time,
    initMs: 0,
    execMs: 0,
    logs: [...sink],
  });
  try {
    // 只剥离独占一行的指令注释（与编译器 obfuscate.ts 的正则一致）。
    // 旧正则 `/\/\/\s*@virtualize\s*/g` 会把 `// @virtualize-file` 截成 `-file`，
    // 后者被解析为一元表达式，原生运行便抛出 `ReferenceError: file is not defined`。
    const nativeSource = source.value.replace(
      /\/\/[ \t]*@virtualize(?:-file)?[ \t]*(?:\r?\n|$)/g,
      "",
    );
    const nativeConsole = {
      log: (...args: unknown[]) => sink.push(args.map(formatValue).join(" ")),
      info: (...args: unknown[]) => sink.push(args.map(formatValue).join(" ")),
      debug: (...args: unknown[]) => sink.push(args.map(formatValue).join(" ")),
      warn: (...args: unknown[]) =>
        sink.push("[warn] " + args.map(formatValue).join(" ")),
      error: (...args: unknown[]) =>
        sink.push("[error] " + args.map(formatValue).join(" ")),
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
      return import(/* @vite-ignore */ url).then(
        () => {
          URL.revokeObjectURL(url);
          globalThis.console = previousGlobalConsole;
          if (previousConsole === undefined) {
            delete scope.__byteveilPlaygroundConsole;
          } else {
            scope.__byteveilPlaygroundConsole = previousConsole;
          }
          return makeResult(performance.now() - nativeStart);
        },
        (err: unknown) => {
          URL.revokeObjectURL(url);
          globalThis.console = previousGlobalConsole;
          if (previousConsole === undefined) {
            delete scope.__byteveilPlaygroundConsole;
          } else {
            scope.__byteveilPlaygroundConsole = previousConsole;
          }
          sink.push(
            `Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
          );
          return makeResult(0);
        },
      );
    }
    // 同步编译优先：避免 async 包装给极短原生代码引入额外的 Promise 微任务开销。
    // 源码含顶层 await 时同步构造会抛 SyntaxError，再回退到 async 包装。
    let runNative: (console: typeof nativeConsole) => unknown;
    try {
      runNative = new Function("console", nativeSource) as typeof runNative;
    } catch {
      runNative = new Function(
        "console",
        "return (async () => { " + nativeSource + " })();",
      ) as typeof runNative;
    }
    const pending = runNative(nativeConsole);
    const finish = () => makeResult(performance.now() - nativeStart);
    if (isThenable(pending)) return Promise.resolve(pending).then(finish);
    return finish();
  } catch (err) {
    sink.push(
      `Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
    return makeResult(0);
  }
}

/**
 * 单侧自适应批量计时：整批只取一次起止时间，避免逐次取整放大误差。
 * 先用递增的小批量探测单次耗时，再按目标时长与上限确定最终批次数。
 */
async function measureSide(
  runOnce: (quiet: boolean) => MeasureResult | Promise<MeasureResult>,
  targetMs: number,
  budgetMs: number,
  maxRuns: number,
): Promise<{
  runs: number;
  totalMs: number;
  initMs: number;
  execMs: number;
  result: MeasureResult;
}> {
  let unitMs = 0;
  let probe = 1;
  while (probe <= maxRuns) {
    const start = performance.now();
    for (let i = 0; i < probe; i++) {
      const r = runOnce(true);
      if (isThenable(r)) await r;
    }
    const elapsed = performance.now() - start;
    if (elapsed > 0) {
      unitMs = elapsed / probe;
      break;
    }
    probe = Math.min(maxRuns, probe * 8);
  }
  if (unitMs <= 0) {
    const r = runOnce(true);
    const last = isThenable(r) ? await r : r;
    return {
      runs: 0,
      totalMs: 0,
      initMs: last.initMs,
      execMs: last.execMs,
      result: last,
    };
  }
  const byTarget = Math.ceil(targetMs / unitMs);
  const byBudget = Math.floor(budgetMs / unitMs);
  const runs = Math.min(maxRuns, Math.max(1, Math.min(byTarget, byBudget)));
  const start = performance.now();
  let last: MeasureResult = { time: 0, initMs: 0, execMs: 0, logs: [] };
  let initTotal = 0;
  let execTotal = 0;
  for (let i = 0; i < runs; i++) {
    const r = runOnce(true);
    last = isThenable(r) ? await r : r;
    initTotal += last.initMs;
    execTotal += last.execMs;
  }
  return {
    runs,
    totalMs: performance.now() - start,
    initMs: initTotal / runs,
    execMs: execTotal / runs,
    result: last,
  };
}

/**
 * 分别测量 VM 与原生代码：各自选择足够大的批次数，使两侧耗时都可精确测量。
 * VM 侧额外拆出运行时初始化与字节码执行两项，慢率只按执行阶段计算，
 * 避免一次性初始化成本把小示例的倍率放大到几百倍。
 */
async function measureExecutions(code: string) {
  const format = moduleBody.value ? "module" : outputFormat.value;
  // 首轮非采样执行：用于错误检测与保留最终的日志/调用栈展示。
  const vmFirst = await runVMExecution(code, format, false);
  const nativeFirst = await runNativeExecution(false);
  const nativeFailed = nativeFirst.logs.some((line) =>
    line.startsWith("Error:"),
  );

  if (nativeFailed) {
    return {
      vmResult: vmFirst,
      nativeResult: nativeFirst,
      timing: {
        nativeTime: 0,
        vmTime: vmFirst.time,
        vmInitTime: vmFirst.initMs,
        vmExecTime: vmFirst.execMs,
        measureNativeRuns: 1,
        measureVmRuns: 1,
        hasMeasured: true,
      },
    };
  }

  const vmSide = await measureSide(
    (quiet) => runVMExecution(code, format, quiet),
    MEASURE_TARGET_MS,
    MEASURE_VM_BUDGET_MS,
    MEASURE_MAX_VM_RUNS,
  );
  const nativeSide = await measureSide(
    (quiet) => runNativeExecution(quiet),
    MEASURE_TARGET_MS,
    MEASURE_NATIVE_BUDGET_MS,
    MEASURE_MAX_NATIVE_RUNS,
  );

  return {
    vmResult: vmFirst,
    nativeResult: nativeFirst,
    timing: {
      nativeTime:
        nativeSide.runs > 0 ? nativeSide.totalMs / nativeSide.runs : 0,
      vmTime: vmSide.runs > 0 ? vmSide.totalMs / vmSide.runs : 0,
      vmInitTime: vmSide.initMs,
      vmExecTime: vmSide.execMs,
      measureNativeRuns: nativeSide.runs,
      measureVmRuns: vmSide.runs,
      hasMeasured: nativeSide.runs > 0 && vmSide.runs > 0,
    },
  };
}

/** 一次性提交整次测量结果，避免采样期间反复清空或改写右侧面板。 */
function applyCompareResult(
  nativeResult: MeasureResult,
  vmResult: MeasureResult,
  timing: CompareTiming,
): void {
  nativeOutput.value = nativeResult.logs.join("\n");
  vmOutput.value = vmResult.logs.join("\n");
  nativeTime.value = timing.nativeTime;
  vmTime.value = timing.vmTime;
  vmInitTime.value = timing.vmInitTime;
  vmExecTime.value = timing.vmExecTime;
  measureNativeRuns.value = timing.measureNativeRuns;
  measureVmRuns.value = timing.measureVmRuns;
  hasMeasured.value = timing.hasMeasured;
  // 下方运行输出栏同步替换，同样不出现先清空再填充的中间态。
  logs.value = vmResult.logs;
  error.value = "";
}

/** 出错时清空对比面板，让错误信息出现在输出栏。 */
function clearCompareResult(): void {
  nativeOutput.value = "";
  vmOutput.value = "";
  logs.value = [];
  hasMeasured.value = false;
}

/** 生成字节码十六进制和反汇编显示。
 *
 * 从产物代码中嵌入的 base64 字节码提取，避免重新编译源码；
 * 提取出的字节同时供「下载 .byteveil」使用，保证下载、展示、运行是同一份数据。
 */
async function generateBytecodeDisplay() {
  bytecodeBytes.value = null;
  bytecodeMeta.value = null;
  try {
    const bytes = extractProductBytecode(output.value);
    if (!bytes) {
      bytecodeHex.value = "";
      bytecodeDisasm.value = "";
      return;
    }
    bytecodeBytes.value = bytes;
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

    // 尝试从字节码反汇编并读取元信息（部分产物可能无法解析）
    try {
      const module = decode(bytes);
      bytecodeDisasm.value = disassemble(module);
      bytecodeMeta.value = readBytecodeMeta(bytes);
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

/** 「字节码」页签的元信息行：大小 · 格式版本 · 函数数 · 入口函数。 */
const bytecodeMetaText = computed(() => {
  const meta = bytecodeMeta.value;
  if (!meta) return "";
  return formatMetaText(meta, isZh.value);
});

/** 把字节码元信息格式化成一行可读文本（界面各处共用同一口径）。 */
function formatMetaText(meta: BytecodeMeta, zh: boolean): string {
  const parts = [
    formatBytes(meta.size),
    zh ? `格式 v${meta.version}` : `format v${meta.version}`,
    zh
      ? `${meta.functionCount} 个函数`
      : `${meta.functionCount} function${meta.functionCount === 1 ? "" : "s"}`,
    zh
      ? `入口 ${meta.entry ?? "（匿名）"}`
      : `entry ${meta.entry ?? "(anonymous)"}`,
  ];
  return parts.join(" · ");
}

/** 已载入文件的元信息行（文件大小取实际字节数）。 */
const uploadedMetaText = computed(() => {
  const run = uploadedRun.value;
  return run ? formatMetaText(run.meta, isZh.value) : "";
});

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

/** 体积分解的计量口径：内嵌运行时时算上运行时体积；未内嵌时不包含。 */
const sizeNote = computed(() => {
  const template = inlineRuntime.value
    ? t.value.sizeNoteInline
    : t.value.sizeNoteExternal;
  return template
    .replace("{size}", formatBytes(runtimeStats.bytes))
    .replace("{gzip}", formatBytes(runtimeStats.gzipBytes));
});

/** 输出大小相对于输入大小的倍数。 */
const sizeRatio = computed(() => {
  if (!outputSize.value || !displayedSourceSize.value) return 0;
  return outputSize.value / displayedSourceSize.value;
});

/** 仅按执行阶段计算的慢率；原生耗时或 VM 执行耗时不可测时返回 null。 */
const execTimeRatio = computed(() =>
  vmExecTime.value > 0 && nativeTime.value > 0
    ? vmExecTime.value / nativeTime.value
    : null,
);

/**
 * 格式化单次耗时：按 ns / µs / ms 自适应，避免极短代码显示成 0.00 ms 或 0.0 µs。
 * 批量计时后单次均值可以低于时钟分辨率，用更小单位保住有效数字。
 */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "< 1 ns";
  if (ms < 0.0001) return `${(ms * 1e6).toFixed(0)} ns`;
  if (ms < 1) return `${(ms * 1000).toFixed(ms < 0.01 ? 2 : 1)} µs`;
  if (ms < 100) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(1)} ms`;
}

/** 格式化慢率：无有效比值时显示破折号，不展示误导性的 0×。 */
function formatRatio(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  if (ratio < 1) return `${ratio.toFixed(2)}×`;
  if (ratio < 10) return `${ratio.toFixed(1)}×`;
  return `${Math.round(ratio)}×`;
}

const measureHint = computed(() =>
  isZh.value
    ? `原生 ${measureNativeRuns.value.toLocaleString()} 次 / VM ${measureVmRuns.value.toLocaleString()} 次自适应批量平均，消除时钟分辨率误差`
    : `Adaptive batch average: native ${measureNativeRuns.value.toLocaleString()} runs / VM ${measureVmRuns.value.toLocaleString()} runs, beating timer resolution`,
);

/** VM 面板的总耗时提示：把两项之和与总耗时一起说明。 */
const vmMeasureHint = computed(() =>
  isZh.value
    ? `单次总耗时 ${formatDuration(vmTime.value)}（初始化 + 执行）；${measureHint.value}`
    : `Total per run ${formatDuration(vmTime.value)} (init + execution); ${measureHint.value}`,
);

/** 原生面板的耗时提示。 */
const nativeMeasureHint = computed(() =>
  isZh.value
    ? `单次总耗时 ${formatDuration(nativeTime.value)}；${measureHint.value}`
    : `Total per run ${formatDuration(nativeTime.value)}; ${measureHint.value}`,
);

async function copyOutput(): Promise<void> {
  let text: string;
  if (activeTab.value === "ir")
    text = irText.value || irError.value || irEmpty.value || "";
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

/** 下载当前产物内嵌的字节码（.byteveil）。
 *
 * 直接取「字节码」页签展示的那份字节，不重新编译：用户看到的、下载的、
 * 产物实际运行的必须是同一份数据。
 */
function downloadBytecode(): void {
  const bytes = bytecodeBytes.value;
  if (!bytes) return;
  try {
    const blob = new Blob(
      [
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
      ],
      { type: "application/octet-stream" },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const entry = bytecodeMeta.value?.entry?.replace(/[^\w.-]+/g, "-");
    a.download = `byteveil-${entry || "bytecode"}.byteveil`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch {
    /* 下载失败时忽略。 */
  }
}

/** 打开文件选择器；先清空 value，保证连续选择同一个文件也能触发 change。 */
function openBytecodePicker(): void {
  const input = bytecodeFileInput.value;
  if (!input) return;
  input.value = "";
  input.click();
}

function onBytecodeFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  input.value = "";
  if (file) void runUploadedBytecode(file);
}

function onBytecodeDrop(event: DragEvent): void {
  dropActive.value = false;
  const file = event.dataTransfer?.files?.[0] ?? null;
  if (file) void runUploadedBytecode(file);
}

function clearUploadedBytecode(): void {
  uploadedRun.value = null;
  uploadedName.value = null;
  uploadedBytes.value = null;
  uploadedArgs.value = "";
  uploadError.value = null;
  uploading.value = false;
}

/** 入口参数解析失败；只向用户展示文案，不输出内部堆栈。 */
class EntryArgumentError extends Error {}

/** 参数输入错误只展示文案，其余异常保留堆栈便于排查。 */
function formatUploadError(err: unknown): string {
  if (err instanceof EntryArgumentError) return err.message;
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** 解析入口参数文本为调用实参；留空视为无参数，非法 JSON 或非数组给出明确错误。 */
function parseUploadedArgs(): unknown[] {
  const raw = uploadedArgs.value.trim();
  if (raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new EntryArgumentError(t.value.bytecodeArgsInvalid);
  }
  if (!Array.isArray(parsed)) {
    throw new EntryArgumentError(t.value.bytecodeArgsInvalid);
  }
  return parsed;
}

/** 在 VM 中调用入口函数并收集 console 输出。 */
async function executeUploadedBytes(
  bytes: Uint8Array,
  meta: BytecodeMeta,
  fileName: string,
) {
  const args = parseUploadedArgs();
  const captured: string[] = [];
  const sandboxConsole = {
    log: (...values: unknown[]) => appendLog("", values),
    info: (...values: unknown[]) => appendLog("", values),
    debug: (...values: unknown[]) => appendLog("", values),
    warn: (...values: unknown[]) => appendLog("[warn] ", values),
    error: (...values: unknown[]) => appendLog("[error] ", values),
  };
  // VM 的 console 通过 LOAD_GLOBAL 读取 globals.console；不传 globals 时默认是
  // globalThis，输出会落到浏览器 DevTools，页面上的控制台区域永远为空。
  // 用原型继承 globalThis 的对象只覆盖 console，既保留 Math / JSON 等内建全局，
  // 也不污染宿主的真实 console。
  const globals = Object.create(globalThis) as Record<PropertyKey, unknown>;
  globals.console = sandboxConsole;
  const runtime = createRuntimeFn!(bytes, { globals });
  const value = await withCapture(captured, () => runtime.call(0, args));
  return {
    meta,
    fileName,
    returnValue: formatValue(value),
    logs: captured,
  };
}

/** 载入 .byteveil 文件并用 VM 运行入口函数（独立于上方源码与原生对比）。 */
async function runUploadedBytecode(file: File): Promise<void> {
  if (!createRuntimeFn) return;
  uploadedRun.value = null;
  uploadError.value = null;
  uploadedName.value = file.name;
  uploadedBytes.value = null;
  uploading.value = true;

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let meta: BytecodeMeta;
    try {
      meta = readBytecodeMeta(bytes);
    } catch (err) {
      uploadError.value = `${t.value.bytecodeInvalid}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      return;
    }
    if (meta.functionCount === 0) {
      uploadError.value = t.value.bytecodeNoFunctions;
      return;
    }
    uploadedBytes.value = bytes;
    uploadedRun.value = await executeUploadedBytes(bytes, meta, file.name);
  } catch (err) {
    uploadError.value = formatUploadError(err);
  } finally {
    uploading.value = false;
  }
}

/** 用当前参数重新调用已载入字节码的入口函数。 */
async function rerunUploadedBytecode(): Promise<void> {
  const bytes = uploadedBytes.value;
  if (!createRuntimeFn || !bytes || !uploadedName.value) return;
  let meta: BytecodeMeta;
  try {
    meta = readBytecodeMeta(bytes);
  } catch (err) {
    uploadError.value = err instanceof Error ? err.message : String(err);
    return;
  }
  uploadedRun.value = null;
  uploadError.value = null;
  uploading.value = true;
  try {
    uploadedRun.value = await executeUploadedBytes(
      bytes,
      meta,
      uploadedName.value,
    );
  } catch (err) {
    uploadError.value = formatUploadError(err);
  } finally {
    uploading.value = false;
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
  irEmpty.value = "";
  compiledSourceSize.value = 0;
  logs.value = [];
  diagnostics.value = [];
  error.value = "";
  copied.value = false;
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  bytecodeBytes.value = null;
  bytecodeMeta.value = null;
  sizeBreakdown.value = [];
  nativeTime.value = 0;
  vmTime.value = 0;
  vmInitTime.value = 0;
  vmExecTime.value = 0;
  hasMeasured.value = false;
  nativeOutput.value = "";
  vmOutput.value = "";
  inlineRuntime.value = false;
  // 上传运行独立于上方源码，切换示例或重置时保留其结果，由用户点「清除」。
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
  irEmpty.value = "";
  compiledSourceSize.value = 0;
  logs.value = [];
  diagnostics.value = [];
  error.value = "";
  copied.value = false;
  stackFrames.value = [];
  bytecodeHex.value = "";
  bytecodeDisasm.value = "";
  bytecodeBytes.value = null;
  bytecodeMeta.value = null;
  sizeBreakdown.value = [];
  nativeTime.value = 0;
  vmTime.value = 0;
  vmInitTime.value = 0;
  vmExecTime.value = 0;
  hasMeasured.value = false;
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
  if (outputEditor) outputEditor.dispose();
  if (handleKeyDown) window.removeEventListener("keydown", handleKeyDown);
});

async function ensureOutputEditor() {
  if (activeTab.value !== "output" || !output.value) return;
  await nextTick();
  if (!outputEditorEl.value) return;
  if (outputEditor) {
    outputEditor.setValue(output.value);
    return;
  }
  const m = await loadMonaco();
  if (!outputEditorEl.value) return;
  outputEditor = m.editor.create(outputEditorEl.value, {
    value: output.value,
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
    <p v-if="!ready" class="bv-pg-hint">
      {{ loadError ? `${t.loadFailed} ${loadError}` : t.loading }}
    </p>

    <div class="bv-pg-main">
      <!-- 左栏：配置 -->
      <aside class="bv-pg-config">
        <ConfigPanel
          vertical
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
      </aside>

      <!-- 中栏：上面源码，下面编译后的代码 -->
      <div class="bv-pg-code-column">
        <section class="bv-pg-pane bv-pg-pane-input">
          <header>
            {{ t.input }}
            <span class="bv-pg-sizes" :title="t.sizeBefore">{{
              formatBytes(displayedSourceSize)
            }}</span>
          </header>
          <div
            ref="inputEditorEl"
            class="bv-pg-monaco bv-pg-input-editor"
            :aria-label="t.input"
          ></div>
        </section>

        <section class="bv-pg-pane bv-pg-pane-output">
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
            <span class="bv-pg-sizes">
              {{
                output
                  ? formatBytes(outputSize) + " (" + sizeRatio.toFixed(2) + "×)"
                  : "—"
              }}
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
            ><code v-if="irText">{{ irText }}</code><code v-else-if="irError" class="bv-pg-error">{{ irError }}</code><code v-else-if="irEmpty" class="bv-pg-hint-text">{{ irEmpty }}</code></pre>

            <pre
              v-if="activeTab === 'stack'"
              class="bv-pg-code bv-pg-output"
            ><code>{{ stackFrames.length ? renderStack(stackFrames) : t.stackEmpty }}</code></pre>

            <!-- P2 字节码物理视图：元信息 + 导出 -->
            <div v-if="activeTab === 'bytecode'" class="bv-pg-bytecode">
              <div class="bv-pg-bytecode-bar">
                <span v-if="bytecodeMetaText" class="bv-pg-bytecode-meta">
                  {{ bytecodeMetaText }}
                </span>
                <span v-else class="bv-pg-bytecode-meta is-empty">
                  {{ t.bytecodeEmpty }}
                </span>
                <button
                  class="bv-pg-mini-btn"
                  type="button"
                  :disabled="!bytecodeBytes"
                  @click="downloadBytecode"
                >
                  {{ t.bytecodeDownload }}
                </button>
              </div>
              <pre
                v-if="bytecodeHex"
                class="bv-pg-code bv-pg-output"
              ><code>{{ bytecodeHex }}</code></pre>
            </div>

            <!-- P3 体积分解 -->
            <div v-if="activeTab === 'size'" class="bv-pg-size-panel">
              <div
                v-for="part in sizeBreakdown"
                :key="part.kind"
                class="bv-pg-size-bar"
              >
                <span class="bv-pg-size-label">{{
                  t.sizeParts[part.kind]
                }}</span>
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
      </div>
      <!-- /bv-pg-code-column -->

      <!-- 右栏：原生 vs VM 运行结果对比 -->
      <div class="bv-pg-result-column">
        <section class="bv-pg-pane bv-pg-pane-native">
          <header>
            {{ t.diffNative }}
            <span class="bv-pg-times" :title="nativeMeasureHint">{{
              hasMeasured ? formatDuration(nativeTime) : "—"
            }}</span>
          </header>
          <pre
            class="bv-pg-code bv-pg-console"
          ><code v-if="nativeOutput">{{ nativeOutput }}</code><code v-else-if="error" class="bv-pg-error">{{ error }}</code></pre>
          <p v-if="!nativeOutput && !error" class="bv-pg-empty">
            {{ t.emptyConsole }}
          </p>
        </section>

        <section class="bv-pg-pane bv-pg-pane-vm">
          <header>
            {{ t.diffVm }}
            <span class="bv-pg-times" :title="vmMeasureHint">{{
              hasMeasured ? formatDuration(vmTime) : "—"
            }}</span>
          </header>
          <div v-if="hasMeasured" class="bv-pg-metrics">
            <div class="bv-pg-metric">
              <span>{{ t.diffInit }}</span>
              <strong>{{ formatDuration(vmInitTime) }}</strong>
            </div>
            <div class="bv-pg-metric">
              <span>{{ t.diffExec }}</span>
              <strong>{{ formatDuration(vmExecTime) }}</strong>
            </div>
            <div class="bv-pg-metric is-ratio">
              <span>{{ t.diffRatio }}</span>
              <strong>{{ formatRatio(execTimeRatio) }}</strong>
            </div>
          </div>
          <p v-if="hasMeasured" class="bv-pg-metrics-note">
            {{ t.diffTimingNote }}
          </p>
          <pre
            class="bv-pg-code bv-pg-console"
          ><code v-if="vmOutput">{{ vmOutput }}</code><code v-else-if="error" class="bv-pg-error">{{ error }}</code></pre>
          <p v-if="!vmOutput && !error" class="bv-pg-empty">
            {{ t.emptyConsole }}
          </p>
        </section>
      </div>
      <!-- /bv-pg-result-column -->
    </div>

    <!-- 字节码文件：独立于上方源码工作流，只负责「从文件运行」；导出在「字节码」页签 -->
    <section class="bv-pg-runner">
      <header class="bv-pg-runner-head">
        <div class="bv-pg-runner-intro">
          <h3>{{ t.bytecodeRunnerTitle }}</h3>
          <p>{{ t.bytecodeRunnerDesc }}</p>
        </div>
        <div v-if="uploadedName" class="bv-pg-runner-actions">
          <button
            class="bv-pg-mini-btn"
            type="button"
            :disabled="uploading"
            @click="openBytecodePicker"
          >
            {{ t.bytecodeReplace }}
          </button>
          <button
            class="bv-pg-mini-btn"
            type="button"
            :disabled="uploading"
            @click="clearUploadedBytecode"
          >
            {{ t.bytecodeClear }}
          </button>
        </div>
      </header>

      <!-- 未载入文件：拖放区（点击或拖入 .byteveil） -->
      <button
        v-if="!uploadedName"
        class="bv-pg-dropzone"
        :class="{ 'is-active': dropActive }"
        type="button"
        @click="openBytecodePicker"
        @dragover.prevent="dropActive = true"
        @dragleave.prevent="dropActive = false"
        @drop.prevent="onBytecodeDrop"
      >
        <span class="bv-pg-drop-title">{{ t.bytecodeDrop }}</span>
        <span class="bv-pg-drop-hint">{{ t.bytecodeDropHint }}</span>
      </button>

      <div v-else class="bv-pg-uploaded">
        <div class="bv-pg-uploaded-file">
          <span class="bv-pg-uploaded-name">{{ uploadedName }}</span>
          <span v-if="uploadedMetaText" class="bv-pg-uploaded-meta">
            {{ uploadedMetaText }}
          </span>
        </div>
        <div class="bv-pg-runner-args">
          <label class="bv-pg-args-field">
            <span>{{ t.bytecodeArgs }}</span>
            <input
              v-model="uploadedArgs"
              class="bv-pg-args-input"
              type="text"
              :placeholder="t.bytecodeArgsPlaceholder"
              :disabled="uploading"
              @keydown.enter="rerunUploadedBytecode"
            />
          </label>
          <button
            class="bv-pg-mini-btn"
            type="button"
            :disabled="uploading || !uploadedBytes"
            @click="rerunUploadedBytecode"
          >
            {{ t.bytecodeRun }}
          </button>
        </div>
        <p v-if="uploading" class="bv-pg-uploaded-note">{{ t.running }}</p>
        <pre
          v-else-if="uploadError"
          class="bv-pg-upload-error"
        ><code>{{ uploadError }}</code></pre>
        <div v-else-if="uploadedRun" class="bv-pg-upload-result">
          <div class="bv-pg-result-block">
            <span class="bv-pg-result-label">{{ t.bytecodeReturn }}</span>
            <pre
              class="bv-pg-result-pre"
            ><code>{{ uploadedRun.returnValue }}</code></pre>
          </div>
          <div class="bv-pg-result-block">
            <span class="bv-pg-result-label">{{ t.bytecodeLogs }}</span>
            <pre
              class="bv-pg-result-pre"
            ><code v-if="uploadedRun.logs.length">{{ uploadedRun.logs.join("\n") }}</code><code v-else class="bv-pg-hint-text">—</code></pre>
          </div>
        </div>
        <p
          v-if="uploadedRun && !uploadedRun.logs.length"
          class="bv-pg-runner-hint"
        >
          {{ t.bytecodeNoLogsHint }}
        </p>
      </div>
      <input
        ref="bytecodeFileInput"
        class="bv-pg-file-input"
        type="file"
        accept=".byteveil"
        @change="onBytecodeFileChange"
      />
    </section>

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
  margin: 12px 0 24px;
  padding: 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
  /* 横向占满屏幕宽度 */
  width: 100%;
  max-width: none;
}

/* ConfigPanel 的样式已移至该子组件自身，此处保留主布局样式。 */

/* 三栏布局：左配置 / 中代码（上下）/ 右结果（上下）
   宽度分配：左栏加宽以容纳配置项；中栏最宽承载主要代码；右栏收窄展示结果。 */
.bv-pg-main {
  display: grid;
  grid-template-columns: 320px minmax(0, 1.6fr) minmax(0, 1fr);
  /* 行高固定：IR / 字节码等长文本面板在自身内部滚动，不撑开整行，
     否则切到长内容标签时输入面板会跟着被动变高。 */
  grid-auto-rows: 720px;
  gap: 12px;
  margin-top: 12px;
}

.bv-pg-config {
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  padding: 12px;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.bv-pg-code-column,
.bv-pg-result-column {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.bv-pg-code-column > .bv-pg-pane,
.bv-pg-result-column > .bv-pg-pane {
  flex: 1 1 0;
  min-height: 0;
}

.bv-pg-pane {
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.bv-pg-pane > header,
.bv-pg-pane-header {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  min-width: 0;
  /* 固定标题栏高度：产物面板含标签页，避免比其它面板标题高出几像素。 */
  height: 40px;
  box-sizing: border-box;
  padding: 0 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.bv-pg-times {
  white-space: nowrap;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-2);
}

/* VM 耗时拆分为「运行时初始化 / 执行」两项，慢率只按执行阶段算。 */
.bv-pg-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px 0;
}

.bv-pg-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 88px;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
}

.bv-pg-metric span {
  color: var(--vp-c-text-3);
  font-size: 11px;
  white-space: nowrap;
}

.bv-pg-metric strong {
  color: var(--vp-c-text-1);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.bv-pg-metric.is-ratio strong {
  color: var(--vp-c-brand-1);
}

.bv-pg-metrics-note {
  margin: 6px 12px 4px;
  color: var(--vp-c-text-3);
  font-size: 11px;
  line-height: 1.5;
}

.bv-pg-tabs {
  display: inline-flex;
  gap: 0;
  flex: 0 1 auto;
  min-width: 0;
  /* 标签数量固定，宽度足够时不该出现滚动条；隐藏溢出而非滚动。 */
  overflow: hidden;
  white-space: nowrap;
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
  white-space: nowrap;
  flex: 0 0 auto;
}

.bv-pg-tab.active {
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-divider);
  border-bottom-color: var(--vp-c-bg-alt);
}

.bv-pg-sizes {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  color: var(--vp-c-text-3);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  letter-spacing: normal;
  white-space: nowrap;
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
  min-height: 0;
  flex: 1 1 auto;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  overflow: hidden;
}

.bv-pg-input-editor {
  min-height: 0;
}

.bv-pg-output-editor {
  min-height: 0;
}

.bv-pg-code-wrap {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.bv-pg-output {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  overflow: auto;
  resize: none;
  white-space: pre;
}

.bv-pg-console {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  overflow: auto;
  resize: none;
  white-space: pre;
  margin: 0;
}

.bv-pg-error {
  color: var(--vp-c-danger-1);
}

/* 空文件等预期情况的提示：用次要文字色，区别于真正的编译错误。 */
.bv-pg-hint-text {
  color: var(--vp-c-text-3);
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

/* 字节码页签：元信息 + 导出按钮固定在顶部，十六进制视图占满剩余高度。 */
.bv-pg-bytecode {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.bv-pg-bytecode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.bv-pg-bytecode-meta {
  min-width: 0;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bv-pg-bytecode-meta.is-empty {
  color: var(--vp-c-text-3);
}

.bv-pg-mini-btn {
  flex: 0 0 auto;
  padding: 4px 10px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 0.25s,
    color 0.25s;
}

.bv-pg-mini-btn:hover:not(:disabled) {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-pg-mini-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* 字节码文件运行区：位于三栏主工作流下方，全宽独立成块。 */
.bv-pg-runner {
  margin-top: 12px;
  padding: 14px 16px 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
}

.bv-pg-runner-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
  margin-bottom: 12px;
}

.bv-pg-runner-intro {
  min-width: 0;
  flex: 1 1 320px;
}

.bv-pg-runner-intro h3 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.bv-pg-runner-intro p {
  margin: 0;
  max-width: 820px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--vp-c-text-3);
}

.bv-pg-runner-actions {
  display: flex;
  gap: 8px;
  flex: 0 0 auto;
}

.bv-pg-dropzone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  padding: 22px 16px;
  border: 1px dashed var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  cursor: pointer;
  transition:
    border-color 0.25s,
    background-color 0.25s;
}

.bv-pg-dropzone:hover,
.bv-pg-dropzone.is-active {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-1) 6%, var(--vp-c-bg-soft));
}

.bv-pg-dropzone > * {
  pointer-events: none;
}

.bv-pg-drop-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.bv-pg-drop-hint {
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.bv-pg-uploaded-file {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 12px;
  margin-bottom: 10px;
}

.bv-pg-uploaded-name {
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  word-break: break-all;
}

.bv-pg-uploaded-meta {
  font-size: 12px;
  color: var(--vp-c-text-3);
  font-variant-numeric: tabular-nums;
}

/* 入口参数行：输入框占满剩余宽度，右侧跟运行按钮。 */
.bv-pg-runner-args {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.bv-pg-args-field {
  display: inline-flex;
  flex: 1 1 280px;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--vp-c-text-2);
  font-size: 12.5px;
}

.bv-pg-args-field > span {
  flex: 0 0 auto;
  white-space: nowrap;
}

.bv-pg-args-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
}

.bv-pg-args-input:focus {
  border-color: var(--vp-c-brand-1);
  outline: none;
}

.bv-pg-args-input:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.bv-pg-runner-hint {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--vp-c-text-3);
}

.bv-pg-uploaded-note {
  margin: 0;
  font-size: 13px;
  color: var(--vp-c-text-3);
}

.bv-pg-upload-error {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-danger-1) 40%, var(--vp-c-divider));
  border-radius: 8px;
  background: color-mix(in srgb, var(--vp-c-danger-1) 8%, var(--vp-c-bg-soft));
  color: var(--vp-c-danger-1);
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.bv-pg-upload-result {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
  gap: 12px;
}

.bv-pg-result-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.bv-pg-result-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.bv-pg-result-pre {
  margin: 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow: auto;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.bv-pg-file-input {
  display: none;
}

/* 响应式：窄屏时三栏依次上下堆叠 */
@media (max-width: 1100px) {
  .bv-pg-main {
    grid-template-columns: minmax(0, 1fr);
    /* 窄屏堆叠时改回自动行高，每栏用 min-height 兜底。 */
    grid-auto-rows: auto;
  }
  .bv-pg-config {
    max-height: 520px;
  }
  .bv-pg-code-column,
  .bv-pg-result-column {
    min-height: 520px;
  }
}

@media (max-width: 720px) {
  .bv-pg-upload-result {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
