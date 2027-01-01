<script setup lang="ts">
import { computed, ref } from "vue";

type HostBindingMode = "bridge" | "off" | "error";

interface Labels {
  seed: string;
  fallback: string;
  hostBindings: string;
  functionName: string;
  functionNamePlaceholder: string;
  moduleBody: string;
  sourceType: string;
  format: string;
  compression: string;
  constantPool: string;
  inlineRuntime: string;
  example: string;
  run: string;
  running: string;
  copy: string;
  copied: string;
  reset: string;
  download: string;
  downloadBytecode: string;
  uploadBytecode: string;
  retry: string;
}

interface Emits {
  (e: "update:seed", value: number): void;
  (e: "update:functionName", value: string): void;
  (e: "update:moduleBody", value: boolean): void;
  (e: "update:selectedExample", value: string): void;
  (e: "update:sourceType", value: "module" | "script"): void;
  (e: "update:outputFormat", value: "iife" | "module" | "commonjs"): void;
  (e: "update:hostBindings", value: HostBindingMode): void;
  (e: "update:fallbackNative", value: boolean): void;
  (e: "update:compression", value: boolean): void;
  (e: "update:constantPoolShuffle", value: boolean): void;
  (e: "update:inlineRuntime", value: boolean): void;
  (e: "run"): void;
  (e: "copy"): void;
  (e: "reset"): void;
  (e: "download"): void;
  (e: "downloadBytecode"): void;
  (e: "uploadBytecode", file: File): void;
  (e: "retry"): void;
}

const props = defineProps<{
  /** 纵向布局：作为三栏 playground 的左栏时，控件竖直堆叠。 */
  vertical?: boolean;
  labels: Labels;
  seed: number;
  functionName: string;
  moduleBody: boolean;
  sourceType: "module" | "script";
  outputFormat: "iife" | "module" | "commonjs";
  fallbackNative: boolean;
  hostBindings: HostBindingMode;
  compression: boolean;
  constantPoolShuffle: boolean;
  inlineRuntime: boolean;
  busy: boolean;
  ready: boolean;
  copied: boolean;
  loadFailed: boolean;
  output: string;
  examples: { name: string; desc: string }[];
  selectedExample: string;
}>();

const emit = defineEmits<Emits>();

const bytecodeFileInput = ref<HTMLInputElement | null>(null);

const selectedExampleLabel = computed(
  () => props.examples.find((e) => e.name === props.selectedExample)?.desc,
);
</script>

<template>
  <div class="bv-pg-toolbar" :class="{ 'is-vertical': vertical }">
    <div class="bv-pg-params">
      <label class="bv-pg-field">
        <span>{{ labels.example }}</span>
        <select
          :value="selectedExample"
          @change="
            $emit(
              'update:selectedExample',
              ($event.target as HTMLSelectElement).value,
            )
          "
        >
          <option v-for="ex in examples" :key="ex.name" :value="ex.name">
            {{ ex.desc }}
          </option>
        </select>
      </label>
      <label class="bv-pg-field">
        <span>{{ labels.seed }}</span>
        <input
          :value="seed"
          type="number"
          min="0"
          step="1"
          @input="
            $emit(
              'update:seed',
              Number(($event.target as HTMLInputElement).value),
            )
          "
        />
      </label>
      <label class="bv-pg-field">
        <span>{{ labels.functionName }}</span>
        <input
          :value="functionName"
          type="text"
          :disabled="moduleBody"
          :placeholder="labels.functionNamePlaceholder"
          @input="
            $emit(
              'update:functionName',
              ($event.target as HTMLInputElement).value.trim(),
            )
          "
        />
      </label>
      <label class="bv-pg-field">
        <span>{{ labels.sourceType }}</span>
        <select
          :value="sourceType"
          :disabled="moduleBody"
          @change="
            $emit(
              'update:sourceType',
              ($event.target as HTMLSelectElement).value as 'module' | 'script',
            )
          "
        >
          <option value="module">module</option>
          <option value="script">script</option>
        </select>
      </label>
      <label class="bv-pg-field">
        <span>{{ labels.format }}</span>
        <select
          :value="outputFormat"
          :disabled="moduleBody"
          @change="
            $emit(
              'update:outputFormat',
              ($event.target as HTMLSelectElement).value as
                'iife' | 'module' | 'commonjs',
            )
          "
        >
          <option value="iife">iife</option>
          <option value="module">module</option>
          <option value="commonjs">commonjs</option>
        </select>
      </label>
      <label class="bv-pg-field">
        <span>{{ labels.hostBindings }}</span>
        <select
          :value="hostBindings"
          @change="
            $emit(
              'update:hostBindings',
              ($event.target as HTMLSelectElement).value as
                'bridge' | 'off' | 'error',
            )
          "
        >
          <option value="bridge">bridge</option>
          <option value="off">off</option>
          <option value="error">error</option>
        </select>
      </label>
      <label class="bv-pg-check">
        <input
          :checked="moduleBody"
          type="checkbox"
          @change="
            $emit(
              'update:moduleBody',
              ($event.target as HTMLInputElement).checked,
            )
          "
        />
        <span>{{ labels.moduleBody }}</span>
      </label>
      <label class="bv-pg-check">
        <input
          :checked="fallbackNative"
          type="checkbox"
          @change="
            $emit(
              'update:fallbackNative',
              ($event.target as HTMLInputElement).checked,
            )
          "
        />
        <span>{{ labels.fallback }}</span>
      </label>
      <label class="bv-pg-check">
        <input
          :checked="compression"
          type="checkbox"
          @change="
            $emit(
              'update:compression',
              ($event.target as HTMLInputElement).checked,
            )
          "
        />
        <span>{{ labels.compression }}</span>
      </label>
      <label class="bv-pg-check">
        <input
          :checked="constantPoolShuffle"
          type="checkbox"
          @change="
            $emit(
              'update:constantPoolShuffle',
              ($event.target as HTMLInputElement).checked,
            )
          "
        />
        <span>{{ labels.constantPool }}</span>
      </label>
      <label class="bv-pg-check">
        <input
          :checked="inlineRuntime"
          type="checkbox"
          @change="
            $emit(
              'update:inlineRuntime',
              ($event.target as HTMLInputElement).checked,
            )
          "
        />
        <span>{{ labels.inlineRuntime }}</span>
      </label>
    </div>
    <div class="bv-pg-actions">
      <button
        class="bv-pg-button primary"
        type="button"
        :disabled="busy || !ready"
        @click="$emit('run')"
      >
        {{ busy ? labels.running : labels.run }}
      </button>
      <button
        class="bv-pg-button"
        type="button"
        :disabled="!output"
        @click="$emit('copy')"
      >
        {{ copied ? labels.copied : labels.copy }}
      </button>
      <button
        class="bv-pg-button"
        type="button"
        :disabled="!output"
        @click="$emit('download')"
      >
        {{ labels.download }}
      </button>
      <button
        class="bv-pg-button"
        type="button"
        :disabled="busy || !ready || !output"
        @click="$emit('downloadBytecode')"
      >
        {{ labels.downloadBytecode }}
      </button>
      <label
        class="bv-pg-field"
        style="display: flex; align-items: center; gap: 6px"
      >
        <input
          type="file"
          accept=".byteveil"
          ref="bytecodeFileInput"
          @change="
            const file = ($event.target as HTMLInputElement).files?.[0];
            if (file) $emit('uploadBytecode', file);
          "
        />
        <button
          class="bv-pg-button"
          type="button"
          :disabled="busy || !ready"
          @click="
            (
              ($event.target as HTMLElement).previousElementSibling as
                HTMLInputElement | undefined
            )?.click()
          "
        >
          {{ labels.uploadBytecode }}
        </button>
      </label>
      <button class="bv-pg-button" type="button" @click="$emit('reset')">
        {{ labels.reset }}
      </button>
      <button
        v-if="loadFailed"
        class="bv-pg-button"
        type="button"
        @click="$emit('retry')"
      >
        {{ labels.retry }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.bv-pg-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 12px 20px;
  margin-bottom: 16px;
}

.bv-pg-params {
  display: flex;
  flex: 1 1 640px;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 16px;
}

.bv-pg-field,
.bv-pg-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--vp-c-text-2);
  font-size: 13px;
}

.bv-pg-field input,
.bv-pg-field select {
  width: 96px;
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
}

.bv-pg-field input[type="text"] {
  width: 140px;
}

.bv-pg-field select {
  width: auto;
  cursor: pointer;
}

.bv-pg-field input:disabled,
.bv-pg-field select:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.bv-pg-check input {
  accent-color: var(--vp-c-brand-1);
}

.bv-pg-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
}

.bv-pg-button {
  padding: 6px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 0.25s,
    color 0.25s,
    background-color 0.25s;
}

.bv-pg-button:hover:not(:disabled) {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.bv-pg-button.primary {
  border-color: transparent;
  background: var(--vp-c-brand-1);
  color: var(--vp-c-white);
}

.bv-pg-button.primary:hover:not(:disabled) {
  background: var(--vp-c-brand-2);
  color: var(--vp-c-white);
}

.bv-pg-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* 纵向布局：作为 playground 左栏时控件竖直堆叠，占满栏宽。 */
.bv-pg-toolbar.is-vertical {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  margin-bottom: 0;
}

.bv-pg-toolbar.is-vertical .bv-pg-params {
  flex-direction: column;
  align-items: stretch;
  flex: none;
}

.bv-pg-toolbar.is-vertical .bv-pg-field,
.bv-pg-toolbar.is-vertical .bv-pg-check {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 8px;
  min-width: 0;
}

.bv-pg-toolbar.is-vertical .bv-pg-field span,
.bv-pg-toolbar.is-vertical .bv-pg-check span {
  flex: 1 1 auto;
  min-width: 0;
  white-space: normal;
  word-break: break-word;
}

.bv-pg-toolbar.is-vertical .bv-pg-field input,
.bv-pg-toolbar.is-vertical .bv-pg-field select {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}

.bv-pg-toolbar.is-vertical .bv-pg-actions {
  margin-left: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
}
</style>
