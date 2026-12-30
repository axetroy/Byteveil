<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";

interface PackageItem {
  name: string;
  badge: string;
  install: string;
  desc: string;
  accent: string;
  docLink: string;
  docLabel: string;
}

const { lang, site } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));
const prefix = computed(
  () => `${site.value.base.replace(/\/+$/, "")}${zh.value ? "" : "/en"}`,
);

const packages = computed<PackageItem[]>(() =>
  zh.value
    ? [
        {
          name: "@byteveil/core",
          badge: "核心",
          install: "pnpm add @byteveil/core",
          desc: "编译器流水线、VM 运行时与公共 API，所有虚拟化逻辑的核心。",
          accent: "#14b8a6",
          docLink: "/guide/api",
          docLabel: "编程式 API",
        },
        {
          name: "byteveil",
          badge: "主包 / CLI",
          install: "pnpm add -D byteveil",
          desc: "对外主包，包含命令行工具与公共 API 再导出。",
          accent: "#0ea5e9",
          docLink: "/guide/cli",
          docLabel: "命令行（CLI）",
        },
        {
          name: "@byteveil/plugin",
          badge: "构建插件",
          install: "pnpm add -D @byteveil/plugin",
          desc: "Vite / Rollup / Webpack 构建插件，打包时自动虚拟化标注函数。",
          accent: "#8b5cf6",
          docLink: "/guide/plugin",
          docLabel: "构建插件",
        },
      ]
    : [
        {
          name: "@byteveil/core",
          badge: "Core",
          install: "pnpm add @byteveil/core",
          desc: "Compiler pipeline, VM runtime and public API—the core of all virtualization logic.",
          accent: "#14b8a6",
          docLink: "/guide/api",
          docLabel: "Programmatic API",
        },
        {
          name: "byteveil",
          badge: "CLI package",
          install: "pnpm add -D byteveil",
          desc: "The public package with the CLI tool and public API re-exports.",
          accent: "#0ea5e9",
          docLink: "/guide/cli",
          docLabel: "Command line (CLI)",
        },
        {
          name: "@byteveil/plugin",
          badge: "Build plugin",
          install: "pnpm add -D @byteveil/plugin",
          desc: "Vite / Rollup / Webpack plugins that virtualize annotated functions at build time.",
          accent: "#8b5cf6",
          docLink: "/guide/plugin",
          docLabel: "Build plugins",
        },
      ],
);

function href(path: string): string {
  return `${prefix.value}${path}`;
}
</script>

<template>
  <section class="bv-packages">
    <div class="bv-packages-inner">
      <header class="bv-section-head">
        <span class="bv-eyebrow">{{ zh ? "构建生态" : "Ecosystem" }}</span>
        <h2>{{ zh ? "三个包，各司其职" : "Three packages, clear roles" }}</h2>
        <p>
          {{
            zh
              ? "按需安装：核心库用于深度集成，CLI 适合快速构建，插件接入现有打包流程。"
              : "Install what you need: the core library for deep integration, the CLI for quick builds, and plugins for your existing bundler."
          }}
        </p>
      </header>

      <div class="bv-package-grid">
        <article
          v-for="pkg in packages"
          :key="pkg.name"
          class="bv-package"
          :style="{ '--bv-card-accent': pkg.accent }"
        >
          <div class="bv-package-top">
            <code class="bv-package-name">{{ pkg.name }}</code>
            <span class="bv-package-badge">{{ pkg.badge }}</span>
          </div>
          <p class="bv-package-desc">{{ pkg.desc }}</p>
          <div class="bv-package-install">
            <span aria-hidden="true">$</span>
            <code>{{ pkg.install }}</code>
          </div>
          <a class="bv-package-link" :href="href(pkg.docLink)">
            {{ pkg.docLabel }}
            <span aria-hidden="true">→</span>
          </a>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bv-packages {
  padding: 88px 0;
}

.bv-packages-inner {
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

.bv-package-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 18px;
  margin-top: 44px;
}

.bv-package {
  --bv-card-accent-text: color-mix(in srgb, var(--bv-card-accent) 72%, #0f172a);
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 26px 24px 22px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 18px;
  background: var(--vp-c-bg-soft);
  overflow: hidden;
  transition:
    transform 0.25s ease,
    border-color 0.25s ease,
    box-shadow 0.25s ease;
}

.bv-package::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(
    90deg,
    transparent,
    var(--bv-card-accent),
    transparent
  );
  opacity: 0.65;
}

.bv-package:hover {
  transform: translateY(-4px);
  border-color: color-mix(
    in srgb,
    var(--bv-card-accent) 45%,
    var(--vp-c-divider)
  );
  box-shadow: 0 20px 44px -24px
    color-mix(in srgb, var(--bv-card-accent) 55%, transparent);
}

.bv-package-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bv-package-name {
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 14.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
  background: transparent !important;
  padding: 0;
}

.bv-package-badge {
  flex: none;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid
    color-mix(in srgb, var(--bv-card-accent) 40%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--bv-card-accent) 12%, transparent);
  color: var(--bv-card-accent-text);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

:global(html.dark .bv-package) {
  --bv-card-accent-text: var(--bv-card-accent);
}

.bv-package-desc {
  margin: 14px 0 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--vp-c-text-2);
}

.bv-package-install {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 18px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 12.5px;
  color: var(--vp-c-text-2);
  overflow: hidden;
}

.bv-package-install span {
  color: var(--vp-c-brand-1);
}

.bv-package-install code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: inherit;
  background: transparent !important;
  padding: 0;
}

.bv-package-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 18px;
  font-size: 13px;
  font-weight: 600;
  color: var(--bv-card-accent-text);
  text-decoration: none;
}

.bv-package-link span {
  transition: transform 0.2s ease;
}

.bv-package-link:hover span {
  transform: translateX(3px);
}

@media (max-width: 900px) {
  .bv-packages {
    padding: 64px 0;
  }

  .bv-package-grid {
    grid-template-columns: minmax(0, 1fr);
    margin-top: 32px;
  }
}
</style>
