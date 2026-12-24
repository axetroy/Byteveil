<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useData } from "vitepress";

interface BenchResult {
  vmMs: number;
  nativeMs: number;
  slowdown: number;
  bytes: number;
}

interface BenchEntry {
  commit: string;
  date: string;
  message: string;
  results: Record<string, BenchResult>;
}

const HISTORY_URL = "../../benchmarks/history.json";

const { lang } = useData();

const history = ref<BenchEntry[]>([]);
const loading = ref(true);
const error = ref<string | null>(null);
const selectedScenario = ref<string | null>(null);
const sortDir = ref<"asc" | "desc">("desc");

const scenarioNames = ref<string[]>([]);

onMounted(async () => {
  try {
    const res = await fetch(HISTORY_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as BenchEntry[];
    history.value = data;
    if (data.length > 0) {
      const last = data[data.length - 1]!;
      scenarioNames.value = Object.keys(last.results).sort();
      selectedScenario.value = scenarioNames.value[0] ?? null;
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
});

const sortedHistory = computed(() => {
  return [...history.value].sort((a, b) => {
    const da = new Date(a.date).getTime();
    const db = new Date(b.date).getTime();
    return sortDir.value === "desc" ? db - da : da - db;
  });
});

/** 趋势图数据：按日期升序排列，包含 vmMs 用于绘制折线。 */
const chartData = computed(() => {
  if (!selectedScenario.value || history.value.length === 0) return [];
  return history.value
    .slice()
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .map((h) => ({
      date: h.date,
      commit: h.commit,
      vmMs: h.results[selectedScenario.value!]?.vmMs ?? 0,
    }));
});

/** Y 轴范围，带 10% 边距。 */
const chartBounds = computed(() => {
  const data = chartData.value;
  if (data.length === 0) return { min: 0, max: 100 };
  const values = data.map((d) => d.vmMs);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min;
  const pad = range * 0.1 || max * 0.1 || 10;
  return { min: Math.max(0, min - pad), max: max + pad };
});

/** 折线的 SVG points 字符串。 */
const chartPoints = computed(() => {
  const data = chartData.value;
  if (data.length === 0) return "";
  const bounds = chartBounds.value;
  const range = bounds.max - bounds.min || 1;
  const width = 800;
  const height = 250;
  const left = 40;
  const right = 780;
  const bottom = 250;
  const top = 30;
  const n = data.length;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const x = left + ((right - left) * i) / Math.max(n - 1, 1);
    const y = bottom - ((data[i]!.vmMs - bounds.min) / range) * (bottom - top);
    pts.push(`${x},${y}`);
  }
  return pts.join(" ");
});

/** X 轴标签：最多显示 8 个，均匀采样。 */
const chartXLabels = computed(() => {
  const data = chartData.value;
  if (data.length === 0) return [];
  const maxLabels = 8;
  const labels: Array<{ commit: string; index: number }> = [];
  const step = Math.max(1, Math.floor((data.length - 1) / (maxLabels - 1)));
  for (let i = 0; i < data.length; i += step) {
    labels.push({ commit: data[i]!.commit, index: i });
  }
  // 确保最后一个点也显示
  if (labels[labels.length - 1]!.index !== data.length - 1) {
    labels.push({ commit: data[data.length - 1]!.commit, index: data.length - 1 });
  }
  return labels;
});

/** 第 i 个点的 X 坐标。 */
function chartX(i: number): number {
  const data = chartData.value;
  if (data.length === 0) return 0;
  const width = 800;
  const left = 40;
  const right = 780;
  return left + ((right - left) * i) / Math.max(data.length - 1, 1);
}

/** 给定 vmMs 的 Y 坐标。 */
function chartY(vm: number): number {
  const bounds = chartBounds.value;
  const range = bounds.max - bounds.min || 1;
  const height = 250;
  const bottom = 250;
  const top = 30;
  return bottom - ((vm - bounds.min) / range) * (bottom - top);
}

/** Y 轴刻度标签（5 个）。 */
const yAxisLabels = computed(() => {
  const bounds = chartBounds.value;
  const labels: number[] = [];
  for (let n = 0; n <= 4; n++) {
    labels.push(bounds.min + ((bounds.max - bounds.min) * n) / 4);
  }
  return labels;
});

function getEntryResult(entry: BenchEntry): BenchResult {
  if (!selectedScenario.value) {
    return { vmMs: 0, nativeMs: 0, slowdown: 0, bytes: 0 };
  }
  return entry.results[selectedScenario.value] ?? {
    vmMs: 0,
    nativeMs: 0,
    slowdown: 0,
    bytes: 0,
  };
}

const isZh = computed(() => lang.value === "zh-CN");

function t(zh: string, en: string): string {
  return isZh.value ? zh : en;
}

function formatMs(v: number): string {
  return v.toFixed(2);
}

function formatBytes(v: number): string {
  if (v < 1024) return `${v} B`;
  const kb = v / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function round0(v: number): number {
  return Math.floor(v);
}
</script>

<template>
  <div class="benchmark-page">
    <div class="benchmark-header">
      <h1>{{ t("性能基准", "Performance Benchmark") }}</h1>
      <p>{{ t("VM 执行性能随提交历史的变化趋势，最近 100 次提交。", "VM execution performance trend across recent commits, last 100 commits.") }}</p>
    </div>

    <div v-if="loading" class="benchmark-loading">
      <span>{{ t("加载中...", "Loading...") }}</span>
    </div>

    <div v-else-if="error" class="benchmark-error">
      <p>{{ t("加载基准数据失败：", "Failed to load benchmark data: ") }} {{ error }}</p>
    </div>

    <div v-else class="benchmark-content">
      <!-- 场景选择 -->
      <div class="scenario-selector">
        <label>{{ t("场景", "Scenario") }}:</label>
        <select v-model="selectedScenario">
          <option v-for="name in scenarioNames" :key="name">{{ name }}</option>
        </select>
      </div>

      <!-- 最新结果卡片 -->
      <div class="latest-card">
        <h3>{{ t("最新结果", "Latest Result") }}</h3>
        <div v-if="selectedScenario && history.length > 0" class="latest-metrics">
          <div class="metric">
            <span class="metric-label">{{ t("VM 耗时", "VM Time") }}</span>
            <span class="metric-value">{{ formatMs(getEntryResult(history[history.length - 1]!).vmMs) }} ms</span>
          </div>
          <div class="metric">
            <span class="metric-label">{{ t("原生耗时", "Native Time") }}</span>
            <span class="metric-value">{{ formatMs(getEntryResult(history[history.length - 1]!).nativeMs) }} ms</span>
          </div>
          <div class="metric">
            <span class="metric-label">{{ t("减速倍数", "Slowdown") }}</span>
            <span class="metric-value">{{ getEntryResult(history[history.length - 1]!).slowdown.toFixed(2) }}x</span>
          </div>
          <div class="metric">
            <span class="metric-label">{{ t("输出体积", "Output Size") }}</span>
            <span class="metric-value">{{ formatBytes(getEntryResult(history[history.length - 1]!).bytes) }}</span>
          </div>
        </div>
      </div>

      <!-- 趋势图表（SVG 折线图） -->
      <div class="chart-container">
        <h3>{{ t("VM 耗时趋势", "VM Time Trend") }}</h3>
        <svg
          class="trend-chart"
          viewBox="0 0 800 300"
          preserveAspectRatio="xMidYMid meet"
        >
          <defs>
            <marker
              id="arrowhead"
              markerWidth="10"
              markerHeight="7"
              refX="0"
              refY="3.5"
              orient="auto"
            >
              <polygon points="0 0, 10 3.5, 0 7" fill="#4f46e5" />
            </marker>
          </defs>
          <!-- Y 轴刻度线与标签 -->
          <g v-for="(y, n) in yAxisLabels" :key="n" class="axis-grid">
            <line
              :x1="40"
              :y1="chartY(y)"
              :x2="780"
              :y2="chartY(y)"
              stroke="#e5e7eb"
              stroke-width="1"
            />
            <text
              :x="30"
              :y="chartY(y) + 3"
              text-anchor="end"
              font-size="10"
              fill="#6b7280"
            >{{ round0(y) }}</text>
          </g>
          <!-- 折线与数据点（有数据时显示） -->
          <g v-if="chartData.length > 0">
            <polyline
              :points="chartPoints"
              fill="none"
              stroke="#4f46e5"
              stroke-width="2"
              stroke-linejoin="round"
            />
            <circle
              v-for="(pt, i) in chartData"
              :key="pt.commit"
              :cx="chartX(i)"
              :cy="chartY(pt.vmMs)"
              r="3"
              fill="#4f46e5"
              stroke="white"
              stroke-width="1.5"
            />
            <!-- X 轴提交标签（最多显示 8 个） -->
            <text
              v-for="(label, i) in chartXLabels"
              :key="label.commit"
              :x="chartX(label.index)"
              :y="280"
              text-anchor="middle"
              font-size="9"
              fill="#6b7280"
            >{{ label.commit }}</text>
          </g>
          <!-- 无数据提示 -->
          <text v-else x="400" y="150" text-anchor="middle" font-size="14" fill="#9ca3af">
            {{ t("暂无数据", "No data yet") }}
          </text>
        </svg>
      </div>

      <!-- 历史记录表格 -->
      <div class="history-table">
        <h3>{{ t("历史记录（最近 100 次提交）", "History (Last 100 Commits)") }}</h3>
        <table>
          <thead>
            <tr>
              <th @click="sortDir = sortDir === 'desc' ? 'asc' : 'desc'">
                {{ t("提交", "Commit") }}
                <span class="sort-indicator">{{ sortDir === 'desc' ? '▼' : '▲' }}</span>
              </th>
              <th>{{ t("日期", "Date") }}</th>
              <th>{{ t("提交信息", "Message") }}</th>
              <th>{{ t("VM (ms)", "VM (ms)") }}</th>
              <th>{{ t("原生 (ms)", "Native (ms)") }}</th>
              <th>{{ t("减速", "Slowdown") }}</th>
              <th>{{ t("体积 (B)", "Size (B)") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in sortedHistory.slice(0, 50)" :key="entry.commit">
              <td class="commit-cell">{{ entry.commit }}</td>
              <td>{{ new Date(entry.date).toLocaleDateString(isZh ? "zh-CN" : "en-US") }}</td>
              <td class="message-cell">{{ entry.message }}</td>
              <td>{{ formatMs(getEntryResult(entry).vmMs) }}</td>
              <td>{{ formatMs(getEntryResult(entry).nativeMs) }}</td>
              <td>{{ getEntryResult(entry).slowdown.toFixed(2) }}x</td>
              <td>{{ formatBytes(getEntryResult(entry).bytes) }}</td>
            </tr>
          </tbody>
        </table>
        <div class="history-footer">
          <span>{{ history.length }} {{ t("条记录", "records") }}</span>
          <span>{{ t("显示最新 50 条", "showing latest 50") }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.benchmark-page {
  padding: 2rem 1rem;
  max-width: 1000px;
  margin: 0 auto;
}

.benchmark-header {
  margin-bottom: 2rem;
}

.benchmark-header h1 {
  font-size: 1.75rem;
  margin: 0 0 0.5rem;
}

.benchmark-header p {
  color: var(--vp-c-text-2);
  margin: 0;
}

.benchmark-loading,
.benchmark-error {
  padding: 2rem;
  text-align: center;
  color: var(--vp-c-text-2);
}

.benchmark-error {
  color: var(--vp-c-danger);
}

.benchmark-content {
  display: flex;
  flex-direction: column;
  gap: 2rem;
}

.scenario-selector {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 1rem;
}

.scenario-selector label {
  font-weight: 500;
  color: var(--vp-c-text-2);
}

.scenario-selector select {
  padding: 0.4rem 0.8rem;
  border: 1px solid var(--vp-c-border);
  border-radius: 0.375rem;
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text);
  font-size: 0.9rem;
}

.latest-card {
  background: var(--vp-c-bg-alt);
  border: 1px solid var(--vp-c-border);
  border-radius: 0.5rem;
  padding: 1.5rem;
}

.latest-card h3 {
  margin: 0 0 1rem;
  font-size: 1.1rem;
  color: var(--vp-c-text-2);
}

.latest-metrics {
  display: flex;
  gap: 1.5rem;
  flex-wrap: wrap;
}

.metric {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.metric-label {
  font-size: 0.8rem;
  color: var(--vp-c-text-2);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.metric-value {
  font-size: 1.25rem;
  font-weight: 600;
  color: var(--vp-c-text);
  font-variant-numeric: tabular-nums;
}

.chart-container {
  background: var(--vp-c-bg-alt);
  border: 1px solid var(--vp-c-border);
  border-radius: 0.5rem;
  padding: 1.5rem;
}

.chart-container h3 {
  margin: 0 0 1rem;
  font-size: 1.1rem;
  color: var(--vp-c-text-2);
}

.trend-chart {
  width: 100%;
  height: 250px;
  overflow: visible;
  font-family: var(--vp-code-font-family);
}

.history-table {
  background: var(--vp-c-bg-alt);
  border: 1px solid var(--vp-c-border);
  border-radius: 0.5rem;
  overflow: hidden;
}

.history-table h3 {
  margin: 0;
  font-size: 1.1rem;
  color: var(--vp-c-text-2);
  padding: 1rem 1.5rem;
  border-bottom: 1px solid var(--vp-c-border);
}

.history-table table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.9rem;
}

.history-table th {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-weight: 600;
  text-align: left;
  padding: 0.75rem 1.5rem;
  cursor: pointer;
  user-select: none;
}

.history-table th:hover {
  background: var(--vp-c-hover);
}

.history-table th .sort-indicator {
  margin-left: 0.25rem;
  font-size: 0.75rem;
  opacity: 0.6;
}

.history-table td {
  padding: 0.625rem 1.5rem;
  border-bottom: 1px solid var(--vp-c-border);
  color: var(--vp-c-text-1);
}

.history-table td.commit-cell {
  font-family: var(--vp-code-font-family);
  font-size: 0.85rem;
  color: var(--vp-c-text-3);
}

.history-table td.message-cell {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-table td:nth-child(4),
.history-table td:nth-child(5),
.history-table td:nth-child(6),
.history-table td:nth-child(7) {
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.history-table tr:hover {
  background: var(--vp-c-hover);
}

.history-footer {
  padding: 0.75rem 1.5rem;
  font-size: 0.85rem;
  color: var(--vp-c-text-2);
  display: flex;
  justify-content: space-between;
  border-top: 1px solid var(--vp-c-border);
}
</style>