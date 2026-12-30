<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";

const props = withDefaults(
  defineProps<{
    value: string;
    zh: boolean;
    variant?: "pill" | "corner";
    prefix?: string;
  }>(),
  { variant: "corner", prefix: "" },
);

const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

/** 剪贴板不可用时退回旧式复制，保证按钮始终可用。 */
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.value);
  } catch {
    const el = document.createElement("textarea");
    el.value = props.value;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    try {
      document.execCommand("copy");
    } catch {
      /* 忽略复制失败 */
    }
    document.body.removeChild(el);
  }
  copied.value = true;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    copied.value = false;
  }, 1600);
}

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
});
</script>

<template>
  <button
    v-if="variant === 'pill'"
    class="bv-copy-pill"
    type="button"
    :title="zh ? '复制安装命令' : 'Copy install command'"
    @click="copy"
  >
    <span v-if="prefix" class="prefix" aria-hidden="true">{{ prefix }}</span>
    <code>{{ value }}</code>
    <span class="action" :class="{ done: copied }">{{
      copied ? (zh ? "已复制" : "Copied") : zh ? "复制" : "Copy"
    }}</span>
  </button>
  <button
    v-else
    class="bv-copy-corner"
    type="button"
    :aria-label="zh ? '复制代码' : 'Copy code'"
    :title="zh ? '复制代码' : 'Copy code'"
    @click="copy"
  >
    {{ copied ? (zh ? "已复制" : "Copied") : zh ? "复制" : "Copy" }}
  </button>
</template>

<style scoped>
.bv-copy-pill {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-top: 28px;
  padding: 10px 14px 10px 16px;
  max-width: 100%;
  border: 1px solid var(--bv-code-border, rgba(148, 163, 184, 0.22));
  border-radius: 12px;
  background: var(--bv-code-bg, #0b1020);
  color: #e2e8f0;
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 13.5px;
  line-height: 1.4;
  cursor: pointer;
  transition:
    border-color 0.2s,
    box-shadow 0.2s,
    transform 0.2s;
}

.bv-copy-pill:hover {
  border-color: rgba(94, 234, 212, 0.55);
  box-shadow: 0 8px 24px -12px rgba(56, 189, 248, 0.45);
  transform: translateY(-1px);
}

.bv-copy-pill .prefix {
  color: #5eead4;
  user-select: none;
}

.bv-copy-pill code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: inherit;
}

.bv-copy-pill .action {
  flex: none;
  padding-left: 10px;
  border-left: 1px solid rgba(148, 163, 184, 0.25);
  color: #94a3b8;
  font-family: var(--vp-font-family-base, sans-serif);
  font-size: 12px;
  font-weight: 600;
  transition: color 0.2s;
}

.bv-copy-pill:hover .action {
  color: #e2e8f0;
}

.bv-copy-pill .action.done {
  color: #5eead4;
}

.bv-copy-corner {
  padding: 4px 10px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 7px;
  background: transparent;
  color: #94a3b8;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition:
    color 0.2s,
    border-color 0.2s,
    background-color 0.2s;
}

.bv-copy-corner:hover {
  color: #e2e8f0;
  border-color: rgba(148, 163, 184, 0.55);
  background: rgba(148, 163, 184, 0.1);
}
</style>
