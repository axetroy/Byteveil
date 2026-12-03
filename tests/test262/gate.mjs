/**
 * Test262 覆盖率门禁。
 *
 * 对比本次运行（test262-summary-es5.json）与仓库基线
 * （tests/test262/baseline/summary-es5.json），出现以下任一情况即失败：
 *   - pass 下降
 *   - mismatch / unsupported 上升
 *   - coverage 下降
 *   - total 变化（说明忽略列表或分类口径被改动，需要显式更新基线）
 *
 * 用法：
 *   node tests/test262/runner.mjs --root test262 --mode vm --es5 \
 *     --concurrency 8 --summary-out test262-summary-es5.json
 *   node tests/test262/gate.mjs test262-summary-es5.json
 *
 *   全量（不限 ES 版本）对比 summary.json：
 *   node tests/test262/runner.mjs --root test262 --mode vm \
 *     --concurrency 8 --summary-out test262-summary.json
 *   node tests/test262/gate.mjs test262-summary.json tests/test262/baseline/summary.json
 */

import { existsSync, readFileSync } from "node:fs";

const DEFAULT_BASELINE = "tests/test262/baseline/summary-es5.json";
const CURRENT = process.argv[2] ?? "test262-summary-es5.json";
// 第二个参数可指定基线文件（如全量用 summary.json）；缺省沿用 ES5 基线。
const BASELINE = process.argv[3] ?? DEFAULT_BASELINE;

if (!existsSync(CURRENT)) {
  console.error(`找不到运行结果 ${CURRENT}，请先运行 Test262。`);
  process.exit(1);
}

const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
const current = JSON.parse(readFileSync(CURRENT, "utf8"));

const pct = (v) => `${(v * 100).toFixed(2)}%`;
const keys = ["total", "pass", "mismatch", "unsupported", "skip", "ignored"];
console.log("指标        基线                 本次");
for (const k of keys) {
  console.log(
    `${k.padEnd(12)}${String(baseline[k]).padEnd(21)}${current[k]}`,
  );
}
console.log(
  `${"coverage".padEnd(12)}${pct(baseline.coverage).padEnd(21)}${pct(current.coverage)}`,
);

const failures = [];
if (current.total !== baseline.total) {
  failures.push(
    `total 变化：${baseline.total} → ${current.total}（忽略列表或分类口径被改动，请确认后更新基线）`,
  );
}
if (current.pass < baseline.pass) {
  failures.push(`pass 下降：${baseline.pass} → ${current.pass}`);
}
if (current.mismatch > baseline.mismatch) {
  failures.push(`mismatch 上升：${baseline.mismatch} → ${current.mismatch}`);
}
if (current.unsupported > baseline.unsupported) {
  failures.push(
    `unsupported 上升：${baseline.unsupported} → ${current.unsupported}`,
  );
}
if (current.coverage + 1e-9 < baseline.coverage) {
  failures.push(
    `coverage 下降：${pct(baseline.coverage)} → ${pct(current.coverage)}`,
  );
}

if (failures.length > 0) {
  console.error("\n❌ Test262 门禁未通过：");
  for (const f of failures) console.error(`   - ${f}`);
  process.exit(1);
}

console.log("\n✅ Test262 门禁通过（未低于基线）。");
