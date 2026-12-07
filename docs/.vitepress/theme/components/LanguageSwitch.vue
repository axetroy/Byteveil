<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";

defineProps<{ mobile?: boolean }>();

const { lang, site } = useData();

const isZh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const label = computed(() => (isZh.value ? "English" : "中文"));

/** 保留当前路径切换到另一种语言；记录选择后不再自动跳转。 */
function switchLanguage(): void {
  if (typeof window === "undefined") return;

  const base = site.value.base;
  const path = window.location.pathname;
  const relative = path.startsWith(base)
    ? path.slice(base.length)
    : path.replace(/^\//, "");
  const isEnglishPath = relative === "en" || relative.startsWith("en/");
  const rest = isEnglishPath ? relative.replace(/^en\/?/, "") : relative;
  const nextLang = isEnglishPath ? "zh" : "en";
  const target = `${base}${nextLang === "en" ? "en/" : ""}${rest}`;

  try {
    localStorage.setItem("byteveil-lang", nextLang);
  } catch {
    /* 忽略存储不可用的情况。 */
  }

  window.location.href = target + window.location.search + window.location.hash;
}
</script>

<template>
  <button
    class="bv-lang-switch"
    :class="{ 'is-mobile': mobile }"
    type="button"
    :aria-label="isZh ? 'Switch to English' : '切换到中文'"
    :title="isZh ? 'Switch to English' : '切换到中文'"
    @click="switchLanguage"
  >
    <span aria-hidden="true">🌐</span>
    {{ label }}
  </button>
</template>

<style scoped>
.bv-lang-switch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 8px;
  padding: 0 10px;
  height: 32px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: transparent;
  color: var(--vp-c-text-1);
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition:
    border-color 0.25s,
    color 0.25s;
}

.bv-lang-switch:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-lang-switch.is-mobile {
  margin: 8px 12px;
  height: 38px;
  font-size: 14px;
}
</style>
