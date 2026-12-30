<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";

interface Step {
  title: string;
  desc: string;
}

const { lang } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));

const steps = computed<Step[]>(() =>
  zh.value
    ? [
        { title: "Acorn 解析", desc: "解析源码为 AST，保留指令注释。" },
        {
          title: "资格与作用域分析",
          desc: "筛选可虚拟化函数，解析绑定与槽位。",
        },
        { title: "栈式 IR", desc: "生成中间表示，校验并融合指令。" },
        {
          title: "字节码",
          desc: "序列化、可选压缩、Opcode 映射与常量池扰动。",
        },
        { title: "VM 运行时", desc: "栈式解释执行，按需装配特性处理器。" },
      ]
    : [
        {
          title: "Acorn parse",
          desc: "Parse source to AST and keep directive comments.",
        },
        {
          title: "Eligibility & scope",
          desc: "Select virtualizable functions, resolve bindings and slots.",
        },
        {
          title: "Stack IR",
          desc: "Build the intermediate form, validate and fuse instructions.",
        },
        {
          title: "Bytecode",
          desc: "Serialize, optionally compress, map opcodes, shuffle constants.",
        },
        {
          title: "VM runtime",
          desc: "Stack-based interpreter with feature handlers.",
        },
      ],
);
</script>

<template>
  <section class="bv-pipeline">
    <div class="bv-pipeline-inner">
      <header class="bv-section-head">
        <span class="bv-eyebrow">{{
          zh ? "编译流水线" : "Compilation pipeline"
        }}</span>
        <h2>{{ zh ? "每一步都清晰可查" : "Every stage stays inspectable" }}</h2>
        <p>
          {{
            zh
              ? "源码经过解析、分析、IR 与字节码生成，最终由栈式 VM 解释执行。"
              : "Source goes through parsing, analysis, IR and bytecode generation, then runs on a stack VM."
          }}
        </p>
      </header>

      <ol class="bv-steps">
        <li v-for="(step, index) in steps" :key="step.title" class="bv-step">
          <span class="bv-step-index">{{
            String(index + 1).padStart(2, "0")
          }}</span>
          <h3>{{ step.title }}</h3>
          <p>{{ step.desc }}</p>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.bv-pipeline {
  padding: 88px 0;
}

.bv-pipeline-inner {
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

.bv-steps {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 14px;
  margin: 44px 0 0;
  padding: 0;
  list-style: none;
  counter-reset: step;
}

.bv-step {
  position: relative;
  padding: 22px 18px 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  background: var(--vp-c-bg-soft);
  transition:
    border-color 0.25s ease,
    transform 0.25s ease;
}

.bv-step:hover {
  transform: translateY(-3px);
  border-color: color-mix(
    in srgb,
    var(--vp-c-brand-1) 40%,
    var(--vp-c-divider)
  );
}

.bv-step:not(:last-child)::after {
  content: "";
  position: absolute;
  top: 32px;
  right: -14px;
  width: 14px;
  height: 1px;
  background: linear-gradient(
    90deg,
    var(--vp-c-divider),
    color-mix(in srgb, var(--vp-c-brand-1) 55%, transparent)
  );
}

.bv-step-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 26px;
  padding: 0 8px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--vp-c-brand-1) 12%, var(--vp-c-bg));
  color: var(--vp-c-brand-1);
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.bv-step h3 {
  margin: 14px 0 0;
  font-size: 15px;
  line-height: 1.4;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.bv-step p {
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

@media (max-width: 960px) {
  .bv-pipeline {
    padding: 64px 0;
  }

  .bv-steps {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    margin-top: 32px;
  }

  .bv-step:not(:last-child)::after {
    display: none;
  }
}

@media (max-width: 560px) {
  .bv-steps {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
