<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useData } from "vitepress";

defineProps<{ mobile?: boolean }>();

type LangPreference = "system" | "zh" | "en";

const { lang, site } = useData();
const isZh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const preference = ref<LangPreference>("system");
const open = ref(false);
const rootEl = ref<HTMLElement | null>(null);

const options = computed(() => [
  { value: "system" as const, label: isZh.value ? "跟随系统" : "System" },
  { value: "zh" as const, label: "简体中文" },
  { value: "en" as const, label: "English" },
]);

const currentLabel = computed(
  () =>
    options.value.find((opt) => opt.value === preference.value)?.label ?? "",
);

function readPreference(): LangPreference {
  try {
    const saved = localStorage.getItem("byteveil-lang");
    if (saved === "zh" || saved === "en" || saved === "system") return saved;
  } catch {
    /* 忽略存储不可用的情况。 */
  }
  return "system";
}

/** 按系统语言决定中英文，供「跟随系统」使用。 */
function systemPrefersEnglish(): boolean {
  const languages =
    navigator.languages && navigator.languages.length
      ? navigator.languages
      : [navigator.language || "zh"];
  return !String(languages[0] || "zh")
    .toLowerCase()
    .startsWith("zh");
}

/** 保留当前路径与查询参数，计算目标语言的完整地址。 */
function buildTarget(pref: LangPreference): string {
  const base = site.value.base;
  const path = window.location.pathname;
  const relative = path.startsWith(base)
    ? path.slice(base.length)
    : path.replace(/^\//, "");
  const isEnglishPath = relative === "en" || relative.startsWith("en/");
  const rest = isEnglishPath ? relative.replace(/^en\/?/, "") : relative;
  const targetEn =
    pref === "en" ? true : pref === "zh" ? false : systemPrefersEnglish();
  return `${base}${targetEn ? "en/" : ""}${rest}`;
}

function select(pref: LangPreference): void {
  open.value = false;
  preference.value = pref;
  if (typeof window === "undefined") return;

  try {
    localStorage.setItem("byteveil-lang", pref);
  } catch {
    /* 忽略存储不可用的情况。 */
  }

  const target =
    buildTarget(pref) + window.location.search + window.location.hash;
  const current =
    window.location.pathname + window.location.search + window.location.hash;
  if (target !== current) window.location.href = target;
}

function onDocumentClick(event: MouseEvent): void {
  if (rootEl.value && !rootEl.value.contains(event.target as Node)) {
    open.value = false;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") open.value = false;
}

onMounted(() => {
  preference.value = readPreference();
  document.addEventListener("pointerdown", onDocumentClick);
  document.addEventListener("keydown", onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentClick);
  document.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div
    ref="rootEl"
    class="bv-lang-dropdown"
    :class="{ 'is-mobile': mobile, 'is-open': open }"
  >
    <button
      class="bv-lang-trigger"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="isZh ? '切换语言' : 'Change language'"
      :title="isZh ? '切换语言' : 'Change language'"
      @click="open = !open"
    >
      <svg
        class="bv-lang-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m5 8 6 6" />
        <path d="m4 14 6-6 2-3" />
        <path d="M2 5h12" />
        <path d="M7 2h1" />
        <path d="m22 22-5-10-5 10" />
        <path d="M14 18h6" />
      </svg>
      <span class="bv-lang-text">{{ currentLabel }}</span>
      <svg
        class="bv-lang-chevron"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>

    <div v-if="open" class="bv-lang-menu" role="menu">
      <button
        v-for="opt in options"
        :key="opt.value"
        class="bv-lang-option"
        :class="{ active: preference === opt.value }"
        type="button"
        role="menuitemradio"
        :aria-checked="preference === opt.value"
        @click="select(opt.value)"
      >
        <span>{{ opt.label }}</span>
        <svg
          v-if="preference === opt.value"
          class="bv-lang-check"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M5 12l5 5L20 7" />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.bv-lang-dropdown {
  position: relative;
  display: inline-flex;
  margin-left: 8px;
}

.bv-lang-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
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

.bv-lang-trigger:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-lang-icon {
  display: block;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
}

.bv-lang-text {
  display: inline-block;
  line-height: 1;
}

.bv-lang-chevron {
  width: 12px;
  height: 12px;
  transition: transform 0.2s;
}

.is-open .bv-lang-chevron {
  transform: rotate(180deg);
}

.bv-lang-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 150px;
  padding: 4px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-elv, var(--vp-c-bg));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}

.bv-lang-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--vp-c-text-1);
  font-size: 13px;
  line-height: 1.4;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.bv-lang-option:hover {
  background: var(--vp-c-bg-soft);
}

.bv-lang-option.active {
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.bv-lang-check {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
}

.bv-lang-dropdown.is-mobile {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  margin: 8px 12px;
}

.bv-lang-dropdown.is-mobile .bv-lang-trigger {
  justify-content: space-between;
  width: 100%;
  height: 38px;
  font-size: 14px;
}

.bv-lang-dropdown.is-mobile .bv-lang-menu {
  position: static;
  width: 100%;
  min-width: 0;
  margin-top: 6px;
  box-shadow: none;
}
</style>
