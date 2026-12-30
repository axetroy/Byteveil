<script setup lang="ts">
import { computed, ref } from "vue";
import { useData } from "vitepress";
import HomeCopyButton from "./HomeCopyButton.vue";

interface Tok {
  c: string;
  t: string;
}

interface QuickTab {
  id: string;
  label: string;
  file: string;
  hint: string;
  lines: Tok[][];
  plain: string;
}

const { lang } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const active = ref("cli");

const tabs = computed<QuickTab[]>(() => {
  const cliLines: Tok[][] = [
    [
      {
        c: "c",
        t: zh.value ? "# 安装 CLI 与公共 API" : "# Install CLI and public API",
      },
    ],
    [{ c: "cmd", t: "pnpm add -D byteveil" }],
    [],
    [
      {
        c: "c",
        t: zh.value ? "# 构建受保护的产物" : "# Build the protected output",
      },
    ],
    [{ c: "cmd", t: "byteveil build src.js -o protected.js --seed 2026" }],
  ];
  const apiLines: Tok[][] = [
    [
      { c: "k", t: "import" },
      { c: "p", t: " { " },
      { c: "f", t: "obfuscate" },
      { c: "p", t: " } " },
      { c: "k", t: "from" },
      { c: "s", t: ' "byteveil"' },
      { c: "p", t: ";" },
    ],
    [],
    [
      { c: "k", t: "const" },
      { c: "p", t: " { code } = " },
      { c: "f", t: "obfuscate" },
      { c: "p", t: "(source, {" },
    ],
    [
      { c: "p", t: "  format: " },
      { c: "s", t: '"module"' },
      { c: "p", t: "," },
    ],
    [
      { c: "p", t: "  runtime: { mode: " },
      { c: "s", t: '"import"' },
      { c: "p", t: " }," },
    ],
    [
      { c: "p", t: "  seed: " },
      { c: "n", t: "2026" },
      { c: "p", t: "," },
    ],
    [{ c: "p", t: "});" }],
  ];
  const pluginLines: Tok[][] = [
    [
      { c: "k", t: "import" },
      { c: "p", t: " { " },
      { c: "f", t: "byteveilPlugin" },
      { c: "p", t: " } " },
      { c: "k", t: "from" },
      { c: "s", t: ' "@byteveil/plugin"' },
      { c: "p", t: ";" },
    ],
    [],
    [
      { c: "k", t: "export" },
      { c: "k", t: " default" },
      { c: "p", t: " {" },
    ],
    [
      { c: "p", t: "  plugins: [" },
      { c: "f", t: "byteveilPlugin" },
      { c: "p", t: "({ seed: " },
      { c: "n", t: "2026" },
      { c: "p", t: " })]," },
    ],
    [{ c: "p", t: "};" }],
  ];
  const plain = (lines: Tok[][]): string =>
    lines.map((line) => line.map((tok) => tok.t).join("")).join("\n");

  return [
    {
      id: "cli",
      label: "CLI",
      file: "terminal",
      hint: zh.value
        ? "一条命令完成编译，产物自动注入 byteveil/runtime 入口。"
        : "One command compiles and emits an output that imports byteveil/runtime.",
      lines: cliLines,
      plain: plain(cliLines),
    },
    {
      id: "api",
      label: zh.value ? "编程式 API" : "Programmatic API",
      file: "build.mjs",
      hint: zh.value
        ? "在 Node.js 构建脚本中调用 obfuscate()，按需传入选项。"
        : "Call obfuscate() from a Node.js build script and pass options as needed.",
      lines: apiLines,
      plain: plain(apiLines),
    },
    {
      id: "plugin",
      label: zh.value ? "构建插件" : "Build plugin",
      file: "vite.config.ts",
      hint: zh.value
        ? "Vite / Rollup / Webpack 插件在构建阶段自动虚拟化标注函数。"
        : "Vite / Rollup / Webpack plugins virtualize annotated functions at build time.",
      lines: pluginLines,
      plain: plain(pluginLines),
    },
  ];
});

const current = computed(
  () => tabs.value.find((tab) => tab.id === active.value) ?? tabs.value[0]!,
);
</script>

<template>
  <section class="bv-quickstart">
    <div class="bv-quickstart-inner">
      <header class="bv-section-head">
        <span class="bv-eyebrow">{{ zh ? "快速开始" : "Quick start" }}</span>
        <h2>{{ zh ? "选一种方式接入" : "Pick your entry point" }}</h2>
        <p>
          {{
            zh
              ? "三种方式使用同一套编译器与运行时，按项目形态选择即可。"
              : "All three paths share the same compiler and runtime—choose what fits your project."
          }}
        </p>
      </header>

      <div class="bv-quick-panel">
        <div
          class="bv-tabs"
          role="tablist"
          :aria-label="zh ? '接入方式' : 'Entry points'"
        >
          <button
            v-for="tab in tabs"
            :key="tab.id"
            type="button"
            role="tab"
            class="bv-tab"
            :id="`bv-tab-${tab.id}`"
            :class="{ active: active === tab.id }"
            :aria-selected="active === tab.id"
            :aria-controls="`bv-panel-${tab.id}`"
            @click="active = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>
        <p class="bv-tab-hint">{{ current.hint }}</p>

        <div
          class="bv-code-panel"
          role="tabpanel"
          :id="`bv-panel-${current.id}`"
          :aria-labelledby="`bv-tab-${current.id}`"
        >
          <div class="bv-code-head">
            <span class="bv-dots" aria-hidden="true"><i /><i /><i /></span>
            <span class="bv-file">{{ current.file }}</span>
            <HomeCopyButton :value="current.plain" :zh="zh" />
          </div>
          <pre
            class="bv-code"
          ><code><div v-for="(line, i) in current.lines" :key="i" class="bv-code-line"><span v-for="(tok, j) in line" :key="j" :class="tok.c">{{ tok.t }}</span></div></code></pre>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bv-quickstart {
  padding: 88px 0;
  border-top: 1px solid var(--vp-c-divider);
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.bv-quickstart-inner {
  max-width: 1152px;
  margin: 0 auto;
  padding: 0 24px;
}

.bv-section-head {
  max-width: 660px;
  margin: 0 auto;
  text-align: center;
}

.bv-eyebrow {
  display: inline-block;
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  background: var(
    --bv-grad,
    linear-gradient(120deg, #14b8a6, #38bdf8, #a78bfa)
  );
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.bv-section-head h2 {
  margin: 12px 0 0;
  font-size: clamp(28px, 3.4vw, 38px);
  line-height: 1.2;
  font-weight: 800;
  letter-spacing: -0.025em;
  color: var(--vp-c-text-1);
}

.bv-section-head p {
  margin: 14px 0 0;
  font-size: 15.5px;
  line-height: 1.75;
  color: var(--vp-c-text-2);
}

.bv-quick-panel {
  max-width: 860px;
  margin: 40px auto 0;
}

.bv-tabs {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  padding: 5px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg);
  width: fit-content;
  margin: 0 auto;
}

.bv-tab {
  padding: 8px 18px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition:
    color 0.2s,
    background-color 0.2s;
}

.bv-tab:hover {
  color: var(--vp-c-text-1);
}

.bv-tab.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.bv-tab-hint {
  margin: 14px 0 20px;
  text-align: center;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--vp-c-text-3);
}

.bv-code-panel {
  border: 1px solid var(--bv-code-border, rgba(148, 163, 184, 0.2));
  border-radius: 16px;
  background: var(--bv-code-bg, #0b1020);
  overflow: hidden;
  box-shadow: 0 24px 60px -36px rgba(2, 6, 23, 0.75);
}

.bv-code-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(148, 163, 184, 0.05);
}

.bv-dots {
  display: inline-flex;
  gap: 6px;
}

.bv-dots i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: rgba(148, 163, 184, 0.35);
}

.bv-dots i:nth-child(1) {
  background: #f87171;
}

.bv-dots i:nth-child(2) {
  background: #fbbf24;
}

.bv-dots i:nth-child(3) {
  background: #34d399;
}

.bv-file {
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 12px;
  color: #94a3b8;
}

.bv-code-head :deep(.bv-copy-corner) {
  margin-left: auto;
}

.bv-code {
  margin: 0;
  padding: 18px 22px;
  background: transparent !important;
  overflow-x: auto;
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 13px;
  line-height: 1.8;
  color: #e2e8f0;
}

.bv-code code {
  font-family: inherit;
  white-space: pre;
}

.bv-code-line {
  min-height: 1.8em;
}

.bv-code .c {
  color: #64748b;
}

.bv-code .k {
  color: #c084fc;
}

.bv-code .f {
  color: #38bdf8;
}

.bv-code .n {
  color: #fbbf24;
}

.bv-code .s {
  color: #5eead4;
}

.bv-code .cmd {
  color: #5eead4;
}

.bv-code .p {
  color: #cbd5e1;
}

@media (max-width: 900px) {
  .bv-quickstart {
    padding: 64px 0;
  }

  .bv-quick-panel {
    margin-top: 30px;
  }
}
</style>
