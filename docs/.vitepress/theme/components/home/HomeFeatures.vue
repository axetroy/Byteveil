<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";

interface FeatureItem {
  title: string;
  details: string;
  link: string;
  accent: string;
  icon: string[];
  wide?: boolean;
}

const { lang, site } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));
const prefix = computed(
  () => `${site.value.base.replace(/\/+$/, "")}${zh.value ? "" : "/en"}`,
);

const features = computed<FeatureItem[]>(() =>
  zh.value
    ? [
        {
          title: "字节码虚拟化",
          details:
            "受限函数经作用域分析、栈式 IR 到字节码，由 VM 解释执行，而不是只把标识符改名。",
          link: "/guide/architecture",
          accent: "#14b8a6",
          wide: true,
          icon: ["M12 3 3 8l9 5 9-5-9-5Z", "m3 12 9 5 9-5", "m3 16 9 5 9-5"],
        },
        {
          title: "自包含产物",
          details:
            "默认产物只引用 byteveil/runtime 入口，也可内嵌运行时；支持 ESM 与 IIFE。",
          link: "/guide/getting-started",
          accent: "#0ea5e9",
          icon: [
            "M21 8.5v7L12 21l-9-5.5v-7L12 3l9 5.5Z",
            "M3.3 8.4 12 13.5l8.7-5.1",
            "M12 13.5V21",
          ],
        },
        {
          title: "语义优先",
          details:
            "无法证明安全的语法会被拒绝或回退原生，差分测试对比返回值、异常与副作用。",
          link: "/guide/supported-syntax",
          accent: "#8b5cf6",
          icon: [
            "M12 3 4.5 6v5.5c0 4.4 3.1 7.5 7.5 9.5 4.4-2 7.5-5.1 7.5-9.5V6L12 3Z",
            "m9 12 2.2 2.2L15.2 10",
          ],
        },
        {
          title: "可复现混淆",
          details:
            "种子化 Opcode 随机化、常量池扰动与指令融合，同一 seed 输出稳定。",
          link: "/guide/cli",
          accent: "#f59e0b",
          icon: [
            "M16 3h5v5",
            "M4 20 21 3",
            "M21 16v5h-5",
            "m15 15 6 6",
            "m4 4 5 5",
          ],
        },
        {
          title: "构建集成",
          details:
            "Vite / Rollup / Webpack 插件在构建阶段虚拟化标注函数，并注入完整运行时。",
          link: "/guide/plugin",
          accent: "#ec4899",
          icon: [
            "M9 2v6",
            "M15 2v6",
            "M6 8h12v3a6 6 0 0 1-12 0V8Z",
            "M12 17v5",
          ],
        },
        {
          title: "可观测",
          details:
            "反汇编、诊断与 usedOpcodes 统计，开发期可随时核对指令序列与语义。",
          link: "/guide/cli",
          accent: "#10b981",
          wide: true,
          icon: ["m4 17 6-6-6-6", "M12 19h8"],
        },
      ]
    : [
        {
          title: "Bytecode virtualization",
          details:
            "Constrained functions go through scope analysis and stack IR into bytecode, interpreted by a VM—not just renamed identifiers.",
          link: "/guide/architecture",
          accent: "#14b8a6",
          wide: true,
          icon: ["M12 3 3 8l9 5 9-5-9-5Z", "m3 12 9 5 9-5", "m3 16 9 5 9-5"],
        },
        {
          title: "Self-contained output",
          details:
            "The default output only references the byteveil/runtime entry; you can also inline the runtime. ESM and IIFE are supported.",
          link: "/guide/getting-started",
          accent: "#0ea5e9",
          icon: [
            "M21 8.5v7L12 21l-9-5.5v-7L12 3l9 5.5Z",
            "M3.3 8.4 12 13.5l8.7-5.1",
            "M12 13.5V21",
          ],
        },
        {
          title: "Semantics first",
          details:
            "Syntax that cannot be proven safe is rejected or kept native; differential tests compare values, exceptions and side effects.",
          link: "/guide/supported-syntax",
          accent: "#8b5cf6",
          icon: [
            "M12 3 4.5 6v5.5c0 4.4 3.1 7.5 7.5 9.5 4.4-2 7.5-5.1 7.5-9.5V6L12 3Z",
            "m9 12 2.2 2.2L15.2 10",
          ],
        },
        {
          title: "Reproducible obfuscation",
          details:
            "Seeded opcode randomization, constant-pool shuffling and instruction fusion; the same seed gives stable output.",
          link: "/guide/cli",
          accent: "#f59e0b",
          icon: [
            "M16 3h5v5",
            "M4 20 21 3",
            "M21 16v5h-5",
            "m15 15 6 6",
            "m4 4 5 5",
          ],
        },
        {
          title: "Build integrations",
          details:
            "Vite / Rollup / Webpack plugins virtualize annotated functions at build time and inject the complete runtime.",
          link: "/guide/plugin",
          accent: "#ec4899",
          icon: [
            "M9 2v6",
            "M15 2v6",
            "M6 8h12v3a6 6 0 0 1-12 0V8Z",
            "M12 17v5",
          ],
        },
        {
          title: "Observable",
          details:
            "Disassembly, diagnostics and usedOpcodes reporting make instruction sequences and semantics easy to check in development.",
          link: "/guide/cli",
          accent: "#10b981",
          wide: true,
          icon: ["m4 17 6-6-6-6", "M12 19h8"],
        },
      ],
);

function href(path: string): string {
  return `${prefix.value}${path}`;
}
</script>

<template>
  <section class="bv-features">
    <div class="bv-features-inner">
      <header class="bv-section-head">
        <span class="bv-eyebrow">{{
          zh ? "为什么选择 Byteveil" : "Why Byteveil"
        }}</span>
        <h2>{{ zh ? "为保护逻辑而设计" : "Built to protect logic" }}</h2>
        <p>
          {{
            zh
              ? "从编译到运行都围绕语义正确与可验证：每一步都可以检查，每个产物都可以复现。"
              : "From compilation to execution, semantics and verifiability come first: every step is inspectable and every output is reproducible."
          }}
        </p>
      </header>

      <div class="bv-features-grid">
        <a
          v-for="item in features"
          :key="item.title"
          class="bv-feature"
          :class="{ wide: item.wide }"
          :href="href(item.link)"
          :style="{ '--bv-card-accent': item.accent }"
        >
          <span class="bv-feature-icon" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path v-for="(d, i) in item.icon" :key="i" :d="d" />
            </svg>
          </span>
          <h3>{{ item.title }}</h3>
          <p>{{ item.details }}</p>
          <span class="bv-feature-more">
            {{ zh ? "了解更多" : "Learn more" }}
            <span aria-hidden="true">→</span>
          </span>
        </a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bv-features {
  padding: 88px 0;
}

.bv-features-inner {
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

.bv-features-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 18px;
  margin-top: 44px;
}

.bv-feature {
  --bv-card-accent-text: color-mix(in srgb, var(--bv-card-accent) 72%, #0f172a);
  position: relative;
  display: flex;
  flex-direction: column;
  grid-column: span 1;
  padding: 26px 24px 22px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 18px;
  background: var(--vp-c-bg-soft);
  overflow: hidden;
  text-decoration: none !important;
  transition:
    transform 0.25s ease,
    border-color 0.25s ease,
    box-shadow 0.25s ease;
}

.bv-feature.wide {
  grid-column: span 2;
}

.bv-feature::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent,
    var(--bv-card-accent),
    transparent
  );
  opacity: 0;
  transition: opacity 0.25s ease;
}

.bv-feature::after {
  content: "";
  position: absolute;
  top: -70px;
  right: -70px;
  width: 170px;
  height: 170px;
  border-radius: 50%;
  background: var(--bv-card-accent);
  opacity: 0.1;
  filter: blur(42px);
  transition: opacity 0.25s ease;
  pointer-events: none;
}

.bv-feature:hover {
  transform: translateY(-4px);
  border-color: color-mix(
    in srgb,
    var(--bv-card-accent) 45%,
    var(--vp-c-divider)
  );
  box-shadow: 0 20px 44px -24px
    color-mix(in srgb, var(--bv-card-accent) 60%, transparent);
}

.bv-feature:hover::before {
  opacity: 1;
}

.bv-feature:hover::after {
  opacity: 0.2;
}

.bv-feature-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--bv-card-accent) 14%, var(--vp-c-bg));
  color: var(--bv-card-accent);
}

.bv-feature-icon svg {
  width: 22px;
  height: 22px;
}

.bv-feature h3 {
  margin: 18px 0 0;
  font-size: 17px;
  line-height: 1.35;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--vp-c-text-1);
}

.bv-feature p {
  margin: 8px 0 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--vp-c-text-2);
}

.bv-feature-more {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 18px;
  padding-top: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--bv-card-accent-text);
}

:global(html.dark .bv-feature) {
  --bv-card-accent-text: var(--bv-card-accent);
}

.bv-feature-more span {
  transition: transform 0.2s ease;
}

.bv-feature:hover .bv-feature-more span {
  transform: translateX(3px);
}

@media (max-width: 960px) {
  .bv-features {
    padding: 64px 0;
  }

  .bv-features-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
    margin-top: 32px;
  }

  .bv-feature.wide {
    grid-column: span 2;
  }
}

@media (max-width: 560px) {
  .bv-feature,
  .bv-feature.wide {
    grid-column: span 2;
  }
}
</style>
