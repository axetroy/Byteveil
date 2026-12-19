/**
 * Test262 语法层运行器。
 *
 * 测试范围唯一来源：tests/test262/valid-list.txt（由 scripts/scan-test262.mjs 生成）。
 * 列表中的用例全部执行，不测标准库对象（built-ins / intl402 / staging / annexB）。
 * 通过 --baseline 可做无回退门禁（只检查 pass 不回退）。
 *
 * 执行模型：主进程只持有用例路径与结果，worker.mjs 以独立 Node 子进程运行。
 * 每个 worker 有独立 V8 堆（--max-old-space-size 可调），达到 RSS / 用例数阈值后
 * 由主进程回收并拉起新进程，避免 vm context 长期堆积到 GB 级内存。
 */
import { fork } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const root262 = join(repo, "test262");
const languageRoot = join(root262, "test", "language");

// 个别用例的异步 rejection 可能晚于 runInContext 返回，避免拖垮整轮。
process.on("unhandledRejection", () => {});

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const filter = option("filter", "");
const limit = Number(option("limit", "0")) || 0;
const offset = Number(option("offset", "0")) || 0;
const baselineFile = option("baseline", "");
const updateBaselineFile = option("update-baseline", "");

// 执行环境与内存控制参数。
// --node 可指定运行 worker 的 Node 可执行文件，默认使用当前（宿主机）Node。
const nodeExecutable = option(
  "node",
  process.env.BYTEVEIL_NODE || process.execPath,
);
const heapMb = Math.max(64, Number(option("heap-mb", "384")) || 384);
// 旧实现跑在 worker_threads 中，默认栈为 4MB；子进程主线程默认约 1MB，
// 超大用例构建字节码时展开数组会触发栈溢出，这里显式对齐到 4MB。
const stackKb = Math.max(512, Number(option("stack-size", "4096")) || 4096);
const recycleMb = Math.max(128, Number(option("recycle-mb", "512")) || 512);
const recycleTests = Math.max(0, Number(option("recycle-tests", "1000")) || 0);
const batchSize = Math.max(1, Number(option("batch-size", "100")) || 100);
const defaultWorkers = Math.min(Math.max(os.cpus().length - 1, 1), 8);
const workerCount = Math.max(
  1,
  Number(option("workers", String(defaultWorkers))) || defaultWorkers,
);

// Test262 测试范围唯一来源：tests/test262/valid-list.txt
const listFile = join(repo, "tests", "test262", "valid-list.txt");
if (!existsSync(listFile)) {
  console.error(`找不到测试列表：${listFile}`);
  console.error("请先运行：node scripts/scan-test262.mjs");
  process.exit(1);
}

if (!existsSync(languageRoot)) {
  console.error(
    "找不到 Test262 子模块，请先执行：git submodule update --init test262",
  );
  process.exit(1);
}
if (!existsSync(join(repo, "packages/core/dist/index.js"))) {
  console.error("找不到 @byteveil/core 构建产物，请先执行：pnpm run build");
  process.exit(1);
}

// 主进程只保留用例相对路径；正文与 frontmatter 由 worker 按需读取，
// 避免把 1.7 万个用例源码与重复的 harness 文本常驻在主进程内存里。
const listContent = readFileSync(listFile, "utf8");
const fileList = listContent
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);
console.log(`从列表文件加载 ${fileList.length} 个待测文件：${listFile}`);

const rels = [];
for (const relPath of fileList) {
  const absPath = join(repo, relPath);
  if (!existsSync(absPath)) {
    console.warn(`警告：文件不存在，跳过：${relPath}`);
    continue;
  }
  const rel = relative(languageRoot, absPath).replace(/\\/g, "/");
  if (filter && !rel.includes(filter)) continue;
  rels.push(rel);
}
rels.sort((a, b) => a.localeCompare(b));
const selected =
  limit > 0 ? rels.slice(offset, offset + limit) : rels.slice(offset);

// 把用例按批切分；队列里只有路径字符串，体积可以忽略。
const queue = [];
for (let i = 0; i < selected.length; i += batchSize) {
  queue.push({ items: selected.slice(i, i + batchSize), attempts: 0 });
}

// 运行时打包一次并在 init 时下发，避免每个 worker（以及每次回收重启）各自
// 重新启动 esbuild 打包 runtime-entry。
const runtimeBundle = await build({
  entryPoints: [join(repo, "packages", "core", "dist", "runtime-entry.js")],
  bundle: true,
  format: "iife",
  globalName: "__bv_runtime",
  platform: "browser",
  target: "es2022",
  write: false,
  logLevel: "silent",
});
const runtimeScript = `${runtimeBundle.outputFiles[0].text}\nthis.createRuntime = __bv_runtime.createRuntime;\n`;

const workerPath = join(here, "worker.mjs");
const results = [];
const total = selected.length;
let done = 0;
let lastProgress = 0;

function noteProgress() {
  if (done === total || done - lastProgress >= 500) {
    lastProgress = done;
    console.log(`  进度: ${done}/${total}`);
  }
}

function syntheticFailures(job, detail) {
  for (const rel of job.items) {
    results.push({
      rel,
      status: "mismatch",
      error: String(detail).slice(0, 400),
      message: String(detail).slice(0, 300),
      failedMode: undefined,
      features: [],
      flags: [],
      groups: [],
    });
    done++;
  }
  noteProgress();
}

const recycleBytes = recycleMb * 1024 * 1024;
const allWorkers = new Set();
let activeBatches = 0;
let finished = false;
let resolveDone;
const allFinished = new Promise((resolve) => {
  resolveDone = resolve;
});

function retireWorker(worker) {
  if (worker.retired) return;
  worker.retired = true;
  worker.child.kill();
  if (!finished && queue.length > 0) spawnWorker();
}

function spawnWorker() {
  const child = fork(workerPath, [], {
    execPath: nodeExecutable,
    // 子进程独立 V8 堆：限制单个 worker 的峰值，超出后由回收机制重启。
    execArgv: [
      `--max-old-space-size=${heapMb}`,
      `--stack-size=${stackKb}`,
      "--expose-gc",
    ],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const worker = {
    child,
    ready: false,
    retired: false,
    activeJob: null,
    processed: 0,
  };
  allWorkers.add(worker);

  child.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") {
      worker.ready = true;
      dispatch(worker);
      checkComplete();
      return;
    }
    if (message.type === "results") {
      const job = worker.activeJob;
      worker.activeJob = null;
      if (job) {
        activeBatches--;
        worker.processed += job.items.length;
      }
      for (const r of message.results) {
        results.push({ ...r, groups: [] });
        done++;
      }
      noteProgress();
      const overMemory = Number(message.rss) > recycleBytes;
      const overTests = recycleTests > 0 && worker.processed >= recycleTests;
      if (!finished && job && (overMemory || overTests)) {
        retireWorker(worker);
      } else if (!finished) {
        dispatch(worker);
      }
      checkComplete();
    }
  });

  child.on("exit", (code, signal) => {
    allWorkers.delete(worker);
    const job = worker.activeJob;
    if (job) {
      worker.activeJob = null;
      activeBatches--;
      if (!finished) {
        if (job.attempts < 2) {
          // 批次中途崩溃：重新排队，交给新拉起的 worker 重试。
          job.attempts++;
          queue.unshift(job);
        } else {
          syntheticFailures(
            job,
            `worker 进程异常退出 (code=${code}, signal=${signal})`,
          );
        }
      }
    }
    if (!finished && !worker.retired && queue.length > 0) {
      spawnWorker();
    }
    checkComplete();
  });

  child.send({ type: "init", runtimeScript });
  return worker;
}

function dispatch(worker) {
  if (finished || worker.retired || !worker.ready) return;
  if (queue.length === 0) {
    checkComplete();
    return;
  }
  const job = queue.shift();
  worker.activeJob = job;
  activeBatches++;
  try {
    worker.child.send({ type: "batch", batch: job.items });
  } catch (err) {
    worker.activeJob = null;
    activeBatches--;
    if (!finished) {
      if (job.attempts < 2) {
        job.attempts++;
        queue.unshift(job);
      } else {
        syntheticFailures(
          job,
          `发送批次失败：${String((err && err.message) || err)}`,
        );
      }
    }
    retireWorker(worker);
    checkComplete();
  }
}

function shutdownWorkers() {
  const exits = [];
  for (const worker of [...allWorkers]) {
    worker.retired = true;
    const child = worker.child;
    if (child.exitCode !== null || child.signalCode !== null) continue;
    exits.push(
      new Promise((resolve) => {
        child.once("exit", resolve);
        if (!child.killed) child.kill();
      }),
    );
  }
  return Promise.all(exits);
}

function checkComplete() {
  if (finished || done < total || queue.length > 0 || activeBatches > 0) {
    return;
  }
  finished = true;
  shutdownWorkers().then(() => resolveDone());
}

if (total > 0) {
  for (let i = 0; i < workerCount; i++) spawnWorker();
  checkComplete();
  await allFinished;
}

const counts = {
  total: results.length,
  pass: 0,
  failed: 0,
};
const statusCounts = {};
/** 目录 → 通过数：总数断言看不出「哪一类语义退化了」，这里按目录留快照。 */
const passByDirectory = new Map();
const directoryOf = (rel) => {
  const parts = rel.split("/");
  return parts.length >= 3 ? parts.slice(0, 2).join("/") : parts[0];
};
for (const r of results) {
  statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  if (r.status === "pass") {
    counts.pass++;
    const dir = directoryOf(r.rel);
    passByDirectory.set(dir, (passByDirectory.get(dir) ?? 0) + 1);
  } else counts.failed++;
}
const failures = results.filter((r) => r.status !== "pass");

/** 把错误首行归一化，便于把同类失败聚在一起。 */
function errorSignature(r) {
  let text = String(r.message || "").split("\n")[0] || "";
  if (!text || /^[\s\d#]+$/.test(text)) {
    const lines = String(r.error || "").split("\n");
    text =
      lines.find((line) => /Error|assert|Expected|Byteveil/i.test(line)) ||
      lines[0] ||
      "";
  }
  const normalized = text || "(无错误信息)"
    .replace(/[A-Za-z]:[\\/][^\s:]+/g, "<path>")
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 160);
  return `${r.status}: ${normalized}`;
}

// 按目录、错误类型聚合失败。
const byDirectory = new Map();
const byError = new Map();
for (const r of results) {
  if (r.status === "pass") continue;
  const parts = r.rel.split("/");
  const dir = parts.length >= 3 ? parts.slice(0, 2).join("/") : parts[0];
  const dirStat = byDirectory.get(dir) ?? { failed: 0, examples: [] };
  dirStat.failed++;
  if (dirStat.examples.length < 3) dirStat.examples.push(r.rel);
  byDirectory.set(dir, dirStat);

  const signature = errorSignature(r);
  const errStat = byError.get(signature) ?? {
    count: 0,
    examples: [],
    statuses: {},
  };
  errStat.count++;
  errStat.statuses[r.status] = (errStat.statuses[r.status] ?? 0) + 1;
  if (errStat.examples.length < 3) errStat.examples.push(r.rel);
  byError.set(signature, errStat);
}

console.log(
  `Test262 语法层：${results.length} 用例` +
    (filter ? `（filter=${filter}）` : ""),
);
console.log(
  `结果：total=${counts.total}  pass=${counts.pass}  failed=${counts.failed}`,
);
console.log(
  `明细：${["mismatch", "unsupported", "native-fail"]
    .map((s) => `${s}=${statusCounts[s] ?? 0}`)
    .join("  ")}`,
);

const top = (map, n, format) =>
  [...map]
    .sort(
      (a, b) =>
        b[1].failed - a[1].failed || b[1].count - a[1].count,
    )
    .slice(0, n)
    .map(([name, stat]) => format(name, stat));
console.log("\n失败最多的目录：");
for (const line of top(byDirectory, 15, (name, s) =>
  `  ${name.padEnd(42)} ${s.failed} 失败  例：${s.examples[0]}`,
)) console.log(line);
console.log("\n最集中的错误类型（同类只需修一处）：");
for (const [signature, s] of [...byError]
  .sort((a, b) => b[1].count - a[1].count)
  .slice(0, 15)) {
  console.log(`  ${String(s.count).padStart(5)} 次  ${signature}`);
  console.log(`         例：${s.examples[0]}`);
}
// ── 基线比对（无回退门禁） ──
// 基线只保留门禁需要的最小字段：counts.total / pass / failed。
// 比对规则：当前 pass 不得低于基线 pass。
function loadBaseline(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

let regressed = false;
const baseline = baselineFile ? loadBaseline(baselineFile) : null;

if (baseline) {
  const curPass = counts.pass;
  const basePass = baseline?.counts?.pass ?? 0;
  if (basePass > 0 && curPass < basePass) {
    regressed = true;
    console.error(
      `\n[REGRESSION] Test262 pass 回退: ${basePass} → ${curPass} ` +
        `(减少 ${basePass - curPass})`,
    );
    // 目录级快照：直接指出是哪一类语义退化了，而不是只给一个总数。
    const baseDirs = baseline?.directories ?? {};
    const lost = [];
    for (const [dir, baseCount] of Object.entries(baseDirs)) {
      const cur = passByDirectory.get(dir) ?? 0;
      if (cur < baseCount) lost.push({ dir, base: baseCount, cur });
    }
    if (lost.length > 0) {
      lost.sort((a, b) => b.base - b.cur - (a.base - a.cur));
      console.error("  回退的目录：");
      for (const { dir, base, cur } of lost.slice(0, 20)) {
        console.error(
          `    ${dir.padEnd(38)} ${base} → ${cur}（-${base - cur}）`,
        );
      }
    } else {
      console.error("  目录级快照未发现差异（可能是用例总数变化导致的位移）。");
    }
  }
}

if (updateBaselineFile) {
  const baselinePayload = {
    generatedAt: new Date().toISOString(),
    counts: {
      total: counts.total,
      pass: counts.pass,
      failed: counts.failed,
    },
    // 每个目录的通过数：总数不变但语义在某一类之间互换时也能被看见。
    directories: Object.fromEntries(
      [...passByDirectory].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    ),
  };
  writeFileSync(updateBaselineFile, JSON.stringify(baselinePayload, null, 2));
  console.log(`基线已写入：${updateBaselineFile}`);
}

if (baselineFile && !baseline) {
  console.warn(
    `\n[警告] 基线文件不存在或无法读取：${baselineFile}，跳过回退比对。`,
  );
}

if (regressed) {
  console.error("\nTest262 检测到 pass 回退，作为门禁拒绝。");
  process.exit(1);
}

if (!baselineFile) {
  console.log("\n提示：未指定 --baseline，运行为纯诊断模式，不作为门禁。");
}

const reportFile = option("report", "");
if (reportFile) {
  writeFileSync(
    reportFile,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        filter: filter || null,
        counts,
        byDirectory: Object.fromEntries(byDirectory),
        byError: Object.fromEntries(byError),
        failures,
      },
      null,
      2,
    ),
  );
  console.log(`完整失败报告已写入：${reportFile}`);
}
