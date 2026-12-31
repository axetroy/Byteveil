/**
 * 基准历史数据管理脚本。
 *
 * 用途：将本次基准结果追加到 `benchmarks/history.json`（并同步到
 * `docs/benchmarks/history.json`），保留最近 100 条记录。
 * CI 随后把该文件发布到独立的 `bench-data` 分支，不污染 main 提交历史；
 * 本地运行则直接读取 `benchmarks/baseline.json` 的结果。
 *
 * 为保证趋势曲线可信，写入时会：
 * - 为每条记录标注测量口径 `protocol`（旧记录按已知口径边界回填）；
 * - 标记「孤立尖峰」为 `outlier: true`，保留原始数值但不让单次 CI runner
 *   抖动污染折线，同时不掩盖持续性的真实回退。
 *
 * 数据格式：
 *   [
 *     {
 *       commit: string,        // git 提交哈希（短）
 *       date: string,          // ISO 8601 时间戳
 *       message: string,       // 提交信息首行
 *       protocol: string,      // 测量口径版本
 *       outlierCount: number,  // 被标为异常的场景数
 *       results: Record<string, {
 *         vmMs: number,        // VM 执行耗时（ms）
 *         nativeMs: number,    // 原生执行耗时（ms）
 *         slowdown: number,    // 减速倍数
 *         bytes: number,       // 输出体积（字节）
 *         outlier?: boolean,   // 是否为孤立异常采样
 *       }>
 *     }
 *   ]
 *
 * 运行方式：
 *   node scripts/bench-history.mjs
 *   # 或者指定提交信息：
 *   COMMIT_MSG="feat: xxx" node scripts/bench-history.mjs
 */

import { execSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADAPTIVE_SUBPROCESS_PROTOCOL,
  LEGACY_FIXED_PROTOCOL,
  LEGACY_PROTOCOL_BOUNDARY,
  SPIKE_FACTOR,
  SPIKE_NEIGHBORS,
  UNVERSIONED_PROTOCOL,
} from "./bench-protocol.mjs";

const HISTORY_PATH = join(process.cwd(), "benchmarks", "history.json");
const DOCS_HISTORY_PATH = join(
  process.cwd(),
  "docs",
  "benchmarks",
  "history.json",
);
// CI 通过 BENCH_RESULT_PATH 指向临时结果文件，避免覆盖人工维护的 baseline.json
const BASELINE_PATH =
  process.env.BENCH_RESULT_PATH ||
  join(process.cwd(), "benchmarks", "baseline.json");
const MAX_HISTORY = 100;

function median(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/** 为旧记录回填口径：边界及之前是固定迭代口径，之后是自适应子进程口径。 */
export function backfillProtocols(history) {
  const boundaryIdx = history.findIndex(
    (entry) => entry.commit === LEGACY_PROTOCOL_BOUNDARY,
  );
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (entry.protocol) continue;
    if (boundaryIdx < 0) {
      entry.protocol = UNVERSIONED_PROTOCOL;
    } else if (i <= boundaryIdx) {
      entry.protocol = LEGACY_FIXED_PROTOCOL;
    } else {
      // 4d07206 / 3f5e1da 引入自适应采样与子进程隔离时未写版本字段，
      // 这些未标注的旧记录只能归入当时的自适应口径。
      entry.protocol = ADAPTIVE_SUBPROCESS_PROTOCOL;
    }
  }
  return history;
}

/**
 * 标记孤立尖峰：只有同时远高于前后邻域的 vmMs 与 slowdown 才判定异常。
 * 用 slowdown 抵消 runner CPU 频率变化，用「前后邻域都正常」排除持续性真实回退。
 */
export function markIsolatedSpikes(history) {
  for (const entry of history) {
    for (const result of Object.values(entry.results)) {
      delete result.outlier;
    }
    entry.outlierCount = 0;
  }

  for (let i = 0; i < history.length; i++) {
    const cur = history[i];
    // 不跨口径判定异常，避免新口径的正常阶跃被旧数据掩盖。
    const neighbors = (step) => {
      const same = [];
      for (let j = i + step; j >= 0 && j < history.length; j += step) {
        if (history[j].protocol === cur.protocol) same.push(history[j]);
        if (same.length === SPIKE_NEIGHBORS) break;
      }
      return same;
    };
    const before = neighbors(-1);
    const after = neighbors(1);
    // 端点缺少一侧邻域，无法证明是孤立尖峰，不做判定。
    if (before.length === 0 || after.length === 0) continue;

    for (const [name, result] of Object.entries(cur.results)) {
      const sample = (entries, key) =>
        entries
          .filter((e) => !e.results[name]?.outlier)
          .map((e) => {
            const r = e.results[name];
            if (!r) return undefined;
            return key === "slowdown" && r.slowdown === undefined
              ? r.vmMs / r.nativeMs
              : r[key];
          })
          .filter((v) => Number.isFinite(v));

      const prevVm = median(sample(before, "vmMs"));
      const nextVm = median(sample(after, "vmMs"));
      const prevSlow = median(sample(before, "slowdown"));
      const nextSlow = median(sample(after, "slowdown"));
      if (
        prevVm === undefined ||
        nextVm === undefined ||
        prevSlow === undefined ||
        nextSlow === undefined
      ) {
        continue;
      }
      if (
        result.vmMs > Math.max(prevVm, nextVm) * SPIKE_FACTOR &&
        result.slowdown > Math.max(prevSlow, nextSlow) * SPIKE_FACTOR
      ) {
        result.outlier = true;
      }
    }
    cur.outlierCount = Object.values(cur.results).filter(
      (r) => r.outlier,
    ).length;
  }
  return history;
}

function getGitInfo() {
  let commit = "unknown";
  let message = "unknown";
  try {
    commit = execSync("git rev-parse --short HEAD", {
      stdio: "pipe",
    })
      .toString()
      .trim();
  } catch {
    /* 忽略 */
  }
  try {
    message = execSync("git log -1 --format=%s", {
      stdio: "pipe",
    })
      .toString()
      .trim();
  } catch {
    /* 忽略 */
  }
  return { commit, message };
}

async function loadHistory() {
  try {
    const data = await readFile(HISTORY_PATH, "utf8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function saveHistory(history) {
  const content = JSON.stringify(history, null, 2) + "\n";
  await writeFile(HISTORY_PATH, content);
  // 同步一份到 docs 目录，使本地 docs:dev 也能直接渲染趋势图
  await mkdir(dirname(DOCS_HISTORY_PATH), { recursive: true });
  await writeFile(DOCS_HISTORY_PATH, content);
}

export async function main() {
  const { commit, message } = getGitInfo();
  const date = new Date().toISOString();

  // 读取本次基准结果
  let baseline;
  try {
    const raw = await readFile(BASELINE_PATH, "utf8");
    baseline = JSON.parse(raw);
  } catch (err) {
    console.error(`无法读取基准文件 ${BASELINE_PATH}: ${err.message}`);
    process.exit(1);
  }

  const entry = {
    commit,
    date,
    message,
    protocol: baseline.protocol ?? UNVERSIONED_PROTOCOL,
    environment: baseline.environment,
    results: {},
  };

  for (const r of baseline.results) {
    entry.results[r.name] = {
      vmMs: r.vmMs,
      nativeMs: r.nativeMs,
      slowdown: r.slowdown,
      bytes: r.outputBytes,
      nativeIters: r.nativeIters,
      nativeSamples: r.nativeSamples,
      vmIters: r.vmIters,
      vmSamples: r.vmSamples,
      vmMad: r.vmMad,
    };
  }

  const history = backfillProtocols(await loadHistory());

  // 去重：如果同一 commit 已存在，替换它
  const existingIdx = history.findIndex((h) => h.commit === commit);
  if (existingIdx >= 0) {
    history[existingIdx] = entry;
  } else {
    history.push(entry);
  }

  markIsolatedSpikes(history);

  // 保留最近 MAX_HISTORY 条
  const trimmed = history.slice(-MAX_HISTORY);

  await saveHistory(trimmed);

  console.log(
    `基准历史已更新：${trimmed.length} 条记录（最新：${commit} ${message}）`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
