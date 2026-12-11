/**
 * Test262 语法层运行器（按需诊断，不进入 CI，不作为门禁）。
 *
 * 只读取子模块中的用例与 harness，不修改子模块代码。范围完全由本目录的
 * features.yml 指导：默认运行所有分组，`--feature <name>` 只跑某一分组；
 * 名字不在 features.yml 中时按 Test262 frontmatter 的 features 标签匹配。
 * 只覆盖 test/language/**，不测标准库对象（built-ins / intl402 / staging / annexB）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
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
const feature = option("feature", "");
const limit = Number(option("limit", "0")) || 0;
const offset = Number(option("offset", "0")) || 0;
const baselineFile = option("baseline", "");
const updateBaselineFile = option("update-baseline", "");
let listFile = option("list", "");

// 自动检测默认列表文件：tests/test262/valid-list.txt
if (!listFile && existsSync(join(repo, "tests", "test262", "valid-list.txt"))) {
  listFile = join(repo, "tests", "test262", "valid-list.txt");
}

if (!existsSync(languageRoot)) {
  console.error("找不到 Test262 子模块，请先执行：git submodule update --init test262");
  process.exit(1);
}
if (!existsSync(join(repo, "packages/core/dist/index.js"))) {
  console.error("找不到 @byteveil/core 构建产物，请先执行：pnpm run build");
  process.exit(1);
}

/** 解析 Test262 frontmatter 中的 flags / features / includes。 */
function parseFrontmatter(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return { flags: [], features: [], includes: [], body: source, yaml: "" };
  const end = source.indexOf("---*/", start + 4);
  if (end < 0) return { flags: [], features: [], includes: [], body: source, yaml: "" };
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
    body: source.slice(end + 5),
    yaml,
  };
}

/** 读取本仓库维护的轻量语法分组（features.yml）。
 * 如果文件不存在（列表模式下不需要），返回空 Map。
 */
function parseFeatureGroups() {
  const groups = new Map();
  const featuresPath = join(here, "features.yml");
  if (!existsSync(featuresPath)) return groups;
  let current = null;
  let section = "";
  for (const line of readFileSync(featuresPath, "utf8").split("\n")) {
    const name = /^\s*- name:\s*(.+?)\s*$/.exec(line);
    if (name) {
      current = { name: name[1], paths: [], tags: [] };
      groups.set(current.name, current);
      section = "";
      continue;
    }
    if (/^\s*paths:\s*$/.test(line)) { section = "paths"; continue; }
    if (/^\s*tags:\s*$/.test(line)) { section = "tags"; continue; }
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (item && current) {
      const value = item[1].replace(/^["']|["']$/g, "");
      if (section === "paths") current.paths.push(value);
      else if (section === "tags") current.tags.push(value);
    }
  }
  return groups;
}

/** 明确不支持 / runner 无法承载的用例，不计入诊断范围。 */
// 路径命中（如 statements/with/）直接跳过；
// 正文命中（with / eval / 动态 import / 顶层 await 等）在下方 shouldSkip 里二次检查，
// 因为某些用例散落在 arrow-function、class 等目录下，文件名不含 "with" 但体内使用了
// with 语句（Byteveil 明确不支持），必须同样排除，否则会被当作可执行用例并报
// "M4: unsupported statement type: WithStatement" 的 unsupported。
// 另排除宿主与规范版本不一致导致的 native-fail：装饰器语法、转义关键字字段、
// 新版 to-property-key 缓存语义、旧 S11.13.x 赋值顺序用例、module fixture 与
// 类字段中的 arguments 早错。这些用例原生执行本身就失败，不能归因于 VM。
const unsupportedPath =
  /eval-code|\bwith\b|dynamic-import|import-defer|module-code|top-level-await|atomics|temporal|decorators?|class\/decorator\/|escaped-(get|set)-field-asi-before-(comment|computed-field|field|method|private-field)|grammar-field-accessor|topropertykey-once|S11\.13\.[12]_A6|import-attributes|imported-module_FIXTURE|distinct-for-each-module_FIXTURE|arguments-label/i;

// 正文级检测：只在测试主体（frontmatter 之后）扫描，避免误伤 frontmatter 注释。
// 针对 Byteveil 明确不支持的 with 语句；仅匹配语句位置（前置为起始 / ; / } / 换行
// 后的 with (），避免命中字符串字面量、注释或属性调用（obj.with(）等误报。
const unsupportedBody =
  /(^|[;}\n])\s*with\s*\(/; // with 语句：with (...) / ; with (...)

function shouldSkip(rel, raw, info) {
  if (info.flags.includes("module")) return "module";
  if (/\bnegative\s*:/.test(info.yaml)) return "negative";
  if (info.flags.includes("raw")) return "raw";
  if (unsupportedPath.test(rel)) return "unsupported-path";
  // 正文里出现 with 语句：Byteveil 不支持，跳过（与路径匹配归一化为 unsupported-path）。
  if (unsupportedBody.test(info.body)) return "unsupported-path";
  if (raw.length > 1_000_000) return "too-large";
  return "";
}

function matchesGroup(rel, usedFeatures, group) {
  const byPath = group.paths.some((p) => rel === p || rel.startsWith(p + "/"));
  const byTag = group.tags.some((tag) => usedFeatures.includes(tag));
  return byPath || byTag;
}

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.name.endsWith(".js")) yield path;
  }
}

const groups = parseFeatureGroups();
const selectedGroups = feature && groups.has(feature) ? [groups.get(feature)] : null;
// 未定义的 feature 名字按 Test262 frontmatter 标签匹配。
const rawTagGroups = feature && !groups.has(feature)
  ? [{ name: feature, paths: [], tags: [feature] }]
  : null;
const allGroups = selectedGroups ?? rawTagGroups ?? [...groups.values()];

const skipped = {};
const cases = [];

// 支持 --list 指定文件列表，跳过目录遍历
let fileList = [];
if (listFile) {
  const listContent = readFileSync(listFile, "utf8");
  fileList = listContent
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  console.log(`从列表文件加载 ${fileList.length} 个待测文件：${listFile}`);
}

if (fileList.length > 0) {
  // 从列表加载：路径为相对仓库根，如 test262/test/language/expressions/arithmetic/xxx.js
  for (const relPath of fileList) {
    const absPath = join(repo, relPath);
    if (!existsSync(absPath)) {
      console.warn(`警告：文件不存在，跳过：${relPath}`);
      continue;
    }
    const rel = relative(languageRoot, absPath).replace(/\\/g, "/");
    const raw = readFileSync(absPath, "utf8");
    const info = parseFrontmatter(raw);

    // 使用 --list 时，直接加载所有列表中的文件，不再经过 shouldSkip 过滤
    if (fileList.length > 0) {
      if (filter && !rel.includes(filter)) continue;
      cases.push({
        rel,
        info,
        groups: [],
        async: info.flags.includes("async"),
      });
      continue;
    }

    // 以下为目录遍历模式的原有逻辑
    const reason = shouldSkip(rel, raw, info);
    if (reason) {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      continue;
    }
    const matchedGroups = allGroups.filter((g) => matchesGroup(rel, info.features, g));
    if (!matchedGroups.length) {
      skipped.out = (skipped.out ?? 0) + 1;
      continue;
    }
    if (filter && !rel.includes(filter)) continue;
    cases.push({
      rel,
      info,
      groups: matchedGroups.map((g) => g.name),
      async: info.flags.includes("async"),
    });
  }
} else {
  // 遍历目录（原有逻辑）
  for await (const file of walk(languageRoot)) {
    const rel = relative(languageRoot, file).replace(/\\/g, "/");
    const raw = readFileSync(file, "utf8");
    const info = parseFrontmatter(raw);
    const reason = shouldSkip(rel, raw, info);
    if (reason) {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      continue;
    }
    const matchedGroups = allGroups.filter((g) => matchesGroup(rel, info.features, g));
    if (!matchedGroups.length) {
      skipped.out = (skipped.out ?? 0) + 1;
      continue;
    }
    if (filter && !rel.includes(filter)) continue;
    cases.push({
      rel,
      info,
      groups: matchedGroups.map((g) => g.name),
      async: info.flags.includes("async"),
    });
  }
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
      async,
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

const counts = {};
for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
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

// 按特性分组、目录、错误类型聚合失败（一个失败可归入多个特性分组）。
const byFeature = new Map();
const byDirectory = new Map();
const byError = new Map();
for (const r of results) {
  const groups = r.groups.length ? r.groups : ["(未分组)"];
  for (const name of groups) {
    const stat = byFeature.get(name) ?? { total: 0, failed: 0, byStatus: {} };
    stat.total++;
    if (r.status !== "pass") {
      stat.failed++;
      stat.byStatus[r.status] = (stat.byStatus[r.status] ?? 0) + 1;
    }
    byFeature.set(name, stat);
  }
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
  `Test262 语法层${feature ? `（feature=${feature}）` : "（全部特性）"}：${results.length} 用例` +
    (filter ? `（filter=${filter}）` : ""),
);
console.log(
  `跳过：${Object.entries(skipped)
    .map(([k, v]) => `${k}=${v}`)
    .join("  ") || "无"}`,
);
console.log(
  `结果：${["pass", "mismatch", "unsupported", "native-fail"]
    .map((s) => `${s}=${counts[s] ?? 0}`)
    .join("  ")}`,
);

const top = (map, n, format) =>
  [...map].sort((a, b) => b[1].failed - a[1].failed || b[1].count - a[1].count).slice(0, n)
    .map(([name, stat]) => format(name, stat));
console.log("\n失败最多的特性分组：");
for (const line of top(byFeature, 15, (name, s) =>
  `  ${name.padEnd(24)} ${s.failed}/${s.total} 失败  ${JSON.stringify(s.byStatus)}`,
)) console.log(line);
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
// 基线只保留门禁需要的最小字段：counts.pass 与 per-feature 的 total/failed。
function loadBaseline(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function baselinePassOf(b) {
  return b?.counts?.pass ?? 0;
}

function baselineFeatureOf(b, name) {
  const baseByFeature = b?.byFeature || {};
  const stat = baseByFeature[name];
  if (!stat) return null;
  // 兼容旧格式：{ total, failed, byStatus } 或 { total, failed }
  return {
    total: stat.total ?? 0,
    failed: stat.failed ?? 0,
  };
}

let regressed = false;
const baseline = baselineFile ? loadBaseline(baselineFile) : null;

if (baseline) {
  const curPass = counts.pass ?? 0;
  const basePass = baselinePassOf(baseline);
  if (basePass > 0 && curPass < basePass) {
    regressed = true;
    console.error(
      `\n[REGRESSION] Test262 pass 回退: ${basePass} → ${curPass} ` +
        `(减少 ${basePass - curPass})`,
    );
  }

  // 按特性分组细粒度比对：同一分组的总数未变时，失败数增加即为回退
  for (const [name, stat] of byFeature) {
    const baseStat = baselineFeatureOf(baseline, name);
    if (
      baseStat &&
      stat.total === baseStat.total &&
      stat.failed > baseStat.failed
    ) {
      regressed = true;
      console.error(
        `\n[REGRESSION] 特性分组 "${name}" 失败增加: ` +
          `${baseStat.failed} → ${stat.failed}`,
      );
    }
  }
}

if (updateBaselineFile) {
  // 只写入门禁需要的最小字段，避免 baseline 文件过大。
  const byFeatureMin = Object.fromEntries(
    [...byFeature].map(([name, stat]) => [
      name,
      { total: stat.total, failed: stat.failed },
    ]),
  );
  const baselinePayload = {
    generatedAt: new Date().toISOString(),
    feature: feature || null,
    filter: filter || null,
    counts: { pass: counts.pass ?? 0 },
    byFeature: byFeatureMin,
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
        feature: feature || null,
        filter: filter || null,
        counts,
        skipped,
        byFeature: Object.fromEntries(byFeature),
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
