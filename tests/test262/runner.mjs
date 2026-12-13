/**
 * Test262 语法层运行器。
 *
 * 测试范围唯一来源：tests/test262/valid-list.txt（由 scripts/scan-test262.mjs 生成）。
 * 列表中的用例全部执行，不测标准库对象（built-ins / intl402 / staging / annexB）。
 * 通过 --baseline 可做无回退门禁（只检查 pass 不回退）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import os from "node:os";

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

// Test262 测试范围唯一来源：tests/test262/valid-list.txt
const listFile = join(repo, "tests", "test262", "valid-list.txt");
if (!existsSync(listFile)) {
  console.error(`找不到测试列表：${listFile}`);
  console.error("请先运行：node scripts/scan-test262.mjs");
  process.exit(1);
}

if (!existsSync(languageRoot)) {
  console.error("找不到 Test262 子模块，请先执行：git submodule update --init test262");
  process.exit(1);
}
if (!existsSync(join(repo, "packages/core/dist/index.js"))) {
  console.error("找不到 @byteveil/core 构建产物，请先执行：pnpm run build");
  process.exit(1);
}

/**
 * 解析 negative 块：声明该用例**应当**失败。
 *
 * `type` 是期望的错误类名，`phase` 指出失败应发生在哪个阶段（缺省 runtime）。
 * phase 为 parse / early 且 type 为 SyntaxError 时，源码本身就该解析失败 ——
 * 我们拒绝它属于符合预期，而不是「不支持该语法」。
 */
function parseNegative(yaml) {
  const block = /negative:\s*\n((?:[ \t]+.*\n?)+)/.exec(yaml);
  if (!block) return null;
  const type = /type:\s*(\w+)/.exec(block[1])?.[1];
  if (!type) return null;
  const phase = /phase:\s*(\w+)/.exec(block[1])?.[1] ?? "runtime";
  return { type, phase };
}

/** 解析 Test262 frontmatter 中的 flags / features / includes / negative。 */
function parseFrontmatter(source) {
  const start = source.indexOf("/*---");
  if (start < 0)
    return {
      flags: [],
      features: [],
      includes: [],
      negative: null,
      body: source,
      yaml: "",
    };
  const end = source.indexOf("---*/", start + 4);
  if (end < 0)
    return {
      flags: [],
      features: [],
      includes: [],
      negative: null,
      body: source,
      yaml: "",
    };
  const yaml = source.slice(start + 4, end);
  const list = (key) => {
    const match = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(yaml);
    return match
      ? match[1].split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  };
  return {
    flags: list("flags"),
    features: list("features"),
    includes: list("includes"),
    negative: parseNegative(yaml),
    body: source.slice(end + 5),
    yaml,
  };
}

const cases = [];

// Test262 测试范围唯一来源：valid-list.txt
// 列表中每一行是一个用例路径，全部执行。
const listContent = readFileSync(listFile, "utf8");
const fileList = listContent
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);
console.log(`从列表文件加载 ${fileList.length} 个待测文件：${listFile}`);

for (const relPath of fileList) {
  const absPath = join(repo, relPath);
  if (!existsSync(absPath)) {
    console.warn(`警告：文件不存在，跳过：${relPath}`);
    continue;
  }
  const rel = relative(languageRoot, absPath).replace(/\\/g, "/");
  const raw = readFileSync(absPath, "utf8");
  const info = parseFrontmatter(raw);
  if (filter && !rel.includes(filter)) continue;
  cases.push({
    rel,
    info,
    groups: [],
    async: info.flags.includes("async"),
  });
}

cases.sort((a, b) => a.rel.localeCompare(b.rel));
const selected = limit > 0
  ? cases.slice(offset, offset + limit)
  : cases.slice(offset);

const harnessCache = new Map();
function loadHarness(includes) {
  const parts = ["assert.js", ...includes];
  return parts
    .map((name) => {
      if (!harnessCache.has(name)) {
        const file = join(root262, "harness", name);
        harnessCache.set(
          name,
          existsSync(file) ? readFileSync(file, "utf8") : "",
        );
      }
      return harnessCache.get(name);
    })
    .join("\n");
}

// ── Worker 池并行执行 ──
const workerCount = Math.min(os.cpus().length - 1, 8);
const batchSize = Number(option("batch-size", "200")) || 200;
const workerPath = join(here, "worker.mjs");

const results = [];
let done = 0;
const total = selected.length;

function runBatch(worker, batch) {
  return new Promise((resolve) => {
    worker.once("message", (msg) => resolve(msg.results));
    worker.postMessage(batch);
  });
}

// Test262 的严格模式语义：onlyStrict 只跑严格模式，noStrict 只跑非严格模式，
// 两者都没标时同一份源码要分别以严格和非严格模式各跑一次。
function strictModes(flags) {
  if (flags.includes("onlyStrict")) return ["strict"];
  if (flags.includes("noStrict")) return ["sloppy"];
  return ["sloppy", "strict"];
}

// 把用例分批
const batches = [];
for (let i = 0; i < selected.length; i += batchSize) {
  batches.push(
    selected.slice(i, i + batchSize).map(({ rel, info, async }) => ({
      rel,
      body: info.body,
      includes: loadHarness(info.includes),
      modes: strictModes(info.flags),
      // module 用例要按 module 解析：脚本模式下 import/export 本身就是
      // SyntaxError，会让「解析期拒绝」的判定变成无条件通过。
      module: info.flags.includes("module"),
      // raw 用例必须整文件解析（首行 #! 等位于 frontmatter 之前）。
      raw: info.flags.includes("raw"),
      async,
      negative: info.negative,
    })),
  );
}

// 创建 worker 池
const workers = [];
for (let i = 0; i < workerCount; i++) {
  workers.push(new Worker(workerPath));
}

// 分发批次。每个 worker 同一时刻只承载一个批次：批次完成后继续交给同一个
// worker，避免并发复用导致同一消息被多个 once 监听器重复接收（会丢失批次）。
let batchIdx = 0;
let activeBatches = 0;
let finishing = false;

function finishIfDone() {
  if (finishing || activeBatches > 0 || batchIdx < batches.length) return;
  finishing = true;
  Promise.all(workers.map((w) => w.terminate())).then(() => {
    done = total;
  });
}

function dispatch(worker) {
  if (batchIdx >= batches.length) {
    finishIfDone();
    return;
  }
  const batch = batches[batchIdx++];
  activeBatches++;
  runBatch(worker, batch).then((batchResults) => {
    for (const r of batchResults) {
      // 从 selected 中找到对应的 groups/features
      const sel = selected.find((s) => s.rel === r.rel);
      results.push({
        ...r,
        groups: sel?.groups ?? [],
        features: sel?.info.features ?? [],
        flags: sel?.info.flags ?? [],
      });
      done++;
    }
    // 增量进度输出
    if (done % 500 === 0 || done === total) {
      console.log(`  进度: ${done}/${total}`);
    }
    activeBatches--;
    dispatch(worker);
    finishIfDone();
  });
}

// 启动
for (let i = 0; i < workerCount; i++) {
  dispatch(workers[i]);
}
finishIfDone();

// 等待完成
await new Promise((resolve) => {
  const check = setInterval(() => {
    if (done >= total) {
      clearInterval(check);
      resolve();
    }
  }, 100);
});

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
    text = lines.find((line) => /Error|assert|Expected|Byteveil/i.test(line)) || lines[0] || "";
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
  const errStat = byError.get(signature) ?? { count: 0, examples: [], statuses: {} };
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
  [...map].sort((a, b) => b[1].failed - a[1].failed || b[1].count - a[1].count).slice(0, n)
    .map(([name, stat]) => format(name, stat));
console.log("\n失败最多的目录：");
for (const line of top(byDirectory, 15, (name, s) =>
  `  ${name.padEnd(42)} ${s.failed} 失败  例：${s.examples[0]}`,
)) console.log(line);
console.log("\n最集中的错误类型（同类只需修一处）：");
for (const [signature, s] of [...byError].sort((a, b) => b[1].count - a[1].count).slice(0, 15)) {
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
        console.error(`    ${dir.padEnd(38)} ${base} → ${cur}（-${base - cur}）`);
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
