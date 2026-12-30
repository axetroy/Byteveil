<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useData } from "vitepress";

defineProps<{ mobile?: boolean }>();

type ThemePreference = "auto" | "light" | "dark";

const APPEARANCE_KEY = "vitepress-theme-appearance";

const { lang } = useData();
const isZh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const preference = ref<ThemePreference>("auto");
const open = ref(false);
const rootEl = ref<HTMLElement | null>(null);

const options = computed(() => [
  { value: "auto" as const, label: isZh.value ? "跟随系统" : "System" },
  { value: "light" as const, label: isZh.value ? "浅色" : "Light" },
  { value: "dark" as const, label: isZh.value ? "深色" : "Dark" },
]);

const currentLabel = computed(
  () =>
    options.value.find((opt) => opt.value === preference.value)?.label ?? "",
);

function readPreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(APPEARANCE_KEY);
    if (saved === "auto" || saved === "light" || saved === "dark") return saved;
  } catch {
    /* 忽略存储不可用的情况。 */
  }
  return "auto";
}

function select(pref: ThemePreference): void {
  open.value = false;
  preference.value = pref;
  if (typeof window === "undefined") return;

  try {
    localStorage.setItem(APPEARANCE_KEY, pref);
  } catch {
    /* 忽略存储不可用的情况。 */
  }

  // 派发 storage 事件，让 VitePress 的 useDark 在同一标签页内同步主题。
  try {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: APPEARANCE_KEY,
        newValue: pref,
        storageArea: localStorage,
      }),
    );
  } catch {
    /* 忽略事件派发失败的情况。 */
  }
}

function onStorage(event: StorageEvent): void {
  if (event.key !== APPEARANCE_KEY) return;
  preference.value = readPreference();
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
  window.addEventListener("storage", onStorage);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentClick);
  document.removeEventListener("keydown", onKeydown);
  window.removeEventListener("storage", onStorage);
});
</script>

<template>
  <div
    ref="rootEl"
    class="bv-theme-dropdown"
    :class="{ 'is-mobile': mobile, 'is-open': open }"
  >
    <button
      class="bv-theme-trigger"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="isZh ? '切换主题' : 'Change theme'"
      :title="isZh ? '切换主题' : 'Change theme'"
      @click="open = !open"
    >
      <svg
        class="bv-theme-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4" />
        <path d="M12 2v2" />
        <path d="M12 20v2" />
        <path d="m4.9 4.9 1.4 1.4" />
        <path d="m17.7 17.7 1.4 1.4" />
        <path d="M2 12h2" />
        <path d="M20 12h2" />
        <path d="m6.3 17.7-1.4 1.4" />
        <path d="m19.1 4.9-1.4 1.4" />
      </svg>
      <span class="bv-theme-text">{{ currentLabel }}</span>
      <svg
        class="bv-theme-chevron"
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

    <div v-if="open" class="bv-theme-menu" role="menu">
      <button
        v-for="opt in options"
        :key="opt.value"
        class="bv-theme-option"
        :class="{ active: preference === opt.value }"
        type="button"
        role="menuitemradio"
        :aria-checked="preference === opt.value"
        @click="select(opt.value)"
      >
        <span>{{ opt.label }}</span>
        <svg
          v-if="preference === opt.value"
          class="bv-theme-check"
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
.bv-theme-dropdown {
  position: relative;
  display: inline-flex;
  margin-left: 8px;
}

.bv-theme-trigger {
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

.bv-theme-trigger:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-theme-icon {
  display: block;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
}

.bv-theme-text {
  display: inline-block;
  line-height: 1;
}

.bv-theme-chevron {
  width: 12px;
  height: 12px;
  transition: transform 0.2s;
}

.is-open .bv-theme-chevron {
  transform: rotate(180deg);
}

.bv-theme-menu {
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

.bv-theme-option {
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

.bv-theme-option:hover {
  background: var(--vp-c-bg-soft);
}

.bv-theme-option.active {
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.bv-theme-check {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
}

.bv-theme-dropdown.is-mobile {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  margin: 8px 12px;
}

.bv-theme-dropdown.is-mobile .bv-theme-trigger {
  justify-content: space-between;
  width: 100%;
  height: 38px;
  font-size: 14px;
}

.bv-theme-dropdown.is-mobile .bv-theme-menu {
  position: static;
  width: 100%;
  min-width: 0;
  margin-top: 6px;
  box-shadow: none;
}
</style>
