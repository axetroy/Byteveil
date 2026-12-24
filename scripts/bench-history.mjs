/**
 * 基准历史数据管理脚本。
 *
 * 用途：将本次基准结果追加到 `benchmarks/history.json`（并同步到
 * `docs/benchmarks/history.json`），保留最近 100 条记录。
 * CI 随后把该文件发布到独立的 `bench-data` 分支，不污染 main 提交历史；
 * 本地运行则直接读取 `benchmarks/baseline.json` 的结果。
 *
 * 数据格式：
 *   [
 *     {
 *       commit: string,        // git 提交哈希（短）
 *       date: string,          // ISO 8601 时间戳
 *       message: string,       // 提交信息首行
 *       results: Record<string, {
 *         vmMs: number,        // VM 执行耗时（ms）
 *         nativeMs: number,    // 原生执行耗时（ms）
 *         slowdown: number,    // 减速倍数
 *         bytes: number,       // 输出体积（字节）
 *       }>
 *   }
 * ]
 *
 * 运行方式：
 *   node scripts/bench-history.mjs
 *   # 或者指定提交信息：
 *   COMMIT_MSG="feat: xxx" node scripts/bench-history.mjs
 */

import { execSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
  } catch {
    return [];
  }
}

async function saveHistory(history) {
  const content = JSON.stringify(history, null, 2) + "\n";
  await writeFile(HISTORY_PATH, content);
  // 同步一份到 docs 目录，使本地 docs:dev 也能直接渲染趋势图
  await mkdir(dirname(DOCS_HISTORY_PATH), { recursive: true });
  await writeFile(DOCS_HISTORY_PATH, content);
}

async function main() {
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
    results: {},
  };

  for (const r of baseline.results) {
    entry.results[r.name] = {
      vmMs: r.vmMs,
      nativeMs: r.nativeMs,
      slowdown: r.slowdown,
      bytes: r.outputBytes,
    };
  }

  const history = await loadHistory();

  // 去重：如果同一 commit 已存在，替换它
  const existingIdx = history.findIndex((h) => h.commit === commit);
  if (existingIdx >= 0) {
    history[existingIdx] = entry;
  } else {
    history.push(entry);
  }

  // 保留最近 MAX_HISTORY 条
  const trimmed = history.slice(-MAX_HISTORY);

  await saveHistory(trimmed);

  console.log(
    `基准历史已更新：${trimmed.length} 条记录（最新：${commit} ${message}）`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
