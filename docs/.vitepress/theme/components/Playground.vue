<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useData } from "vitepress";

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

type OutputFormat = "iife" | "module";

type CreateRuntimeFn = (
  bytes: Uint8Array,
  options?: Record<string, unknown>,
) => { call: (id: number, args: unknown[], thisArg?: unknown) => unknown };

const { lang } = useData();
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
        console: "运行输出",
        emptyOutput: "点击“混淆并运行”生成虚拟化产物。",
        emptyConsole: "运行后，这里会显示 console 输出与异常信息。",
        loading: "正在加载编译器与运行时…",
        loadFailed: "加载编译器或运行时失败。",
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
        console: "Console output",
        emptyOutput: "Click “Obfuscate & Run” to generate output.",
        emptyConsole:
          "Console output and errors from the generated code appear here.",
        loading: "Loading compiler and runtime…",
        loadFailed: "Failed to load the compiler or runtime.",
      },
);

const example = `// @virtualize
function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i++) {
    total += i;
  }
  return total;
}

console.log("sumTo(100) =", sumTo(100));
`;

const t = labels;
const source = ref(example);
const output = ref("");
const logs = ref<string[]>([]);
const error = ref("");
const diagnostics = ref<DiagnosticLike[]>([]);
const seed = ref(2026);
const fallbackNative = ref(true);
const functionName = ref("");
const sourceType = ref<"module" | "script">("module");
const outputFormat = ref<OutputFormat>("iife");
const compression = ref(false);
const constantPoolShuffle = ref(false);
const compiledSourceSize = ref(0);
const copied = ref(false);
const busy = ref(false);
const ready = ref(false);
const loadError = ref("");

let obfuscateFn: ObfuscateFn | undefined;
let createRuntimeFn: CreateRuntimeFn | undefined;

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
  const percent = (Math.abs(difference) / displayedSourceSize.value) * 100;
  return `${sign}${formatBytes(Math.abs(difference))} (${sign}${percent.toFixed(1)}%)`;
});

const sizeDeltaClass = computed(() => {
  const difference = sizeDifference.value;
  if (difference === null) return "";
  if (difference > 0) return "is-larger";
  if (difference < 0) return "is-smaller";
  return "is-equal";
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
async function execute(code: string, format: OutputFormat): Promise<void> {
  if (!createRuntimeFn) throw new Error(t.value.loadFailed);
  const sandboxConsole = {
    log: (...args: unknown[]) => appendLog("", args),
    info: (...args: unknown[]) => appendLog("", args),
    debug: (...args: unknown[]) => appendLog("", args),
    warn: (...args: unknown[]) => appendLog("[warn] ", args),
    error: (...args: unknown[]) => appendLog("[error] ", args),
  };

  if (format === "iife") {
    // iife 产物里的 createRuntime 是自由变量，这里作为函数参数注入。
    const run = new Function("createRuntime", "console", code);
    run(createRuntimeFn, sandboxConsole);
    return;
  }

  // module 产物可能含 import/export，不能交给 new Function；
  // 用 Blob 模块执行，并通过全局变量注入运行时与 console。
  const scope = globalThis as typeof globalThis & PlaygroundRuntimeGlobals;
  const previousRuntime = scope.__byteveilPlaygroundRuntime;
  const previousConsole = scope.__byteveilPlaygroundConsole;
  scope.__byteveilPlaygroundRuntime = createRuntimeFn;
  scope.__byteveilPlaygroundConsole = sandboxConsole;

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

async function run(): Promise<void> {
  if (!ready.value) return;
  busy.value = true;
  error.value = "";
  logs.value = [];
  diagnostics.value = [];
  copied.value = false;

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
    diagnostics.value = result.diagnostics;
    await execute(result.code, outputFormat.value);
  } catch (err) {
    error.value =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
  } finally {
    busy.value = false;
  }
}

async function copyOutput(): Promise<void> {
  if (!output.value) return;
  try {
    await navigator.clipboard.writeText(output.value);
    copied.value = true;
    window.setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    /* 剪贴板不可用时忽略。 */
  }
}

function reset(): void {
  source.value = example;
  output.value = "";
  compiledSourceSize.value = 0;
  logs.value = [];
  diagnostics.value = [];
  error.value = "";
  copied.value = false;
}

onMounted(async () => {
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
</script>

<template>
  <div class="bv-playground">
    <div class="bv-pg-toolbar">
      <div class="bv-pg-params">
        <label class="bv-pg-field">
          <span>{{ t.seed }}</span>
          <input v-model.number="seed" type="number" min="0" step="1" />
        </label>
        <label class="bv-pg-field">
          <span>{{ t.functionName }}</span>
          <input
            v-model.trim="functionName"
            type="text"
            :placeholder="t.functionNamePlaceholder"
          />
        </label>
        <label class="bv-pg-field">
          <span>{{ t.sourceType }}</span>
          <select v-model="sourceType">
            <option value="module">module</option>
            <option value="script">script</option>
          </select>
        </label>
        <label class="bv-pg-field">
          <span>{{ t.format }}</span>
          <select v-model="outputFormat">
            <option value="iife">iife</option>
            <option value="module">module</option>
          </select>
        </label>
        <label class="bv-pg-check">
          <input v-model="fallbackNative" type="checkbox" />
          <span>{{ t.fallback }}</span>
        </label>
        <label class="bv-pg-check">
          <input v-model="compression" type="checkbox" />
          <span>{{ t.compression }}</span>
        </label>
        <label class="bv-pg-check">
          <input v-model="constantPoolShuffle" type="checkbox" />
          <span>{{ t.constantPool }}</span>
        </label>
      </div>
      <div class="bv-pg-actions">
        <button
          class="bv-pg-button primary"
          type="button"
          :disabled="busy || !ready"
          @click="run"
        >
          {{ busy ? t.running : t.run }}
        </button>
        <button
          class="bv-pg-button"
          type="button"
          :disabled="!output"
          @click="copyOutput"
        >
          {{ copied ? t.copied : t.copy }}
        </button>
        <button class="bv-pg-button" type="button" @click="reset">
          {{ t.reset }}
        </button>
      </div>
    </div>

    <p v-if="!ready" class="bv-pg-hint">
      {{ loadError ? `${t.loadFailed} ${loadError}` : t.loading }}
    </p>

    <section class="bv-pg-pane">
      <header>{{ t.input }}</header>
      <textarea
        v-model="source"
        class="bv-pg-code"
        spellcheck="false"
        rows="12"
        :aria-label="t.input"
      />
    </section>

    <section class="bv-pg-pane">
      <header class="bv-pg-pane-header">
        <span>{{ t.output }}</span>
        <span class="bv-pg-sizes" :title="t.sizeDelta">
          <span>{{ t.sizeBefore }} {{ formatBytes(displayedSourceSize) }}</span>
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
      <pre
        v-if="output"
        class="bv-pg-code bv-pg-output"
      ><code>{{ output }}</code></pre>
      <p v-else class="bv-pg-empty">{{ t.emptyOutput }}</p>
    </section>

    <section class="bv-pg-pane">
      <header>{{ t.console }}</header>
      <pre
        v-if="logs.length"
        class="bv-pg-code bv-pg-output"
      ><code>{{ logs.join("\n") }}</code></pre>
      <pre
        v-else-if="error"
        class="bv-pg-code bv-pg-output bv-pg-error"
      ><code>{{ error }}</code></pre>
      <p v-else class="bv-pg-empty">{{ t.emptyConsole }}</p>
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
  margin: 24px 0;
  padding: 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}

.bv-pg-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 12px 20px;
  margin-bottom: 16px;
}

.bv-pg-params {
  display: flex;
  flex: 1 1 640px;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 16px;
}

.bv-pg-field,
.bv-pg-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--vp-c-text-2);
  font-size: 13px;
}

.bv-pg-field input,
.bv-pg-field select {
  width: 96px;
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
}

.bv-pg-field input[type="text"] {
  width: 140px;
}

.bv-pg-field select {
  width: auto;
  cursor: pointer;
}

.bv-pg-check input {
  accent-color: var(--vp-c-brand-1);
}

.bv-pg-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
}

.bv-pg-button {
  padding: 6px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 0.25s,
    color 0.25s,
    background-color 0.25s;
}

.bv-pg-button:hover:not(:disabled) {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-pg-button.primary {
  border-color: transparent;
  background: var(--vp-c-brand-1);
  color: var(--vp-c-white);
}

.bv-pg-button.primary:hover:not(:disabled) {
  background: var(--vp-c-brand-2);
  color: var(--vp-c-white);
}

.bv-pg-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.bv-pg-pane {
  margin-top: 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  overflow: hidden;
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

.bv-pg-output {
  max-height: 360px;
  overflow: auto;
  resize: none;
  white-space: pre;
}

.bv-pg-error {
  color: var(--vp-c-danger-1);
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
</style>
