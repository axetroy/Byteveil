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
import { compile, disassemble, serialize } from "byteveil";
import { createRuntime } from "byteveil/runtime";
import ConfigPanel from "./ConfigPanel.vue";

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
        functionName: "函数名（可选）",
        functionNamePlaceholder: "留空则使用注释",
        sourceType: "源类型",
        format: "输出格式",
        compression: "压缩字节码",
        constantPool: "常量池扰动",
        sizeBefore: "编译前",
        sizeAfter: "编译后",
        sizeDelta: "相对编译前大小",
        run: "混淆并运行",
        running: "运行中…",
        copy: "复制产物",
        copied: "已复制",
        reset: "重置示例",
        input: "输入（JavaScript）",
        output: "虚拟化产物",
        ir: "IR 中间产物",
        context: "完整上下文",
        stack: "调用栈",
        diff: "原生 vs VM",
        bytecode: "字节码",
        size: "体积分解",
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
        },
      }
    : {
        seed: "Seed",
        fallback: "Keep native when a function cannot compile",
        functionName: "Function name (optional)",
        functionNamePlaceholder: "empty = use directives",
        sourceType: "Source type",
        format: "Output format",
        compression: "Compress bytecode",
        constantPool: "Shuffle constant pool",
        sizeBefore: "Before",
        sizeAfter: "After",
        sizeDelta: "relative to source size",
        run: "Obfuscate & Run",
        running: "Running…",
        copy: "Copy output",
        copied: "Copied",
        reset: "Reset example",
        input: "Input (JavaScript)",
        output: "Virtualized output",
        ir: "IR (intermediate representation)",
        context: "Full context",
        stack: "Call stack",
        diff: "Native vs VM",
        bytecode: "Bytecode",
        size: "Size breakdown",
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
        },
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
];

const t = labels;
const source = ref(examples[0]!.code);
const inputEditorEl = ref<HTMLElement | null>(null);
const diffEditorEl = ref<HTMLElement | null>(null);
const outputEditorEl = ref<HTMLElement | null>(null);
const contextEditorEl = ref<HTMLElement | null>(null);
const nativeOutput = ref("");
const vmOutput = ref("");
let inputEditor: any = null;
let diffEditor: any = null;
let outputEditor: any = null;
let contextEditor: any = null;
let monacoModule: any = null;
let updatingFromEditor = false;
let updatingFromSource = false;
const selectedExample = ref(examples[0]!.name);
const output = ref("");
const irText = ref("");
const irError = ref("");
const context = ref("");
const logs = ref<string[]>([]);
const error = ref("");
const diagnostics = ref<DiagnosticLike[]>([]);
const seed = ref(2026);
const fallbackNative = ref(true);
const functionName = ref("");
const sourceType = ref<"module" | "script">("module");
const outputFormat = ref<"module" | "iife">("module");
const compression = ref(false);
const constantPoolShuffle = ref(false);
const compiledSourceSize = ref(0);
const copied = ref(false);
const busy = ref(false);
const ready = ref(false);
const loadError = ref("");
type TabId = "output" | "ir" | "context" | "stack" | "bytecode" | "size";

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

interface SizePart {
  label: string;
  bytes: number;
  percent: number;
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

/** 字节数转为易读单位；保留一位小数便于观察体积变化。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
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
  const tracedCreateRuntime = (bytes: Uint8Array) => {
    const rt = createRuntimeFn!(bytes);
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
      const asyncCode = code.replace("(function () {", "(async function () {");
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

/** 构建“完整上下文”预览：展示产物如何嵌入运行时。 */
function buildContext(code: string, format: "iife" | "module"): string {
  if (format === "iife") {
    return `// IIFE 格式：产物被包装在立即执行函数中，createRuntime 作为参数注入\n(function (createRuntime) {\n${code}\n})(createRuntime);`;
  }
  return `// Module 格式：通过 import 引入运行时，再执行产物\nimport { createRuntime } from "byteveil/runtime";\n\n${code}`;
}

/** 编译源码为 IR，并反汇编为可读文本。失败时记录错误但不中断主流程。 */
async function compileIr(): Promise<void> {
  irText.value = "";
  irError.value = "";
  try {
    const { module } = compile(source.value, {
      sourceType: sourceType.value,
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
    if (params.has("sourceType"))
      sourceType.value =
        (params.get("sourceType") as "module" | "script") ?? "module";
    if (params.has("format"))
      outputFormat.value =
        (params.get("format") as "module" | "iife") ?? "module";
    if (params.has("fallback"))
      fallbackNative.value = params.get("fallback") === "1";
    if (params.has("compression"))
      compression.value = params.get("compression") === "1";
    if (params.has("constantPool"))
      constantPoolShuffle.value = params.get("constantPool") === "1";
    if (params.has("example"))
      selectedExample.value = params.get("example") ?? examples[0]!.name;
  } catch {
    /* 忽略解析错误，保持默认值。 */
  }
}

/** 将当前配置写入 URL hash（不包含源码，源码过长不适合存 hash）。 */
function saveStateToHash(): void {
  const params = new URLSearchParams();
  params.set("seed", String(seed.value));
  params.set("functionName", functionName.value);
  params.set("sourceType", sourceType.value);
  params.set("format", outputFormat.value);
  params.set("fallback", fallbackNative.value ? "1" : "0");
  params.set("compression", compression.value ? "1" : "0");
  params.set("constantPool", constantPoolShuffle.value ? "1" : "0");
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
    if (!obfuscateFn) throw new Error(t.value.loadFailed);
    const result = obfuscateFn(source.value, {
      format: outputFormat.value,
      fallback: fallbackNative.value ? "native" : "error",
      seed: Number(seed.value) || 0,
      sourceType: sourceType.value,
      functionName: functionName.value.trim() || undefined,
      compression: compression.value,
      obfuscation: { constantPoolShuffle: constantPoolShuffle.value },
    });
    compiledSourceSize.value = sourceSize.value;
    output.value = result.code;
    context.value = buildContext(result.code, outputFormat.value);
    diagnostics.value = result.diagnostics;

    // 编译 IR 并反汇编（用于 IR 标签页展示）
    await compileIr();

    // P0：执行虚拟化产物（已在 execute 内部记录 stackFrames）
    const vmStart = performance.now();
    await execute(result.code, outputFormat.value);
    const vmEnd = performance.now();
    vmTime.value = vmEnd - vmStart;
    const vmLogsSnapshot = [...logs.value];

    // P1：原生对比执行（去掉 @virtualize 注释后直接跑）
    nativeLogs.value = [];
    const nativeStart = performance.now();
    try {
      const nativeSource = source.value.replace(/\/\/\s*@virtualize\s*/g, "");
      const runNative = new Function(
        "console",
        "return (async () => { " + nativeSource + " })();",
      );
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
      await runNative(nativeConsole);
      const nativeEnd = performance.now();
      nativeTime.value = nativeEnd - nativeStart;
    } catch (err) {
      nativeLogs.value.push(
        `Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }

    // 构建结构化 diff 数据
    const n = Math.max(nativeLogs.value.length, vmLogsSnapshot.length);
    const items: {
      index: number;
      native: string;
      vm: string;
      match: boolean;
    }[] = [];
    for (let i = 0; i < n; i++) {
      const nativeLine = nativeLogs.value[i] ?? "";
      const vmLine = vmLogsSnapshot[i] ?? "";
      items.push({
        index: i + 1,
        native: nativeLine,
        vm: vmLine,
        match: nativeLine === vmLine,
      });
    }
    diffItems.value = items;
    nativeOutput.value = nativeLogs.value.join("\n");
    vmOutput.value = vmLogsSnapshot.join("\n");

    // 恢复 VM logs 显示（P0 的 console 输出）
    logs.value = vmLogsSnapshot;
    try {
      const { module } = compile(source.value, {
        sourceType: sourceType.value,
      });
      const bytes = serialize(module);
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
      bytecodeDisasm.value = disassemble(module);
    } catch (err) {
      bytecodeHex.value = "";
      bytecodeDisasm.value = String(
        err instanceof Error ? (err.stack ?? err.message) : err,
      );
    }

    // P3：体积分解
    sizeBreakdown.value = computeSizeBreakdown(result.code);

    // 恢复 VM logs 显示（P0 的 console 输出）
    logs.value = vmLogsSnapshot;

    // 配置变更后同步到 URL
    saveStateToHash();
  } catch (err) {
    error.value =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
  } finally {
    busy.value = false;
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

/** 粗略把产物体积拆分为“字节码”与“运行时/包装器”两部分。 */
function computeSizeBreakdown(code: string): SizePart[] {
  const encoder = new TextEncoder();
  const total = encoder.encode(code).length;
  if (total === 0) return [];

  // 启发式：以出现的长 base64 字符串为字节码载荷（toBytecodeLiteral 生成）。
  const base64Matches = code.match(/"[A-Za-z0-9+/=]{40,}"/g);
  let bytecodeBytes = 0;
  if (base64Matches) {
    // base64 每 4 字符 ≈ 3 字节，去掉引号
    bytecodeBytes = base64Matches.reduce(
      (sum, s) => sum + Math.floor(((s.length - 2) * 3) / 4),
      0,
    );
  }
  if (bytecodeBytes > total) bytecodeBytes = total;

  const runtimeBytes = total - bytecodeBytes;
  return [
    {
      label: "字节码",
      bytes: bytecodeBytes,
      percent: (bytecodeBytes / total) * 100,
    },
    {
      label: "运行时 + 包装器",
      bytes: runtimeBytes,
      percent: (runtimeBytes / total) * 100,
    },
  ];
}

async function copyOutput(): Promise<void> {
  let text: string;
  if (activeTab.value === "context") text = context.value;
  else if (activeTab.value === "ir") text = irText.value || irError.value || "";
  else if (activeTab.value === "bytecode") text = bytecodeHex.value || "";
  else if (activeTab.value === "size") {
    text = sizeBreakdown.value
      .map(
        (p) => `${p.label}: ${formatBytes(p.bytes)} (${p.percent.toFixed(1)}%)`,
      )
      .join("\n");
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

function reset(): void {
  const ex = examples.find((e) => e.name === selectedExample.value);
  if (ex) source.value = ex.code;
  output.value = "";
  irText.value = "";
  irError.value = "";
  context.value = "";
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
}

function loadExample(name: string): void {
  const ex = examples.find((e) => e.name === name);
  if (!ex) return;
  isLoadingExample = true;
  selectedExample.value = name;
  source.value = ex.code;
  output.value = "";
  irText.value = "";
  irError.value = "";
  context.value = "";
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
  // 示例切换后同步 URL 中的 example 选中状态
  saveStateToHash();
  setTimeout(() => {
    isLoadingExample = false;
    scheduleAutoRun();
  }, 100);
}

/** 分割条拖拽：mousedown 开始，mousemove 调整，mouseup 结束。 */
function startSplitterDrag(event: MouseEvent): void {
  splitterDragging.value = true;
  document.addEventListener("mousemove", onSplitterMove);
  document.addEventListener("mouseup", stopSplitterDrag);
}

function onSplitterMove(event: MouseEvent): void {
  if (!splitterDragging.value) return;
  const main = document.querySelector(".bv-pg-main") as HTMLElement | null;
  if (!main) return;
  const rect = main.getBoundingClientRect();
  let percent = ((event.clientX - rect.left) / rect.width) * 100;
  percent = Math.max(25, Math.min(75, percent));
  inputFlex.value = percent;
}

function stopSplitterDrag(): void {
  splitterDragging.value = false;
  document.removeEventListener("mousemove", onSplitterMove);
  document.removeEventListener("mouseup", stopSplitterDrag);
}

/**
 * 在给定 DOM 元素上使用捕获阶段（capture: true）监听所有输入相关事件，
 * 只调用 stopImmediatePropagation()，不调用 preventDefault()（避免破坏
 * Monaco Editor 的正常输入）。捕获阶段在事件向下传播到目标元素之前
 * 就会执行，能比冒泡阶段更早拦截事件，防止事件被外层扩展或扩展
 * 在 document 上的捕获监听器捕获。
 */
function stopEventBubble(el: HTMLElement): void {
  const handler = (event: Event) => {
    event.stopImmediatePropagation();
  };
  el.addEventListener("keydown", handler, true);
  el.addEventListener("keyup", handler, true);
  el.addEventListener("keypress", handler, true);
  el.addEventListener("input", handler, true);
  el.addEventListener("beforeinput", handler, true);
  el.addEventListener("compositionstart", handler, true);
  el.addEventListener("compositionupdate", handler, true);
  el.addEventListener("compositionend", handler, true);
  el.addEventListener("mousedown", handler, true);
  el.addEventListener("mouseup", handler, true);
  el.addEventListener("click", handler, true);
  el.addEventListener("dblclick", handler, true);
  el.addEventListener("wheel", handler, { passive: false });
}

/**
 * 在 document 层使用捕获阶段监听，检查事件目标是否在编辑器内部，
 * 如果是则阻止冒泡。这是针对浏览器扩展在 document 上使用 capture: true
 * 监听的双重保险。
 */
function blockEditorInputOnDocument(): void {
  const handler = (event: Event) => {
    const target = event.target as Node | null;
    if (
      target &&
      (inputEditorEl.value?.contains(target) ||
        diffEditorEl.value?.contains(target) ||
        outputEditorEl.value?.contains(target) ||
        contextEditorEl.value?.contains(target))
    ) {
      event.stopImmediatePropagation();
    }
  };
  document.addEventListener("keydown", handler, true);
  document.addEventListener("keyup", handler, true);
  document.addEventListener("keypress", handler, true);
  document.addEventListener("input", handler, true);
  document.addEventListener("beforeinput", handler, true);
  document.addEventListener("compositionstart", handler, true);
  document.addEventListener("compositionupdate", handler, true);
  document.addEventListener("compositionend", handler, true);
  document.addEventListener("mousedown", handler, true);
  document.addEventListener("mouseup", handler, true);
  document.addEventListener("click", handler, true);
  document.addEventListener("dblclick", handler, true);
  document.addEventListener("wheel", handler, { passive: false });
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

onMounted(async () => {
  document.body.classList.add("bv-playground-page");
  const m = await loadMonaco();
  if (inputEditorEl.value) {
    // 使用捕获阶段监听，在事件向下传播到 Monaco 内部之前就阻止冒泡，
    // 避免被浏览器扩展或外层元素捕获。
    stopEventBubble(inputEditorEl.value);
    inputEditor = m.editor.create(inputEditorEl.value, {
      value: source.value,
      language: "javascript",
      theme: monacoTheme.value,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      scrollBeyondLastLine: false,
    });
    inputEditor.onDidChangeModelContent(() => {
      if (updatingFromSource) return;
      updatingFromEditor = true;
      source.value = inputEditor.getValue();
      updatingFromEditor = false;
      scheduleAutoRun();
    });
  }
  // 文档层双重保险：针对在 document 上使用 capture: true 监听的扩展。
  blockEditorInputOnDocument();
});

onBeforeUnmount(() => {
  document.body.classList.remove("bv-playground-page");
  if (inputEditor) inputEditor.dispose();
  if (diffEditor) diffEditor.dispose();
  if (outputEditor) outputEditor.dispose();
  if (contextEditor) contextEditor.dispose();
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
    oldModel.original?.dispose();
    oldModel.modified?.dispose();
  }
}

watch(
  diffItems,
  async (items) => {
    if (!items.length) return;
    await nextTick();
    const m = await loadMonaco();
    if (!diffEditorEl.value) return;
    if (!diffEditor) {
      if (diffEditorEl.value) stopEventBubble(diffEditorEl.value);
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

watch([nativeOutput, vmOutput], () => {
  if (diffEditor) updateDiffEditor();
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
  stopEventBubble(outputEditorEl.value);
  outputEditor = m.editor.create(outputEditorEl.value, {
    value: output.value,
    language: "javascript",
    readOnly: true,
    theme: monacoTheme.value,
    automaticLayout: true,
    minimap: { enabled: false },
    fontSize: 13,
    scrollBeyondLastLine: false,
  });
}

async function ensureContextEditor() {
  if (activeTab.value !== "context" || !context.value) return;
  await nextTick();
  if (!contextEditorEl.value) return;
  if (contextEditor) {
    contextEditor.setValue(context.value);
    return;
  }
  const m = await loadMonaco();
  if (!contextEditorEl.value) return;
  stopEventBubble(contextEditorEl.value);
  contextEditor = m.editor.create(contextEditorEl.value, {
    value: context.value,
    language: "javascript",
    readOnly: true,
    theme: monacoTheme.value,
    automaticLayout: true,
    minimap: { enabled: false },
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
  if (outputEditor) outputEditor.setValue(output.value);
  void ensureOutputEditor();
});

watch(context, () => {
  if (!context.value) {
    if (contextEditor) {
      contextEditor.dispose();
      contextEditor = null;
    }
    return;
  }
  if (contextEditor) contextEditor.setValue(context.value);
  void ensureContextEditor();
});

watch(activeTab, (tab) => {
  if (tab !== "output" && outputEditor) {
    outputEditor.dispose();
    outputEditor = null;
  }
  if (tab !== "context" && contextEditor) {
    contextEditor.dispose();
    contextEditor = null;
  }
  void ensureOutputEditor();
  void ensureContextEditor();
});

watch(monacoTheme, (theme) => {
  if (monacoModule) monacoModule.editor.setTheme(theme);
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
      v-model:sourceType="sourceType"
      v-model:outputFormat="outputFormat"
      v-model:fallbackNative="fallbackNative"
      v-model:compression="compression"
      v-model:constantPoolShuffle="constantPoolShuffle"
      :busy="busy"
      :ready="ready"
      :copied="copied"
      :output="output"
      :examples="examples"
      v-model:selectedExample="selectedExample"
      @run="run"
      @copy="copyOutput"
      @reset="reset"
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
              :class="{ active: activeTab === 'context' }"
              @click="activeTab = 'context'"
            >
              {{ t.context }}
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
              v-if="sizeDeltaLabel"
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

          <div
            v-if="activeTab === 'context' && context"
            ref="contextEditorEl"
            class="bv-pg-monaco bv-pg-output-editor"
          ></div>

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
              :key="part.label"
              class="bv-pg-size-bar"
            >
              <span class="bv-pg-size-label">{{ part.label }}</span>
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
        <div ref="diffEditorEl" class="bv-pg-monaco bv-pg-diff-editor"></div>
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

.bv-pg-pane > header {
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

/* 原生 vs VM 对比面板样式 */
.bv-pg-diff-panel {
  padding: 12px;
  background: var(--vp-c-bg-soft);
  border-radius: 8px;
}

.bv-pg-diff-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.bv-pg-diff-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  letter-spacing: 0.02em;
}

.bv-pg-diff-stats {
  display: flex;
  gap: 20px;
}

.bv-pg-diff-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bv-pg-diff-stat-label {
  font-size: 11px;
  color: var(--vp-c-text-3);
}

.bv-pg-diff-stat-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  font-variant-numeric: tabular-nums;
}

.bv-pg-diff-summary {
  display: flex;
  gap: 20px;
  margin-bottom: 12px;
  font-size: 13px;
}

.bv-pg-diff-summary-label {
  color: var(--vp-c-text-2);
  font-weight: 600;
}

.bv-pg-diff-summary-item {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--vp-c-text-1);
}

.bv-pg-diff-summary-key {
  color: var(--vp-c-text-2);
}

.bv-pg-diff-summary-value {
  font-weight: 600;
}

.bv-pg-diff-summary-item.is-match .bv-pg-diff-summary-value {
  color: var(--vp-c-success-1);
}

.bv-pg-diff-summary-item.is-mismatch .bv-pg-diff-summary-value {
  color: var(--vp-c-danger-1);
}

.bv-pg-diff-summary-item.is-rate .bv-pg-diff-summary-value {
  color: var(--vp-c-brand-1);
}

.bv-pg-diff-text {
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre;
}

.bv-pg-diff-line {
  display: block;
  padding: 2px 4px;
}

.bv-pg-diff-line.is-added {
  color: var(--vp-c-success-1);
}

.bv-pg-diff-line.is-removed {
  color: var(--vp-c-danger-1);
}

.bv-pg-diff-line.is-unchanged {
  color: var(--vp-c-text-2);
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
  gap: 8px;
  padding: 6px 0;
  color: var(--vp-c-text-2);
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
