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
const copied = ref(false);
const busy = ref(false);
const ready = ref(false);
const loadError = ref("");

let obfuscateFn: ObfuscateFn | undefined;
let createRuntimeFn: CreateRuntimeFn | undefined;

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

/** 在隔离的函数作用域里执行产物，并注入完整运行时与 console 收集器。 */
function execute(code: string): void {
  if (!createRuntimeFn) throw new Error(t.value.loadFailed);
  const sandboxConsole = {
    log: (...args: unknown[]) => appendLog("", args),
    info: (...args: unknown[]) => appendLog("", args),
    debug: (...args: unknown[]) => appendLog("", args),
    warn: (...args: unknown[]) => appendLog("[warn] ", args),
    error: (...args: unknown[]) => appendLog("[error] ", args),
  };
  // 产物里的 createRuntime 是自由变量，这里作为函数参数注入。
  const run = new Function("createRuntime", "console", code);
  run(createRuntimeFn, sandboxConsole);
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
      format: "iife",
      fallback: fallbackNative.value ? "native" : "error",
      seed: Number(seed.value) || 0,
    });
    output.value = result.code;
    diagnostics.value = result.diagnostics;
    execute(result.code);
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
      <label class="bv-pg-field">
        <span>{{ t.seed }}</span>
        <input v-model.number="seed" type="number" min="0" step="1" />
      </label>
      <label class="bv-pg-check">
        <input v-model="fallbackNative" type="checkbox" />
        <span>{{ t.fallback }}</span>
      </label>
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
      <header>{{ t.output }}</header>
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
  align-items: center;
  gap: 12px 20px;
  margin-bottom: 16px;
}

.bv-pg-field,
.bv-pg-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--vp-c-text-2);
  font-size: 13px;
}

.bv-pg-field input {
  width: 96px;
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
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
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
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
