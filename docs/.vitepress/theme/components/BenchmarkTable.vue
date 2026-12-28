<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useData } from "vitepress";

interface BenchResult {
  vmMs: number;
  nativeMs: number;
  slowdown: number;
  bytes: number;
  outlier?: boolean;
}

interface BenchEntry {
  commit: string;
  date: string;
  message: string;
  protocol?: string;
  outlierCount?: number;
  results: Record<string, BenchResult>;
}

type MetricKey = "vmMs" | "slowdown" | "bytes";

interface ChartSeries {
  name: string;
  color: string;
  path: string;
}

interface ActiveValue {
  name: string;
  color: string;
  value: number;
  outlier: boolean;
}

// 历史数据由 CI 从 benchmarks/history.json 复制到 docs/benchmarks/history.json；
// 用 glob 加载，使本地尚未生成该文件时文档构建不会因静态 import 失败。
const historyModules = import.meta.glob<BenchEntry[]>(
  "../../../benchmarks/history.json",
  { eager: true, import: "default" },
);
const history = ref<BenchEntry[]>(Object.values(historyModules)[0] ?? []);

const { lang } = useData();
const isZh = computed(() => lang.value === "zh-CN");

function t(zh: string, en: string): string {
  return isZh.value ? zh : en;
}

// 默认展示 slowdown（vm/native）：CI 共享 runner 的 CPU 速度会同时放大 VM 与
// 原生耗时，用比值抵消机器波动，比绝对 vmMs 更能反映真实性能变化。
const metric = ref<MetricKey>("slowdown");
const logScale = ref(false);
const metricOptions = computed(() => [
  { key: "vmMs" as const, label: t("VM 耗时", "VM Time"), unit: "ms" },
  { key: "slowdown" as const, label: t("减速倍数", "Slowdown"), unit: "x" },
  { key: "bytes" as const, label: t("输出体积", "Output Size"), unit: "" },
]);
const activeMetric = computed(() =>
  metricOptions.value.find((m) => m.key === metric.value)!,
);

const chartSvg = ref<SVGSVGElement | null>(null);
const chartWrap = ref<HTMLDivElement | null>(null);
const chartWidth = ref(810);
let resizeObserver: ResizeObserver | undefined;
const activeIndex = ref<number | null>(null);
const pinnedIndex = ref<number | null>(null);
const focusedScenario = ref<string | null>(null);
const tooltip = ref<{ x: number; y: number } | null>(null);

onMounted(() => {
  if (!chartWrap.value || typeof ResizeObserver === "undefined") return;
  resizeObserver = new ResizeObserver(([entry]) => {
    if (entry)
      chartWidth.value = Math.max(280, Math.round(entry.contentRect.width));
  });
  resizeObserver.observe(chartWrap.value);
});
onBeforeUnmount(() => resizeObserver?.disconnect());

// 按时间升序排列，供趋势图与最新提交摘要使用。
const chronologicalHistory = computed(() =>
  [...history.value].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
  ),
);
const latestEntry = computed(() => chronologicalHistory.value.at(-1) ?? null);

const scenarioNames = computed(() => {
  const names = new Set<string>();
  for (const entry of history.value) {
    for (const name of Object.keys(entry.results)) names.add(name);
  }
  return [...names].sort();
});

/** 默认展示覆盖不同执行路径的代表性场景，避免首屏线条过密。 */
const FEATURED = [
  "arithmetic-sum",
  "object-property-access",
  "nested-loop",
  "recursive-fib",
  "closure-capture",
];
function featuredScenarios(): string[] {
  return scenarioNames.value.filter((n) => FEATURED.includes(n));
}
const selectedScenarios = ref<string[]>(
  featuredScenarios().length > 0
    ? featuredScenarios()
    : scenarioNames.value.slice(0, 5),
);

/** 颜色按场景在全量列表中的下标固定分配，勾选/取消不会串色。 */
function seriesColor(name: string): string {
  const i = scenarioNames.value.indexOf(name);
  return `var(--bv-series-${((i < 0 ? 0 : i) % 16) + 1})`;
}

function toggleScenario(name: string): void {
  const idx = selectedScenarios.value.indexOf(name);
  if (idx >= 0) selectedScenarios.value.splice(idx, 1);
  else selectedScenarios.value.push(name);
}
function selectAll(): void {
  selectedScenarios.value = [...scenarioNames.value];
}
function clearScenarios(): void {
  selectedScenarios.value = [];
}
function selectFeatured(): void {
  selectedScenarios.value = featuredScenarios();
}

/**
 * 视图尺寸跟随容器实际宽度，viewBox 与 CSS 宽度保持 1:1，
 * 避免窄屏整体缩放把坐标轴文字压到不可读。
 */
const chartLayout = computed(() => ({
  width: chartWidth.value,
  height: 280,
  left: 48,
  right: chartWidth.value - 12,
  top: 32,
  bottom: 214,
  labelY: 246,
  pillY: 234,
}));

/** 只保留至少有一个选中场景有有效数据的提交，保证 X 轴不留空档。 */
const chartCommits = computed(() =>
  chronologicalHistory.value.filter((entry) =>
    selectedScenarios.value.some((name) =>
      Number.isFinite(entry.results[name]?.[metric.value]),
    ),
  ),
);

/** 异常标记只针对耗时类指标；输出体积不受 runner 抖动影响，不应因此断线。 */
const isOutlierMetric = computed(
  () => metric.value === "vmMs" || metric.value === "slowdown",
);
const isOutlier = (result: BenchResult | undefined): boolean =>
  isOutlierMetric.value && result?.outlier === true;

/** 当前选中场景中被排除的异常点数量，供图表脚注透明展示。 */
const excludedOutliers = computed(() => {
  let count = 0;
  for (const entry of chartCommits.value) {
    for (const name of selectedScenarios.value) {
      if (isOutlier(entry.results[name])) count++;
    }
  }
  return count;
});

const allValues = computed(() => {
  const values: number[] = [];
  for (const entry of chartCommits.value) {
    for (const name of selectedScenarios.value) {
      const r = entry.results[name];
      const v = r?.[metric.value];
      // 异常采样不参与折线与 Y 轴范围，避免单点尖峰压扁整张图。
      if (v !== undefined && Number.isFinite(v) && v > 0 && !isOutlier(r)) {
        values.push(v);
      }
    }
  }
  return values;
});

/** Y 轴范围：线性留 12% 边距；对数坐标使用乘法边距并避免 0/负值。 */
const chartBounds = computed(() => {
  const values = allValues.value;
  if (values.length === 0) return { min: 0, max: 1 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (logScale.value) {
    const safeMin = Math.max(min, 1e-3);
    return { min: safeMin / 1.15, max: Math.max(max, safeMin * 1.15) };
  }
  const range = max - min;
  const pad = range > 0 ? range * 0.12 : Math.max(max * 0.1, 1);
  return { min: Math.max(0, min - pad), max: max + pad };
});

function chartX(i: number): number {
  const { left, right } = chartLayout.value;
  const n = chartCommits.value.length;
  if (n <= 1) return (left + right) / 2;
  return left + ((right - left) * i) / (n - 1);
}

function chartY(value: number): number {
  const { top, bottom } = chartLayout.value;
  const bounds = chartBounds.value;
  if (logScale.value) {
    const lo = Math.log10(Math.max(bounds.min, 1e-6));
    const hi = Math.log10(Math.max(bounds.max, 1e-6));
    const v = Math.log10(Math.max(value, 1e-6));
    return bottom - ((v - lo) / (hi - lo || 1)) * (bottom - top);
  }
  const range = bounds.max - bounds.min || 1;
  return bottom - ((value - bounds.min) / range) * (bottom - top);
}

const yTickValues = computed(() => {
  const { min, max } = chartBounds.value;
  return Array.from({ length: 5 }, (_, n) => {
    const t = n / 4;
    if (logScale.value) {
      const lo = Math.log10(Math.max(min, 1e-6));
      const hi = Math.log10(Math.max(max, 1e-6));
      return Math.pow(10, lo + (hi - lo) * t);
    }
    return min + (max - min) * t;
  });
});

/** 口径切换处：不同测量口径的数据不可连成同一条趋势线。 */
const protocolBoundaries = computed(() => {
  const data = chartCommits.value;
  const boundaries: number[] = [];
  for (let i = 1; i < data.length; i++) {
    const prev = data[i - 1]!.protocol ?? "legacy";
    const cur = data[i]!.protocol ?? "legacy";
    if (prev !== cur) boundaries.push(i);
  }
  return boundaries;
});

/** 按场景顺序生成折线，保持颜色与图例一一对应。 */
const chartSeries = computed<ChartSeries[]>(() =>
  selectedScenarios.value.map((name) => {
    const segments: string[] = [];
    let started = false;
    let prevProtocol: string | undefined;
    chartCommits.value.forEach((entry, i) => {
      const protocol = entry.protocol ?? "legacy";
      const result = entry.results[name];
      const value = result?.[metric.value];
      if (
        value === undefined ||
        !Number.isFinite(value) ||
        (logScale.value && value <= 0) ||
        isOutlier(result)
      ) {
        started = false;
        prevProtocol = protocol;
        return;
      }
      if (protocol !== prevProtocol) started = false;
      segments.push(
        `${started ? "L" : "M"}${chartX(i).toFixed(1)},${chartY(value).toFixed(1)}`,
      );
      started = true;
      prevProtocol = protocol;
    });
    return { name, color: seriesColor(name), path: segments.join(" ") };
  }),
);

/** X 轴提交标签：按绘图宽度自适应，尽量显示全部提交，装不下时均匀采样并保留首尾。 */
const chartXLabels = computed(() => {
  const data = chartCommits.value;
  if (data.length === 0) return [];
  // 7 位短哈希在 11px 等宽字体下约 48px，额外留 8px 间隙
  const { left, right } = chartLayout.value;
  const maxLabels = Math.max(2, Math.floor((right - left) / 56));
  const indices =
    data.length <= maxLabels
      ? data.map((_, index) => index)
      : Array.from({ length: maxLabels }, (_, i) =>
          Math.round((i * (data.length - 1)) / (maxLabels - 1)),
        );
  return [...new Set(indices)]
    .sort((a, b) => a - b)
    .map((index) => ({
      index,
      commit: shortCommit(data[index]!.commit),
      // 首尾标签向内对齐，避免中心对齐时被 viewBox 裁掉一半
      anchor:
        index === 0
          ? ("start" as const)
          : index === data.length - 1
            ? ("end" as const)
            : ("middle" as const),
    }));
});

/** 当前吸附提交下各选中场景的数值，按大小降序便于快速比较。 */
const activeValues = computed<ActiveValue[]>(() => {
  const entry =
    activeIndex.value === null
      ? null
      : (chartCommits.value[activeIndex.value] ?? null);
  if (!entry) return [];
  return selectedScenarios.value
    .map((name) => ({
      name,
      color: seriesColor(name),
      value: entry.results[name]?.[metric.value] ?? NaN,
      outlier: isOutlier(entry.results[name]),
    }))
    .filter((v) => Number.isFinite(v.value))
    .sort((a, b) => b.value - a.value);
});
const tooltipValues = computed(() => {
  const list = [...activeValues.value];
  if (focusedScenario.value) {
    const idx = list.findIndex((v) => v.name === focusedScenario.value);
    if (idx > 0) list.unshift(list.splice(idx, 1)[0]!);
  }
  return list;
});
const activeX = computed(() =>
  activeIndex.value === null ? 0 : chartX(activeIndex.value),
);
/** 当前 X 轴提交标签的底色位置，避免贴边时被裁切。 */
const activePillX = computed(() => {
  const { left, right } = chartLayout.value;
  return Math.min(right - 64, Math.max(left, activeX.value - 32));
});

function formatMs(v: number): string {
  return v < 1 ? v.toFixed(3) : v.toFixed(2);
}

function formatTick(v: number): string {
  if (metric.value === "bytes") return formatBytes(v);
  if (metric.value === "slowdown") return `${v.toFixed(1)}x`;
  if (v < 10) return v.toFixed(1);
  return Math.round(v).toString();
}

function formatBytes(v: number): string {
  if (v < 1024) return `${Math.round(v)} B`;
  const kb = v / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function formatMetric(value: number): string {
  if (metric.value === "bytes") return formatBytes(value);
  if (metric.value === "slowdown") return `${value.toFixed(2)}x`;
  return `${formatMs(value)} ms`;
}

function shortCommit(commit: string): string {
  return commit.length > 7 ? commit.slice(0, 7) : commit;
}

function formatDate(date: string): string {
  return new Date(date).toLocaleDateString(isZh.value ? "zh-CN" : "en-US");
}

/** 数据时间范围与「最新 / 变化」摘要，帮助用户不逐点读线也能判断趋势。 */
const trendSummary = computed(() => {
  const all = chronologicalHistory.value;
  if (all.length === 0) return null;
  const valid = (entry: BenchEntry) => {
    const values = selectedScenarios.value
      .map((name) => entry.results[name])
      .filter((r) => r && Number.isFinite(r[metric.value]) && !isOutlier(r))
      .map((r) => r![metric.value]);
    if (values.length === 0) return undefined;
    return median(values);
  };
  // 变化幅度只与「同口径内的首条」比较，避免跨测量口径得出误导性百分比。
  const latestProtocol = all[all.length - 1]!.protocol;
  let comparableStart = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.protocol !== latestProtocol) {
      comparableStart = i + 1;
      break;
    }
  }
  const first = valid(all[comparableStart]!);
  const last = valid(all[all.length - 1]!);
  const change =
    first && last && first > 0 ? ((last - first) / first) * 100 : undefined;
  return {
    range: `${formatDate(all[0]!.date)} – ${formatDate(all[all.length - 1]!.date)}`,
    latest: last,
    change,
  };
});

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

function commitUrl(commit: string): string {
  return `https://github.com/axetroy/Byteveil/commit/${encodeURIComponent(commit)}`;
}

/** 把提示框固定在视口内，右侧/底部空间不足时自动翻转。 */
function placeTooltip(clientX: number, clientY: number): void {
  const width = 260;
  const height = 240;
  const tx =
    clientX + 16 + width > window.innerWidth
      ? clientX - width - 16
      : clientX + 16;
  const ty =
    clientY + 16 + height > window.innerHeight
      ? clientY - height - 16
      : clientY + 16;
  tooltip.value = { x: Math.max(8, tx), y: Math.max(8, ty) };
}

/** 鼠标在图表任意位置移动时，吸附到水平方向最近的提交。 */
function updateActive(clientX: number, clientY: number, lock = false): void {
  const svg = chartSvg.value;
  const n = chartCommits.value.length;
  if (!svg || n === 0) return;

  const rect = svg.getBoundingClientRect();
  if (rect.width === 0) return;
  const { left, right, width } = chartLayout.value;
  const x = ((clientX - rect.left) / rect.width) * width;
  if (x < left || x > right) {
    if (!lock && pinnedIndex.value === null) hideTooltip();
    return;
  }

  const index = Math.min(
    n - 1,
    Math.max(0, Math.round(((x - left) / (right - left)) * (n - 1))),
  );
  activeIndex.value = index;
  if (lock) pinnedIndex.value = index;
  placeTooltip(clientX, clientY);
}

function onChartMove(evt: MouseEvent): void {
  // 锁定状态下不跟随鼠标覆盖，方便截图或仔细读数。
  if (pinnedIndex.value === null) updateActive(evt.clientX, evt.clientY);
}

/** 点击/轻触锁定某次提交，再次点击同一点解除锁定。 */
function onChartClick(evt: MouseEvent): void {
  const svg = chartSvg.value;
  if (!svg || chartCommits.value.length === 0) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width === 0) return;
  const { left, right, width } = chartLayout.value;
  const x = ((evt.clientX - rect.left) / rect.width) * width;
  if (x < left || x > right) return;
  const index = Math.min(
    chartCommits.value.length - 1,
    Math.max(
      0,
      Math.round(
        ((x - left) / (right - left)) * (chartCommits.value.length - 1),
      ),
    ),
  );
  if (pinnedIndex.value === index) {
    pinnedIndex.value = null;
    hideTooltip();
    return;
  }
  updateActive(evt.clientX, evt.clientY, true);
}

/** 移动端手指沿图表滑动时同样可以逐点查看；抬手后保持显示而非立刻隐藏。 */
function onChartTouch(evt: TouchEvent): void {
  const touch = evt.touches[0];
  if (touch) updateActive(touch.clientX, touch.clientY);
}

function onChartLeave(): void {
  if (pinnedIndex.value !== null) {
    activeIndex.value = pinnedIndex.value;
    return;
  }
  hideTooltip();
}

/** 键盘左右键切换提交，Esc 解除锁定。 */
function onChartKey(evt: KeyboardEvent): void {
  const n = chartCommits.value.length;
  if (n === 0) return;
  if (evt.key === "Escape") {
    pinnedIndex.value = null;
    hideTooltip();
    return;
  }
  if (evt.key !== "ArrowLeft" && evt.key !== "ArrowRight") return;
  evt.preventDefault();
  const base = activeIndex.value ?? (evt.key === "ArrowRight" ? -1 : 0);
  const next = Math.min(
    n - 1,
    Math.max(0, base + (evt.key === "ArrowRight" ? 1 : -1)),
  );
  pinnedIndex.value = next;
  activeIndex.value = next;
  const svg = chartSvg.value;
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  const scale = rect.width / chartLayout.value.width;
  placeTooltip(
    rect.left + chartX(next) * scale,
    rect.top + chartLayout.value.top * scale,
  );
}

function hideTooltip(): void {
  activeIndex.value = null;
  tooltip.value = null;
}
</script>

<template>
  <div class="benchmark-page">
    <div class="benchmark-content">
      <!-- 场景多选：勾选后即时叠加绘制 -->
      <div class="scenario-panel">
        <div class="panel-head">
          <span class="panel-title">
            {{ t("场景", "Scenarios") }}
            <em>{{ selectedScenarios.length }} / {{ scenarioNames.length }}</em>
          </span>
          <div class="panel-actions">
            <button type="button" @click="selectFeatured">
              {{ t("推荐", "Featured") }}
            </button>
            <button type="button" @click="selectAll">
              {{ t("全选", "All") }}
            </button>
            <button type="button" @click="clearScenarios">
              {{ t("清空", "Clear") }}
            </button>
          </div>
        </div>
        <div class="scenario-chips">
          <button
            v-for="name in scenarioNames"
            :key="name"
            type="button"
            class="scenario-chip"
            :class="{ active: selectedScenarios.includes(name) }"
            :aria-pressed="selectedScenarios.includes(name)"
            :style="{ '--bv-chip-color': seriesColor(name) }"
            @click="toggleScenario(name)"
            @mouseenter="focusedScenario = name"
            @mouseleave="focusedScenario = null"
          >
            <span class="chip-dot" />
            {{ name }}
          </button>
        </div>
      </div>

      <!-- 趋势图表（多序列 SVG 折线图） -->
      <div class="chart-container">
        <div class="chart-header">
          <h3>
            {{ t("趋势", "Trend") }}
            <span v-if="activeMetric.unit" class="chart-unit"
              >({{ activeMetric.unit }})</span
            >
          </h3>
          <div class="chart-controls">
            <span class="chart-hint">{{
              t(
                "悬停或点击查看明细，方向键可切换提交",
                "Hover or click to inspect; arrow keys switch commits",
              )
            }}</span>
            <label class="log-toggle">
              <input v-model="logScale" type="checkbox" />
              {{ t("对数轴", "Log scale") }}
            </label>
            <div
              class="metric-tabs"
              role="tablist"
              :aria-label="t('指标', 'Metric')"
            >
              <button
                v-for="opt in metricOptions"
                :key="opt.key"
                type="button"
                role="tab"
                class="metric-tab"
                :class="{ active: metric === opt.key }"
                :aria-selected="metric === opt.key"
                aria-controls="benchmark-chart"
                @click="metric = opt.key"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="trendSummary" class="chart-summary">
          <span>{{ trendSummary.range }}</span>
          <span v-if="trendSummary.latest !== undefined">
            {{ t("最新", "Latest") }}
            <strong>{{ formatMetric(trendSummary.latest) }}</strong>
            <template v-if="trendSummary.change !== undefined">
              · {{ t("较同口径起点", "vs protocol start") }}
              <strong
                :class="{
                  'summary-better': trendSummary.change < 0,
                  'summary-worse': trendSummary.change > 0,
                }"
                >{{ trendSummary.change > 0 ? "+" : ""
                }}{{ trendSummary.change.toFixed(1) }}%</strong
              >
            </template>
          </span>
        </div>

        <div ref="chartWrap" class="chart-wrap">
          <svg
            id="benchmark-chart"
            ref="chartSvg"
            class="trend-chart"
            :viewBox="`0 0 ${chartLayout.width} ${chartLayout.height}`"
            preserveAspectRatio="xMidYMid meet"
            tabindex="0"
            role="img"
            :aria-label="
              t(
                '性能基准趋势图，使用左右方向键切换提交，Esc 清除选中',
                'Performance benchmark trend chart; use Left/Right arrows to switch commits, Esc to clear selection',
              )
            "
            @mousemove="onChartMove"
            @mouseleave="onChartLeave"
            @click="onChartClick"
            @keydown="onChartKey"
            @touchstart.passive="onChartTouch"
            @touchmove.passive="onChartTouch"
          >
            <!-- Y 轴刻度线与标签 -->
            <g v-for="(y, n) in yTickValues" :key="n">
              <line
                class="chart-grid"
                :x1="chartLayout.left"
                :y1="chartY(y)"
                :x2="chartLayout.right"
                :y2="chartY(y)"
              />
              <text
                class="chart-axis-label"
                :x="chartLayout.left - 8"
                :y="chartY(y) + 3"
                text-anchor="end"
              >
                {{ formatTick(y) }}
              </text>
            </g>

            <g v-if="chartSeries.length > 0">
              <!-- 口径切换分界线：两侧测量方式不同，折线在此断开 -->
              <g v-for="i in protocolBoundaries" :key="'proto-' + i">
                <line
                  class="chart-protocol-line"
                  :x1="chartX(i)"
                  :y1="chartLayout.top"
                  :x2="chartX(i)"
                  :y2="chartLayout.bottom"
                />
                <text
                  class="chart-protocol-label"
                  :x="chartX(i) + 4"
                  :y="chartLayout.top + 10"
                >
                  {{ t("口径切换", "Protocol change") }}
                </text>
              </g>

              <!-- 各场景折线 -->
              <path
                v-for="series in chartSeries"
                :key="series.name"
                class="chart-line"
                :class="{
                  focused: focusedScenario === series.name,
                  dimmed: focusedScenario && focusedScenario !== series.name,
                  dense: selectedScenarios.length > 10 && !focusedScenario,
                }"
                :d="series.path"
                :stroke="series.color"
              />

              <!-- 吸附准星与当前提交下各场景的数据点 -->
              <g v-if="activeIndex !== null">
                <line
                  class="chart-crosshair"
                  :x1="activeX"
                  :y1="chartLayout.top"
                  :x2="activeX"
                  :y2="chartLayout.bottom"
                />
                <circle
                  v-for="v in activeValues"
                  :key="'dot-' + v.name"
                  class="chart-active-dot"
                  :class="{ focused: focusedScenario === v.name }"
                  :cx="activeX"
                  :cy="chartY(v.value)"
                  :r="focusedScenario === v.name ? 5.5 : 3.5"
                  :fill="v.color"
                />
              </g>

              <!-- X 轴提交标签：按可用宽度均匀采样，点击可跳转对应提交 -->
              <a
                v-for="label in chartXLabels"
                :key="label.index"
                :href="commitUrl(chartCommits[label.index]!.commit)"
                target="_blank"
                rel="noopener noreferrer"
                :title="`${chartCommits[label.index]!.commit} · ${formatDate(chartCommits[label.index]!.date)} · ${chartCommits[label.index]!.message}`"
              >
                <text
                  class="chart-axis-label chart-axis-link"
                  :x="chartX(label.index)"
                  :y="chartLayout.labelY"
                  :text-anchor="label.anchor"
                >
                  {{ label.commit }}
                </text>
              </a>
              <!-- 当前吸附点的提交标签，带底色避免与采样标签重叠 -->
              <g v-if="activeIndex !== null && chartCommits[activeIndex]">
                <rect
                  class="chart-active-pill"
                  :x="activePillX"
                  :y="chartLayout.pillY"
                  width="64"
                  height="16"
                  rx="4"
                />
                <text
                  class="chart-active-label"
                  :x="activePillX + 32"
                  :y="chartLayout.pillY + 11"
                  text-anchor="middle"
                >
                  {{ shortCommit(chartCommits[activeIndex]!.commit) }}
                </text>
              </g>
            </g>
            <text
              v-else
              class="chart-empty"
              :x="chartLayout.width / 2"
              :y="chartLayout.height / 2"
              text-anchor="middle"
            >
              {{
                scenarioNames.length === 0
                  ? t("暂无数据", "No data yet")
                  : t("请选择至少一个场景", "Select at least one scenario")
              }}
            </text>
          </svg>
        </div>

        <div class="chart-footer">
          <span v-if="latestEntry">
            {{ t("最新提交", "Latest") }}
            <a
              :href="commitUrl(latestEntry.commit)"
              target="_blank"
              rel="noopener noreferrer"
              class="commit-link"
              >{{ shortCommit(latestEntry.commit) }}</a
            >
            · {{ formatDate(latestEntry.date) }} · {{ latestEntry.message }}
          </span>
          <span>{{
            t(
              `已排除 ${excludedOutliers} 个异常采样（悬停仍可见原值）；口径切换处不连线`,
              `${excludedOutliers} outlier(s) omitted from lines (hover for raw values); lines break at protocol changes`,
            )
          }}</span>
          <span>{{ history.length }} {{ t("条记录", "records") }}</span>
        </div>
      </div>

      <!-- Tooltip（汇总当前提交下所有选中场景的数值） -->
      <div
        v-if="tooltip && activeIndex !== null && chartCommits[activeIndex]"
        class="benchmark-tooltip"
        :style="{ left: tooltip.x + 'px', top: tooltip.y + 'px' }"
      >
        <div class="tooltip-commit">
          {{ shortCommit(chartCommits[activeIndex]!.commit) }}
        </div>
        <div class="tooltip-date">
          {{ formatDate(chartCommits[activeIndex]!.date) }} ·
          {{ chartCommits[activeIndex]!.message }}
        </div>
        <div v-if="pinnedIndex !== null" class="tooltip-pin">
          {{
            t(
              "已锁定：再次点击或按 Esc 取消",
              "Pinned: click again or press Esc to unlock",
            )
          }}
        </div>
        <div
          v-for="v in tooltipValues.slice(0, 8)"
          :key="v.name"
          class="tooltip-row"
          :class="{ focused: focusedScenario === v.name }"
        >
          <span class="tooltip-name">
            <span class="row-dot" :style="{ background: v.color }" />
            {{ v.name }}
          </span>
          <span class="tooltip-value">
            {{ formatMetric(v.value) }}
            <em v-if="v.outlier" class="tooltip-outlier">{{
              t("异常", "outlier")
            }}</em>
          </span>
        </div>
        <div v-if="tooltipValues.length > 8" class="tooltip-more">
          {{
            t(
              `其余 ${tooltipValues.length - 8} 个场景已按数值排序省略`,
              `${tooltipValues.length - 8} more scenarios omitted`,
            )
          }}
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.benchmark-page {
  /* 16 色序列色板：全选 38 个场景时仍能尽量区分相邻折线 */
  --bv-series-1: #4f46e5;
  --bv-series-2: #0284c7;
  --bv-series-3: #059669;
  --bv-series-4: #d97706;
  --bv-series-5: #dc2626;
  --bv-series-6: #7c3aed;
  --bv-series-7: #0891b2;
  --bv-series-8: #db2777;
  --bv-series-9: #65a30d;
  --bv-series-10: #ea580c;
  --bv-series-11: #0d9488;
  --bv-series-12: #e11d48;
  --bv-series-13: #2563eb;
  --bv-series-14: #9333ea;
  --bv-series-15: #ca8a04;
  --bv-series-16: #15803d;
  --bv-warning: #b45309;
  padding: 2rem 1rem;
  max-width: 1000px;
  margin: 0 auto;
}

html.dark .benchmark-page {
  --bv-series-1: #818cf8;
  --bv-series-2: #38bdf8;
  --bv-series-3: #34d399;
  --bv-series-4: #fbbf24;
  --bv-series-5: #f87171;
  --bv-series-6: #a78bfa;
  --bv-series-7: #22d3ee;
  --bv-series-8: #f472b6;
  --bv-series-9: #a3e635;
  --bv-series-10: #fb923c;
  --bv-series-11: #2dd4bf;
  --bv-series-12: #fb7185;
  --bv-series-13: #60a5fa;
  --bv-series-14: #c084fc;
  --bv-series-15: #facc15;
  --bv-series-16: #4ade80;
  --bv-warning: #fbbf24;
}

.benchmark-content {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.scenario-panel,
.chart-container {
  background: var(--vp-c-bg-alt);
  border: 1px solid var(--vp-c-border);
  border-radius: 0.5rem;
}

.scenario-panel {
  padding: 1rem 1.25rem;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}

.panel-title {
  font-weight: 600;
  color: var(--vp-c-text-2);
  font-size: 0.9rem;
}

.panel-title em {
  font-style: normal;
  font-weight: 400;
  color: var(--vp-c-text-3);
  margin-left: 0.4rem;
  font-variant-numeric: tabular-nums;
}

.panel-actions {
  display: flex;
  gap: 0.4rem;
}

.panel-actions button {
  padding: 0.2rem 0.6rem;
  border: 1px solid var(--vp-c-border);
  border-radius: 0.3rem;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 0.78rem;
  cursor: pointer;
}

.panel-actions button:hover {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
}

.scenario-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.scenario-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.24rem 0.6rem;
  border: 1px solid var(--vp-c-border);
  border-radius: 999px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-3);
  font-family: var(--vp-code-font-family);
  font-size: 0.75rem;
  cursor: pointer;
  transition:
    border-color 0.15s,
    color 0.15s;
}

.scenario-chip:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-text-3);
}

.scenario-chip.active {
  color: var(--vp-c-text-1);
  border-color: var(--bv-chip-color);
  background: var(--vp-c-bg);
  background: color-mix(in srgb, var(--bv-chip-color) 12%, var(--vp-c-bg));
}

.chip-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--bv-chip-color);
  opacity: 0.45;
}

.scenario-chip.active .chip-dot {
  opacity: 1;
}

.chart-container {
  padding: 1.25rem 1.5rem 0.75rem;
}

.chart-wrap {
  width: 100%;
}

.chart-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem 1rem;
  margin: 0 0 0.6rem;
  font-size: 0.8rem;
  color: var(--vp-c-text-2);
  font-variant-numeric: tabular-nums;
}

.summary-better {
  color: var(--vp-c-green-1, #059669);
}

.summary-worse {
  color: var(--vp-c-red-1, #dc2626);
}

.chart-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-bottom: 0.5rem;
}

.chart-header h3 {
  margin: 0;
  font-size: 1.05rem;
  color: var(--vp-c-text-2);
}

.chart-unit {
  font-size: 0.85rem;
  font-weight: 400;
  color: var(--vp-c-text-3);
}

.chart-controls {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.chart-hint {
  font-size: 0.8rem;
  color: var(--vp-c-text-3);
}

.log-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.8rem;
  color: var(--vp-c-text-2);
  cursor: pointer;
}

.metric-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: 0.375rem;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-border);
}

.metric-tab {
  padding: 0.25rem 0.65rem;
  border: 0;
  border-radius: 0.25rem;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 0.8rem;
  cursor: pointer;
}

.metric-tab:hover {
  color: var(--vp-c-text-1);
}

.metric-tab.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.trend-chart {
  display: block;
  width: 100%;
  height: auto;
  font-family: var(--vp-code-font-family);
  cursor: crosshair;
  touch-action: pan-y;
}

.chart-grid {
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}

.chart-axis-label {
  fill: var(--vp-c-text-2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.chart-empty {
  fill: var(--vp-c-text-2);
  font-size: 14px;
}

.chart-line {
  fill: none;
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
  opacity: 0.85;
  transition:
    opacity 0.15s,
    stroke-width 0.15s;
}

.chart-line.focused {
  stroke-width: 3.5;
  opacity: 1;
}

.chart-line.dimmed {
  opacity: 0.14;
}

.chart-line.dense {
  opacity: 0.55;
}

.chart-axis-link {
  cursor: pointer;
}

.chart-axis-link:hover {
  text-decoration: underline;
}

.commit-link {
  font-family: var(--vp-code-font-family);
}

.chart-crosshair {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1;
  stroke-dasharray: 4 4;
  opacity: 0.7;
}

.chart-protocol-line {
  stroke: var(--bv-warning);
  stroke-width: 1;
  stroke-dasharray: 3 3;
  opacity: 0.65;
}

.chart-protocol-label {
  fill: var(--bv-warning);
  font-size: 10px;
}

.chart-active-dot {
  stroke: var(--vp-c-bg-alt);
  stroke-width: 1.5;
  opacity: 0.9;
}

.chart-active-dot.focused {
  stroke-width: 2.5;
  opacity: 1;
}

.chart-active-pill {
  fill: var(--vp-c-brand-1);
  opacity: 0.9;
}

.chart-active-label {
  fill: var(--vp-c-bg);
  font-size: 11px;
  font-weight: 600;
  pointer-events: none;
}

.chart-footer {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  padding-top: 0.5rem;
  border-top: 1px solid var(--vp-c-border);
  font-size: 0.78rem;
  color: var(--vp-c-text-3);
}

.chart-footer code {
  font-family: var(--vp-code-font-family);
  color: var(--vp-c-text-2);
}

/* Tooltip 不拦截鼠标事件，避免靠近数据点时遮挡悬停目标 */
.benchmark-tooltip {
  position: fixed;
  width: 260px;
  pointer-events: none;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-border);
  border-radius: 0.5rem;
  padding: 0.7rem 0.8rem;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
  z-index: 50;
  font-size: 0.8rem;
}

.benchmark-tooltip .tooltip-commit {
  font-weight: 600;
  color: var(--vp-c-text-1);
  font-family: var(--vp-code-font-family);
  font-size: 0.8rem;
}

.benchmark-tooltip .tooltip-date {
  font-size: 0.75rem;
  color: var(--vp-c-text-3);
  margin-bottom: 0.5rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.benchmark-tooltip .tooltip-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.2rem;
}

.benchmark-tooltip .tooltip-row.focused {
  font-weight: 600;
}

.benchmark-tooltip .tooltip-name {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--vp-c-text-2);
  font-family: var(--vp-code-font-family);
  font-size: 0.74rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.benchmark-tooltip .row-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}

.benchmark-tooltip .tooltip-value {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-1);
  white-space: nowrap;
}

.tooltip-outlier {
  margin-left: 0.3rem;
  font-style: normal;
  font-weight: 400;
  font-size: 0.68rem;
  color: var(--bv-warning);
}

.tooltip-pin {
  margin-bottom: 0.5rem;
  font-size: 0.68rem;
  color: var(--vp-c-text-3);
}

.benchmark-tooltip .tooltip-more {
  margin-top: 0.35rem;
  padding-top: 0.3rem;
  border-top: 1px solid var(--vp-c-border);
  font-size: 0.72rem;
  color: var(--vp-c-text-3);
}
</style>
