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
          <a class="bv-pg-btn ghost" :href="href('/guide/supported-syntax')">
            {{ zh ? "语法支持" : "Syntax support" }}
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

      <div class="bv-pg-local">
        <h2>
          {{ zh ? "字节码文件（.byteveil）" : "Bytecode files (.byteveil)" }}
        </h2>
        <p>
          {{
            zh
              ? "编译后切到「字节码」页签，可查看元信息（大小 · 格式版本 · 函数数 · 入口）并下载产物内嵌的 .byteveil——它与产物实际运行、页签里展示的字节完全一致。页面下方的「从字节码文件运行」支持拖入或选择 .byteveil，可按需填入入口参数（JSON 数组，留空即无参数），在 VM 中调用入口函数并查看返回值与控制台输出。字节码只包含被虚拟化的函数，不含源码顶层语句；想让顶层逻辑（如示例末尾的 console.log）也随文件运行，请勾选「虚拟化整个模块」后重新编译导出。文件仅含字节码容器（不含运行时与源码补丁），全程只在浏览器本地处理，且需与当前字节码格式版本兼容。"
              : "After compiling, open the Bytecode tab to inspect metadata (size · format version · functions · entry) and download the .byteveil embedded in the product — exactly the bytes the product runs and the tab displays. The “Run from a bytecode file” section below accepts a dropped or chosen .byteveil, takes optional entry arguments (a JSON array; empty means none), calls its entry function in the VM and shows the return value and console output. Bytecode contains virtualized functions only, not top-level statements; enable “Virtualize entire module” and export again to run top-level logic (such as the console.log at the end of the example) from the file. The file contains the bytecode container only (no runtime or source patch), never leaves your browser, and must match the current bytecode format version."
          }}
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.bv-pg-showcase {
  --bv-max: 1440px;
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

.bv-pg-local + .bv-pg-local {
  margin-top: 24px;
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
