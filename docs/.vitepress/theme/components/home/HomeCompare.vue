<script setup lang="ts">
import { computed } from "vue";
import { useData } from "vitepress";

const { lang } = useData();
const zh = computed(() => lang.value.toLowerCase().startsWith("zh"));
</script>

<template>
  <section class="bv-compare">
    <div class="bv-compare-inner">
      <header class="bv-section-head">
        <span class="bv-eyebrow">{{
          zh ? "从源码到字节码" : "Source to bytecode"
        }}</span>
        <h2>
          {{
            zh
              ? "函数体变成一次 VM 调用"
              : "The function body becomes a VM call"
          }}
        </h2>
        <p>
          {{
            zh
              ? "产物保留原函数签名，真正执行的逻辑被编译进序列化字节码，由运行时解释。"
              : "The output keeps the original function signature; the actual logic is compiled into serialized bytecode and interpreted by the runtime."
          }}
        </p>
      </header>

      <div class="bv-compare-grid">
        <div class="bv-code-panel">
          <div class="bv-code-head">
            <span class="bv-dots" aria-hidden="true"><i /><i /><i /></span>
            <span class="bv-file">checksum.js</span>
            <span class="bv-pill">{{ zh ? "原始源码" : "Source" }}</span>
          </div>
          <pre class="bv-code"><code><span class="c">// @virtualize</span>
<span class="k">function</span> <span class="f">checksum</span>(input) {
  <span class="k">let</span> hash = <span class="n">0</span>;
  <span class="k">for</span> (<span class="k">let</span> i = <span class="n">0</span>; i &lt; input.length; i++) {
    hash = (hash * <span class="n">31</span> + input.charCodeAt(i)) | <span class="n">0</span>;
  }
  <span class="k">return</span> hash &gt;&gt;&gt; <span class="n">0</span>;
}</code></pre>
        </div>

        <div class="bv-compare-arrow" aria-hidden="true">
          <span class="arrow-circle">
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
          </span>
          <span class="arrow-label">{{ zh ? "编译" : "Compile" }}</span>
        </div>

        <div class="bv-code-panel is-output">
          <div class="bv-code-head">
            <span class="bv-dots" aria-hidden="true"><i /><i /><i /></span>
            <span class="bv-file">protected.js</span>
            <span class="bv-pill is-brand">{{
              zh ? "虚拟化产物" : "Output"
            }}</span>
          </div>
          <pre
            class="bv-code"
          ><code><span class="k">import</span> { <span class="f">createRuntime</span> } <span class="k">from</span> <span class="s">"byteveil/runtime"</span>;
<span class="k">var</span> __byteveil = <span class="f">createRuntime</span>(<span class="s">"QlZC…"</span>);

<span class="k">function</span> <span class="f">checksum</span>(input) {
  <span class="k">return</span> __byteveil.<span class="f">call</span>(<span class="n">0</span>, Array.prototype.slice.call(arguments), <span class="k">this</span>);
}</code></pre>
          <div class="bv-code-foot">
            <span class="bv-hex">01 2A 00 3F · B8 04 12 7C · E1 90 00 5D</span>
          </div>
        </div>
      </div>

      <ul class="bv-compare-points">
        <li>
          {{
            zh
              ? "函数体替换为对 VM 的调用"
              : "Function body replaced with a VM call"
          }}
        </li>
        <li>
          {{
            zh
              ? "逻辑封装在序列化字节码中"
              : "Logic sealed in serialized bytecode"
          }}
        </li>
        <li>
          {{ zh ? "不依赖 eval / new Function" : "No eval / new Function" }}
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.bv-compare {
  padding: 88px 0;
  border-top: 1px solid var(--vp-c-divider);
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.bv-compare-inner {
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

.bv-compare-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 18px;
  align-items: center;
  margin-top: 44px;
}

.bv-code-panel {
  border: 1px solid var(--bv-code-border, rgba(148, 163, 184, 0.2));
  border-radius: 16px;
  background: var(--bv-code-bg, #0b1020);
  overflow: hidden;
  box-shadow: 0 24px 60px -36px rgba(2, 6, 23, 0.75);
}

.bv-code-panel.is-output {
  border-color: color-mix(in srgb, #38bdf8 45%, rgba(148, 163, 184, 0.2));
  box-shadow:
    0 24px 60px -36px rgba(2, 6, 23, 0.75),
    0 0 0 1px rgba(56, 189, 248, 0.12) inset;
}

.bv-code-head {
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

.bv-pill {
  margin-left: auto;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.bv-pill.is-brand {
  border-color: rgba(94, 234, 212, 0.45);
  background: rgba(94, 234, 212, 0.1);
  color: #5eead4;
}

.bv-code {
  margin: 0;
  padding: 20px 22px;
  background: transparent !important;
  overflow-x: auto;
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 13px;
  line-height: 1.8;
  color: #e2e8f0;
}

.bv-code code {
  font-family: inherit;
  white-space: pre;
}

.bv-code .c {
  color: #64748b;
}

.bv-code .k {
  color: #c084fc;
}

.bv-code .f {
  color: #38bdf8;
}

.bv-code .n {
  color: #fbbf24;
}

.bv-code .s {
  color: #5eead4;
}

.bv-code-foot {
  padding: 10px 18px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(148, 163, 184, 0.05);
}

.bv-hex {
  font-family: var(--vp-code-font-family, ui-monospace, monospace);
  font-size: 11.5px;
  letter-spacing: 0.06em;
  color: #64748b;
  white-space: nowrap;
}

.bv-compare-arrow {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.arrow-circle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  border: 1px solid
    color-mix(in srgb, var(--vp-c-brand-1) 35%, var(--vp-c-divider));
  background: var(--vp-c-bg);
  color: var(--vp-c-brand-1);
}

.arrow-circle svg {
  width: 18px;
  height: 18px;
}

.arrow-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vp-c-text-3);
  letter-spacing: 0.04em;
}

.bv-compare-points {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px 28px;
  margin: 30px 0 0;
  padding: 0;
  list-style: none;
}

.bv-compare-points li {
  position: relative;
  padding-left: 18px;
  font-size: 13.5px;
  color: var(--vp-c-text-2);
}

.bv-compare-points li::before {
  content: "";
  position: absolute;
  left: 0;
  top: 50%;
  width: 7px;
  height: 7px;
  margin-top: -3.5px;
  border-radius: 50%;
  background: var(
    --bv-grad,
    linear-gradient(120deg, #14b8a6, #38bdf8, #a78bfa)
  );
}

@media (max-width: 900px) {
  .bv-compare {
    padding: 64px 0;
  }

  .bv-compare-grid {
    grid-template-columns: minmax(0, 1fr);
    margin-top: 32px;
  }

  .bv-compare-arrow {
    flex-direction: row;
    justify-content: center;
    padding: 2px 0;
  }

  .arrow-circle {
    transform: rotate(90deg);
  }
}
</style>
