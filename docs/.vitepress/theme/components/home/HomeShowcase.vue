<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";
import HomeFeatures from "./HomeFeatures.vue";
import HomeCompare from "./HomeCompare.vue";
import HomePipeline from "./HomePipeline.vue";
import HomeQuickStart from "./HomeQuickStart.vue";
import HomePackages from "./HomePackages.vue";
import HomeCopyButton from "./HomeCopyButton.vue";

const GITHUB_URL = "https://github.com/axetroy/Byteveil";

interface Tok {
  c: string;
  t: string;
}

/** 逐 token 渲染演示代码，避免模板压缩空白时吞掉关键字之间的空格。 */
const outLines: Tok[][] = [
  [
    { c: "k", t: "var" },
    { c: "p", t: " __byteveil = " },
    { c: "f", t: "createRuntime" },
    { c: "p", t: "(" },
    { c: "s", t: '"QlZC…"' },
    { c: "p", t: ");" },
  ],
  [],
  [
    { c: "k", t: "function" },
    { c: "p", t: " checksum(input) {" },
  ],
  [
    { c: "p", t: "  " },
    { c: "k", t: "return" },
    { c: "p", t: " __byteveil." },
    { c: "f", t: "call" },
    { c: "p", t: "(0, Array.prototype.slice.call(arguments), this);" },
  ],
  [{ c: "p", t: "}" }],
];

const { lang, site } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));
const prefix = computed(
  () => `${site.value.base.replace(/\/+$/, "")}${zh.value ? "" : "/en"}`,
);

function href(path: string): string {
  return `${prefix.value}${path}`;
}

const stats = computed(() =>
  zh.value
    ? [
        { value: "21,220", label: "Test262 通过（21,220 / 21,220）" },
        { value: "0", label: "动态代码执行（严格 CSP 兼容）" },
        { value: "3", label: "构建工具集成：Vite / Rollup / Webpack" },
      ]
    : [
        { value: "21,220", label: "Test262 passing (21,220 / 21,220)" },
        { value: "0", label: "Dynamic code execution (strict CSP safe)" },
        { value: "3", label: "Bundler integrations: Vite / Rollup / Webpack" },
      ],
);

const quickLinks = computed(() =>
  zh.value
    ? [
        { label: "语法支持", path: "/guide/supported-syntax" },
        { label: "名词解释", path: "/guide/glossary" },
        { label: "常见问题", path: "/guide/faq" },
        { label: "性能基准", path: "/guide/benchmark" },
        { label: "架构概览", path: "/guide/architecture" },
      ]
    : [
        { label: "Syntax support", path: "/guide/supported-syntax" },
        { label: "Glossary", path: "/guide/glossary" },
        { label: "FAQ", path: "/guide/faq" },
        { label: "Benchmark", path: "/guide/benchmark" },
        { label: "Architecture", path: "/guide/architecture" },
      ],
);
</script>

<template>
  <div class="bv-home">
    <section class="bv-hero">
      <div class="bv-hero-bg" aria-hidden="true">
        <span class="bv-glow glow-1" />
        <span class="bv-glow glow-2" />
        <span class="bv-glow glow-3" />
      </div>

      <div class="bv-hero-inner">
        <div class="bv-hero-copy">
          <span class="bv-badge">
            <span class="dot" aria-hidden="true" />
            {{
              zh
                ? "JavaScript 字节码虚拟化引擎"
                : "JavaScript bytecode virtualization engine"
            }}
          </span>
          <h1>Byteveil</h1>
          <p class="bv-hero-lead">
            {{
              zh
                ? "把核心逻辑编译成字节码，在自包含的栈式 VM 中运行。"
                : "Compile core logic into bytecode and run it in a self-contained stack VM."
            }}
          </p>
          <p class="bv-hero-sub">
            {{
              zh
                ? "对受限的 JavaScript 函数做虚拟化与混淆，提高静态分析成本，同时保持原生语义与严格 CSP 兼容。"
                : "Virtualize and obfuscate constrained JavaScript functions to raise the cost of static analysis, while keeping native semantics and strict CSP compatibility."
            }}
          </p>

          <div class="bv-hero-actions">
            <a class="bv-btn primary" :href="href('/guide/getting-started')">
              {{ zh ? "快速开始" : "Get Started" }}
            </a>
            <a class="bv-btn ghost" :href="href('/playground')">
              {{ zh ? "在线 Playground" : "Open Playground" }}
            </a>
            <a
              class="bv-btn ghost"
              :href="GITHUB_URL"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
          </div>

          <HomeCopyButton
            :value="'pnpm add -D byteveil'"
            prefix="$"
            :zh="zh"
            variant="pill"
          />
        </div>

        <div class="bv-hero-visual" aria-hidden="true">
          <div class="bv-visual-card">
            <div class="bv-visual-head">
              <span class="bv-dots"><i /><i /><i /></span>
              <span class="bv-file">checksum.js</span>
              <span class="bv-tag">@virtualize</span>
            </div>
            <pre
              class="bv-visual-code"
            ><code><span class="c">// @virtualize</span>
<span class="k">function</span> <span class="f">checksum</span>(input) {
  <span class="k">let</span> hash = <span class="n">0</span>;
  <span class="k">for</span> (<span class="k">let</span> i = <span class="n">0</span>; i &lt; input.length; i++) {
    hash = (hash * <span class="n">31</span> + input.charCodeAt(i)) | <span class="n">0</span>;
  }
  <span class="k">return</span> hash &gt;&gt;&gt; <span class="n">0</span>;
}</code></pre>

            <div class="bv-visual-bridge">
              <span class="line" />
              <span class="label">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M5 12h14" />
                  <path d="m13 6 6 6-6 6" />
                </svg>
                {{ zh ? "Byteveil 编译" : "Byteveil compile" }}
              </span>
              <span class="line" />
            </div>

            <div class="bv-visual-out">
              <div v-for="(line, i) in outLines" :key="i" class="bv-out-line">
                <span v-for="(tok, j) in line" :key="j" :class="tok.c">{{
                  tok.t
                }}</span>
              </div>
            </div>

            <div class="bv-visual-hex">
              01 2A 00 3F · B8 04 12 7C · E1 90 00 5D · 7A 22 0C FF
            </div>
          </div>
          <span class="bv-float-chip">
            <span class="chip-dot" />
            {{ zh ? "严格 CSP 安全" : "Strict CSP safe" }}
          </span>
        </div>
      </div>

      <div class="bv-stats">
        <div v-for="stat in stats" :key="stat.label" class="bv-stat">
          <strong>{{ stat.value }}</strong>
          <span>{{ stat.label }}</span>
        </div>
      </div>
    </section>

    <HomeFeatures />
    <HomeCompare />
    <HomePipeline />
    <HomeQuickStart />
    <HomePackages />

    <section class="bv-cta">
      <div class="bv-cta-inner">
        <div class="bv-cta-panel">
          <span class="bv-cta-glow" aria-hidden="true" />
          <span class="bv-eyebrow">{{ zh ? "开始使用" : "Get started" }}</span>
          <h2>
            {{
              zh
                ? "让关键逻辑沉入字节码"
                : "Sink your critical logic into bytecode"
            }}
          </h2>
          <p>
            {{
              zh
                ? "安装、标注、构建。三步接入，现有代码结构保持不变。"
                : "Install, annotate, build. Three steps to adopt without changing your code structure."
            }}
          </p>
          <div class="bv-cta-actions">
            <a class="bv-btn primary" :href="href('/guide/getting-started')">
              {{ zh ? "快速开始" : "Get Started" }}
            </a>
            <a class="bv-btn ghost" :href="href('/playground')">
              {{ zh ? "在线 Playground" : "Open Playground" }}
            </a>
            <a
              class="bv-btn ghost"
              :href="GITHUB_URL"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
          </div>
          <nav
            class="bv-cta-links"
            :aria-label="zh ? '文档链接' : 'Documentation links'"
          >
            <a
              v-for="link in quickLinks"
              :key="link.path"
              :href="href(link.path)"
            >
              {{ link.label }}
            </a>
          </nav>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.bv-home {
  --bv-max: 1152px;
  --bv-pad: 24px;
  --bv-accent-1: #0f766e;
  --bv-accent-2: #0369a1;
  --bv-accent-3: #6d28d9;
  --bv-accent-4: #be185d;
  --bv-grad: linear-gradient(
    120deg,
    var(--bv-accent-1),
    var(--bv-accent-2) 40%,
    var(--bv-accent-3) 75%,
    var(--bv-accent-4)
  );
  --bv-code-bg: #0b1020;
  --bv-code-border: rgba(148, 163, 184, 0.2);
  overflow-x: clip;
  color: var(--vp-c-text-1);
}

:global(html.dark .bv-home) {
  --bv-accent-1: #5eead4;
  --bv-accent-2: #38bdf8;
  --bv-accent-3: #a78bfa;
  --bv-accent-4: #f472b6;
}

.bv-hero {
  position: relative;
  padding: 56px 0 56px;
  border-bottom: 1px solid var(--vp-c-divider);
  overflow: hidden;
}

.bv-hero-bg {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.bv-hero-bg::before {
  content: "";
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(var(--vp-c-divider) 1px, transparent 1px),
    linear-gradient(90deg, var(--vp-c-divider) 1px, transparent 1px);
  background-size: 56px 56px;
  opacity: 0.16;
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

.bv-glow {
  position: absolute;
  border-radius: 50%;
  filter: blur(60px);
  opacity: 0.08;
}

:global(html.dark .bv-glow) {
  opacity: 0.12;
}

.glow-1 {
  width: 520px;
  height: 520px;
  top: -240px;
  left: -120px;
  background: #38bdf8;
}

.glow-2 {
  width: 480px;
  height: 480px;
  top: -200px;
  right: -120px;
  background: #a78bfa;
}

.glow-3 {
  width: 380px;
  height: 380px;
  bottom: -280px;
  left: 38%;
  background: #f472b6;
  opacity: 0.12;
}

.bv-hero-inner {
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 56px;
  align-items: center;
  max-width: var(--bv-max);
  margin: 0 auto;
  padding: 0 var(--bv-pad);
}

.bv-badge {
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

.bv-badge .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #2dd4bf;
  box-shadow: 0 0 0 4px rgba(45, 212, 191, 0.18);
  animation: bv-pulse 2.4s ease-in-out infinite;
}

.bv-hero h1 {
  width: fit-content;
  margin: 20px 0 0;
  font-size: clamp(56px, 7.5vw, 88px);
  line-height: 1.02;
  font-weight: 800;
  letter-spacing: -0.045em;
  background: var(--bv-grad);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.bv-hero-lead {
  max-width: 560px;
  margin: 20px 0 0;
  font-size: clamp(22px, 2.4vw, 31px);
  line-height: 1.3;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}

.bv-hero-sub {
  max-width: 540px;
  margin: 16px 0 0;
  font-size: 15.5px;
  line-height: 1.75;
  color: var(--vp-c-text-2);
}

.bv-hero-actions,
.bv-cta-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 28px;
}

.bv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 44px;
  padding: 0 22px;
  border-radius: 12px;
  font-size: 14.5px;
  font-weight: 600;
  text-decoration: none !important;
  transition:
    transform 0.2s ease,
    box-shadow 0.2s ease,
    border-color 0.2s ease,
    color 0.2s ease;
}

.bv-btn.primary {
  background: linear-gradient(120deg, #14b8a6, #38bdf8 45%, #a78bfa);
  color: #08111f;
  box-shadow: 0 14px 30px -14px rgba(56, 189, 248, 0.7);
}

.bv-btn.primary:hover {
  transform: translateY(-2px);
  box-shadow: 0 18px 36px -14px rgba(56, 189, 248, 0.8);
}

.bv-btn.ghost {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.bv-btn.ghost:hover {
  transform: translateY(-2px);
  border-color: color-mix(
    in srgb,
    var(--vp-c-brand-1) 50%,
    var(--vp-c-divider)
  );
  color: var(--vp-c-brand-1);
}

/* Hero 右侧的“源码 → 字节码”演示卡片 */
.bv-hero-visual {
  position: relative;
  z-index: 1;
  min-width: 0;
}

.bv-visual-card {
  border: 1px solid var(--bv-code-border);
  border-radius: 18px;
  background: var(--bv-code-bg);
  overflow: hidden;
  box-shadow:
    0 40px 90px -40px rgba(2, 6, 23, 0.85),
    0 0 0 1px rgba(255, 255, 255, 0.03) inset;
  transform: perspective(1200px) rotateY(-4deg) rotateX(1.5deg);
  animation: bv-float 7s ease-in-out infinite;
}

.bv-visual-head {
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

.bv-tag {
  margin-left: auto;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(167, 139, 250, 0.4);
  background: rgba(167, 139, 250, 0.12);
  color: #c4b5fd;
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 11px;
  white-space: nowrap;
}

.bv-visual-code,
.bv-visual-out {
  margin: 0;
  padding: 16px 18px;
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  color: #e2e8f0;
  overflow-x: auto;
}

.bv-visual-code {
  font-size: 11.5px;
  line-height: 1.75;
}

.bv-visual-code code {
  font-family: inherit;
  white-space: pre;
}

.bv-visual-code .c {
  color: #64748b;
}

.bv-visual-code .k,
.bv-visual-out .k {
  color: #c084fc;
}

.bv-visual-code .f,
.bv-visual-out .f {
  color: #38bdf8;
}

.bv-visual-code .n,
.bv-visual-out .n {
  color: #fbbf24;
}

.bv-visual-code .s,
.bv-visual-out .s {
  color: #5eead4;
}

.bv-visual-out .p {
  color: #cbd5e1;
}

.bv-visual-bridge {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 18px;
}

.bv-visual-bridge .line {
  flex: 1;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent,
    rgba(94, 234, 212, 0.45),
    transparent
  );
}

.bv-visual-bridge .label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(94, 234, 212, 0.35);
  background: rgba(94, 234, 212, 0.08);
  color: #5eead4;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.bv-visual-bridge svg {
  width: 12px;
  height: 12px;
}

.bv-visual-out {
  padding-top: 14px;
  padding-bottom: 14px;
  font-size: 11px;
  line-height: 1.8;
  background: rgba(94, 234, 212, 0.04);
  overflow-x: hidden;
}

.bv-out-line {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.bv-visual-hex {
  padding: 10px 18px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(148, 163, 184, 0.05);
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 10.5px;
  letter-spacing: 0.06em;
  color: #64748b;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bv-float-chip {
  position: absolute;
  right: -6px;
  bottom: -14px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 8px 13px;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-brand-1) 30%, var(--vp-c-divider));
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  box-shadow: 0 14px 30px -14px rgba(2, 6, 23, 0.5);
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.bv-float-chip .chip-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #2dd4bf;
}

.bv-stats {
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  max-width: var(--bv-max);
  margin: 48px auto 0;
  padding: 0 var(--bv-pad);
}

.bv-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 18px 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
}

.bv-stat strong {
  width: fit-content;
  font-size: 26px;
  line-height: 1.2;
  font-weight: 800;
  letter-spacing: -0.02em;
  background: var(--bv-grad);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.bv-stat span {
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}

/* 底部 CTA */
.bv-cta {
  padding: 88px 0 96px;
}

.bv-cta-inner {
  max-width: var(--bv-max);
  margin: 0 auto;
  padding: 0 var(--bv-pad);
}

.bv-cta-panel {
  position: relative;
  padding: 60px 32px 50px;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-brand-1) 24%, var(--vp-c-divider));
  border-radius: 24px;
  background:
    radial-gradient(
      ellipse 55% 70% at 15% 0%,
      rgba(56, 189, 248, 0.14),
      transparent 60%
    ),
    radial-gradient(
      ellipse 55% 70% at 85% 100%,
      rgba(167, 139, 250, 0.16),
      transparent 60%
    ),
    var(--vp-c-bg-soft);
  overflow: hidden;
  text-align: center;
}

.bv-cta-glow {
  position: absolute;
  left: 50%;
  top: -1px;
  width: 60%;
  height: 1px;
  transform: translateX(-50%);
  background: linear-gradient(
    90deg,
    transparent,
    var(--bv-accent-2),
    var(--bv-accent-3),
    transparent
  );
}

.bv-eyebrow {
  display: inline-block;
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  background: var(--bv-grad);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.bv-cta-panel h2 {
  margin: 14px 0 0;
  font-size: clamp(28px, 3.6vw, 40px);
  line-height: 1.2;
  font-weight: 800;
  letter-spacing: -0.025em;
  color: var(--vp-c-text-1);
}

.bv-cta-panel > p {
  max-width: 520px;
  margin: 14px auto 0;
  font-size: 15.5px;
  line-height: 1.75;
  color: var(--vp-c-text-2);
}

.bv-cta-actions {
  justify-content: center;
}

.bv-cta-links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 22px;
  margin-top: 30px;
  padding-top: 24px;
  border-top: 1px solid var(--vp-c-divider);
}

.bv-cta-links a {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 0.2s ease;
}

.bv-cta-links a:hover {
  color: var(--vp-c-brand-1);
}

@keyframes bv-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 4px rgba(45, 212, 191, 0.18);
  }
  50% {
    box-shadow: 0 0 0 7px rgba(45, 212, 191, 0.06);
  }
}

@keyframes bv-float {
  0%,
  100% {
    transform: perspective(1200px) rotateY(-4deg) rotateX(1.5deg) translateY(0);
  }
  50% {
    transform: perspective(1200px) rotateY(-4deg) rotateX(1.5deg)
      translateY(-8px);
  }
}

@media (max-width: 960px) {
  .bv-hero {
    padding: 40px 0 44px;
  }

  .bv-hero-inner {
    grid-template-columns: minmax(0, 1fr);
    gap: 40px;
  }

  .bv-visual-card {
    transform: none;
    animation: none;
  }

  .bv-float-chip {
    right: 8px;
    bottom: -12px;
  }

  .bv-stats {
    margin-top: 36px;
  }

  .bv-cta {
    padding: 64px 0 72px;
  }

  .bv-cta-panel {
    padding: 44px 22px 36px;
  }
}

@media (max-width: 640px) {
  .bv-stats {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }

  .bv-stat {
    flex-direction: row;
    align-items: baseline;
    gap: 12px;
  }

  .bv-stat strong {
    font-size: 22px;
    flex: none;
  }

  .bv-hero-actions,
  .bv-cta-actions {
    gap: 10px;
  }

  .bv-btn {
    flex: 1 1 auto;
    padding: 0 16px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .bv-badge .dot,
  .bv-visual-card {
    animation: none;
  }

  .bv-btn,
  .bv-feature,
  .bv-step,
  .bv-package {
    transition: none;
  }
}
</style>
