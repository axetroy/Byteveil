<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";
import Playground from "../Playground.vue";

const { lang, site } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));
const prefix = computed(
  () => `${site.value.base.replace(/\/+$/, "")}${zh.value ? "" : "/en"}`,
);
function href(path: string): string {
  return `${prefix.value}${path}`;
}

interface NoteItem {
  title: string;
  text: string;
}

const usageNotes = computed<NoteItem[]>(() =>
  zh.value
    ? [
        {
          title: "输入",
          text: "带 // @virtualize 的函数会被虚拟化。可以修改代码后重新运行。",
        },
        {
          title: "随机种子",
          text: "控制 Opcode 随机化；相同种子得到相同产物。",
        },
        {
          title: "函数名",
          text: "留空时按源码中的 @virtualize 注释选择；填写后只虚拟化同名函数。",
        },
        {
          title: "虚拟化整个模块",
          text: "开启后忽略函数名与注释筛选，保留 import / export 并把其余顶层语句整体编译进 VM；此时源类型与输出格式固定为 module。",
        },
        {
          title: "源类型 / 输出格式",
          text: "module / script 决定解析模式；iife 产物在隔离函数中执行，module 产物通过 Blob 模块执行，因此保留 import / export 的代码也能运行（裸模块导入仍受浏览器限制）。",
        },
        {
          title: "回退策略",
          text: "勾选“保留原生”后，无法编译的候选会保留原实现，而不是让构建失败。",
        },
        {
          title: "压缩 / 常量池扰动",
          text: "控制字节码容器压缩与常量池布局扰动，便于观察产物体积和可复现性。",
        },
        {
          title: "内嵌运行时",
          text: "勾选后，运行时源码会被打包并前置到产物中，产物自包含，可直接复制到任意 JavaScript 运行时执行，无需安装 byteveil。",
        },
        {
          title: "大小对比",
          text: "产物面板显示编译前与编译后的 UTF-8 字节数，以及相对编译前的大小变化；对比使用最近一次编译的源码。",
        },
      ]
    : [
        {
          title: "Input",
          text: "Functions annotated with // @virtualize are virtualized. Edit the code and run again.",
        },
        {
          title: "Seed",
          text: "Controls opcode randomization; the same seed produces the same output.",
        },
        {
          title: "Function name",
          text: "When empty, @virtualize directives select targets; when set, only the named function is virtualized.",
        },
        {
          title: "Virtualize entire module",
          text: "Ignores function-name and directive selection, keeps import / export, and compiles the rest of the module body into the VM; source type and output format are fixed to module.",
        },
        {
          title: "Source type / output format",
          text: "module / script selects the parse mode; iife output runs in an isolated function while module output runs as a Blob module, so code with import / export still executes (bare module imports remain subject to browser resolution).",
        },
        {
          title: "Fallback",
          text: "With “Keep native” enabled, candidates that cannot compile keep their original implementation instead of failing.",
        },
        {
          title: "Compression / constant-pool shuffle",
          text: "Control bytecode container compression and constant-pool layout, making output size and reproducibility observable.",
        },
        {
          title: "Inline runtime",
          text: "When enabled, the runtime source is bundled and prepended to the output, making the product self-contained so it can be copied to any JavaScript runtime and run without installing byteveil.",
        },
        {
          title: "Size comparison",
          text: "The output panel shows the UTF-8 byte size before and after compilation, plus the change relative to the source; the comparison uses the source from the latest compilation.",
        },
      ],
);

const outputTabs = computed<NoteItem[]>(() =>
  zh.value
    ? [
        {
          title: "虚拟化产物",
          text: "最终生成的 JS 源码，可直接复制用于生产。",
        },
        {
          title: "IR 中间产物",
          text: "编译器生成的中间表示（IR）反汇编文本，用于查看指令级逻辑。",
        },
        {
          title: "调用栈",
          text: "运行时记录的 VM 调用栈帧，显示函数名、参数、返回值与嵌套层级，适合调试递归与闭包。",
        },
        {
          title: "原生 vs VM",
          text: "并行执行原始源码与虚拟化产物，两列对比 console 输出，验证语义是否一致。",
        },
        {
          title: "字节码",
          text: "序列化后的字节码十六进制 dump 与逻辑反汇编，用于观察物理 Opcode 与操作数。",
        },
        {
          title: "体积分解",
          text: "把产物拆成“字节码”“内嵌运行时”“包装器与源码”三段，按 UTF-8 字节计占比。运行时段是产物里真实嵌着的那段（未内嵌就没有这一栏），体积数字取自构建期统计（原始 / gzip）；折叠只影响显示，不改变统计。",
        },
      ]
    : [
        {
          title: "Virtualized output",
          text: "The final JS source, ready to copy for production use.",
        },
        {
          title: "IR (intermediate representation)",
          text: "Disassembled IR text from the compiler, for instruction-level logic inspection.",
        },
        {
          title: "Call stack",
          text: "VM call stack frames recorded at runtime, showing function names, arguments, return values, and nesting levels. Useful for debugging recursion and closures.",
        },
        {
          title: "Native vs VM",
          text: "Runs the original source and virtualized product in parallel, comparing console output side by side to verify semantic equivalence.",
        },
        {
          title: "Bytecode",
          text: "Hex dump of the serialized bytecode alongside logical disassembly, for inspecting physical opcodes and operands.",
        },
        {
          title: "Size breakdown",
          text: 'Splits the product into "bytecode", "inline runtime" and "wrapper & source", measured in UTF-8 bytes. The runtime row is the segment actually embedded in the product (absent when not inlined), and its size comes from build-time statistics (raw / gzip); folding only affects the display, not the numbers.',
        },
      ],
);
</script>

<template>
  <div class="bv-pg-showcase">
    <section class="bv-pg-hero">
      <div class="bv-pg-hero-bg" aria-hidden="true">
        <span class="bv-pg-glow glow-1" />
        <span class="bv-pg-glow glow-2" />
      </div>
      <div class="bv-pg-hero-inner">
        <span class="bv-pg-badge">
          <span class="dot" aria-hidden="true" />
          {{
            zh
              ? "浏览器本地运行 · 代码不上传"
              : "Runs in your browser · no upload"
          }}
        </span>
        <h1>{{ zh ? "在线 Playground" : "Playground" }}</h1>
        <p class="bv-pg-hero-lead">
          {{
            zh
              ? "在浏览器里编辑 JavaScript，生成虚拟化产物，并直接执行查看 console 输出。"
              : "Edit JavaScript in your browser, generate virtualized output, and run it to inspect console output."
          }}
        </p>
        <p class="bv-pg-hero-sub">
          {{
            zh
              ? "完整运行时在本地执行，严格 CSP 兼容；适合验证语义一致性与观察产物体积。"
              : "The full runtime executes locally and is strict-CSP safe; ideal for checking semantic equivalence and inspecting output size."
          }}
        </p>
        <div class="bv-pg-hero-actions">
          <a class="bv-pg-btn primary" :href="href('/guide/getting-started')">
            {{ zh ? "快速开始" : "Get Started" }}
          </a>
          <a
            class="bv-pg-btn ghost"
            href="https://github.com/axetroy/Byteveil"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
        </div>
      </div>
    </section>

    <section class="bv-pg-playground-wrap">
      <Playground />
    </section>

    <section class="bv-pg-notes">
      <div class="bv-pg-note-group">
        <h2>{{ zh ? "使用说明" : "Notes" }}</h2>
        <div class="bv-pg-note-grid">
          <article
            v-for="item in usageNotes"
            :key="item.title"
            class="bv-pg-note-card"
          >
            <h3>{{ item.title }}</h3>
            <p>{{ item.text }}</p>
          </article>
        </div>
      </div>

      <div class="bv-pg-note-group">
        <h2>{{ zh ? "产物面板子标签" : "Output panel sub-tabs" }}</h2>
        <div class="bv-pg-note-grid">
          <article
            v-for="item in outputTabs"
            :key="item.title"
            class="bv-pg-note-card"
          >
            <h3>{{ item.title }}</h3>
            <p>{{ item.text }}</p>
          </article>
        </div>
      </div>

      <div class="bv-pg-warning">
        <strong>{{ zh ? "演示环境" : "Demo environment" }}</strong>
        <p>
          {{
            zh
              ? "Playground 使用完整的单一运行时。压缩与常量池扰动可按需开启；真实项目请通过 CLI / API 或构建插件构建，由打包器解析 byteveil/runtime 入口。"
              : "The playground uses the complete single runtime. Compression and constant-pool shuffling are optional. For real projects, build through the CLI / API or the build plugins so the bundler resolves the byteveil/runtime entry."
          }}
        </p>
      </div>

      <div class="bv-pg-local">
        <h2>{{ zh ? "本地体验" : "Run locally" }}</h2>
        <pre class="bv-pg-code"><code>pnpm install
pnpm run docs:dev</code></pre>
        <p>
          {{
            zh
              ? "访问终端输出的地址即可。文档站的默认语言跟随浏览器，可在导航栏切换中英文与明暗主题。"
              : "Open the address printed by the dev server. The site follows your browser language and lets you switch between Chinese / English and light / dark themes from the navigation bar."
          }}
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.bv-pg-showcase {
  --bv-max: 1200px;
  --bv-pad: 24px;
  --bv-accent-1: #0f766e;
  --bv-accent-2: #0369a1;
  --bv-accent-3: #6d28d9;
  --bv-grad: linear-gradient(
    120deg,
    var(--bv-accent-1),
    var(--bv-accent-2) 45%,
    var(--bv-accent-3)
  );
  overflow-x: clip;
  color: var(--vp-c-text-1);
}

:global(html.dark .bv-pg-showcase) {
  --bv-accent-1: #5eead4;
  --bv-accent-2: #38bdf8;
  --bv-accent-3: #a78bfa;
}

.bv-pg-hero {
  position: relative;
  padding: 48px 0 40px;
  border-bottom: 1px solid var(--vp-c-divider);
  overflow: hidden;
}

.bv-pg-hero-bg {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.bv-pg-hero-bg::before {
  content: "";
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(var(--vp-c-divider) 1px, transparent 1px),
    linear-gradient(90deg, var(--vp-c-divider) 1px, transparent 1px);
  background-size: 56px 56px;
  opacity: 0.12;
  mask-image: radial-gradient(
    ellipse 70% 60% at 50% 0%,
    #000 15%,
    transparent 78%
  );
  -webkit-mask-image: radial-gradient(
    ellipse 70% 60% at 50% 0%,
    #000 15%,
    transparent 78%
  );
}

.bv-pg-glow {
  position: absolute;
  border-radius: 50%;
  filter: blur(60px);
  opacity: 0.08;
}

:global(html.dark .bv-pg-glow) {
  opacity: 0.12;
}

.glow-1 {
  width: 420px;
  height: 420px;
  top: -200px;
  left: -100px;
  background: #38bdf8;
}

.glow-2 {
  width: 360px;
  height: 360px;
  top: -160px;
  right: -80px;
  background: #a78bfa;
}

.bv-pg-hero-inner {
  position: relative;
  z-index: 1;
  max-width: var(--bv-max);
  margin: 0 auto;
  padding: 0 var(--bv-pad);
}

.bv-pg-badge {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 6px 13px 6px 11px;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-brand-1) 28%, var(--vp-c-divider));
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.bv-pg-badge .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #2dd4bf;
  box-shadow: 0 0 0 4px rgba(45, 212, 191, 0.18);
}

.bv-pg-hero h1 {
  margin: 20px 0 0;
  font-size: clamp(40px, 6vw, 64px);
  line-height: 1.05;
  font-weight: 800;
  letter-spacing: -0.04em;
  background: var(--bv-grad);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.bv-pg-hero-lead {
  max-width: 720px;
  margin: 16px 0 0;
  font-size: clamp(18px, 2vw, 24px);
  line-height: 1.35;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--vp-c-text-1);
}

.bv-pg-hero-sub {
  max-width: 720px;
  margin: 12px 0 0;
  font-size: 15px;
  line-height: 1.7;
  color: var(--vp-c-text-2);
}

.bv-pg-hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 24px;
}

.bv-pg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 42px;
  padding: 0 20px;
  border-radius: 12px;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none !important;
  transition:
    transform 0.2s ease,
    box-shadow 0.2s ease,
    border-color 0.2s ease,
    color 0.2s ease;
}

.bv-pg-btn.primary {
  background: linear-gradient(120deg, #14b8a6, #38bdf8 45%, #a78bfa);
  color: #08111f;
  box-shadow: 0 14px 30px -14px rgba(56, 189, 248, 0.7);
}

.bv-pg-btn.primary:hover {
  transform: translateY(-2px);
  box-shadow: 0 18px 36px -14px rgba(56, 189, 248, 0.8);
}

.bv-pg-btn.ghost {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.bv-pg-btn.ghost:hover {
  transform: translateY(-2px);
  border-color: color-mix(
    in srgb,
    var(--vp-c-brand-1) 50%,
    var(--vp-c-divider)
  );
  color: var(--vp-c-brand-1);
}

.bv-pg-playground-wrap {
  max-width: var(--bv-max);
  margin: 0 auto;
  padding: 24px var(--bv-pad) 0;
}

/* 让内嵌的 Playground 铺满容器宽度 */
.bv-pg-playground-wrap :deep(.bv-playground) {
  margin: 0;
  max-width: none;
  width: 100%;
}

.bv-pg-notes {
  max-width: var(--bv-max);
  margin: 0 auto;
  padding: 40px var(--bv-pad) 64px;
}

.bv-pg-note-group {
  margin-bottom: 36px;
}

.bv-pg-note-group h2 {
  margin: 0 0 16px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}

.bv-pg-note-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}

.bv-pg-note-card {
  padding: 14px 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}

.bv-pg-note-card h3 {
  margin: 0 0 6px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
}

.bv-pg-note-card p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.bv-pg-warning {
  margin: 0 0 36px;
  padding: 16px 18px;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-warning-1) 40%, var(--vp-c-divider));
  border-radius: 12px;
  background: color-mix(
    in srgb,
    var(--vp-c-warning-soft, var(--vp-c-bg-soft)) 60%,
    var(--vp-c-bg-soft)
  );
}

.bv-pg-warning strong {
  display: block;
  margin-bottom: 6px;
  font-size: 13.5px;
  color: var(--vp-c-warning-1);
}

.bv-pg-warning p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.bv-pg-local h2 {
  margin: 0 0 12px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}

.bv-pg-local .bv-pg-code {
  margin: 0 0 12px;
  padding: 14px 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-1);
  overflow-x: auto;
}

.bv-pg-local p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

@media (max-width: 960px) {
  .bv-pg-hero {
    padding: 36px 0 32px;
  }
  .bv-pg-note-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .bv-pg-btn {
    transition: none;
  }
}
</style>
