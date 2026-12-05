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
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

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

if (!existsSync(languageRoot)) {
  console.error("找不到 Test262 子模块，请先执行：git submodule update --init test262");
  process.exit(1);
}
if (!existsSync(join(repo, "packages/core/dist/index.js"))) {
  console.error("找不到 @byteveil/core 构建产物，请先执行：pnpm run build");
  process.exit(1);
}

const { obfuscate } = await import(
  pathToFileURL(join(repo, "packages/core/dist/index.js")).href
);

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

/** 读取本仓库维护的轻量语法分组（features.yml）。 */
function parseFeatureGroups() {
  const groups = new Map();
  let current = null;
  let section = "";
  for (const line of readFileSync(join(here, "features.yml"), "utf8").split("\n")) {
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
const unsupportedPath =
  /eval-code|\bwith\b|dynamic-import|import-defer|module-code|top-level-await|atomics|temporal|decorators/i;

// 正文级检测：只在测试主体（frontmatter 之后）扫描，避免误伤 frontmatter 注释。
// 针对 Byteveil 明确不支持的 with 语句；仅匹配语句位置（前置为起始 / ; / } / 换行
// 后的 with (），避免命中字符串字面量、注释或属性调用（obj.with(）等误报。
const unsupportedBody =
  /(^|[;}\n])\s*with\s*\(/; // with 语句：with (...) / ; with (...)

function shouldSkip(rel, raw, info) {
  if (info.flags.includes("module")) return "module";
  if (info.flags.includes("async")) return "async";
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
  // 一个用例可能属于多个分组；全部记录，便于按特性汇总失败。
  cases.push({ rel, info, groups: matchedGroups.map((g) => g.name) });
}
cases.sort((a, b) => a.rel.localeCompare(b.rel));
const selected = limit > 0 ? cases.slice(0, limit) : cases;

/** 最小宿主桩：assert.js 及部分 harness 依赖这些全局名。 */
const hostStub =
  'var $262 = $262 || { agent: { getReport: function(){return {};}, broadcast: function(){}, start: function(){}, stop: function(){} }, gc: function(){}, detachArrayBuffer: function(){} };\n' +
  'var Test262Error = Test262Error || function Test262Error(m){ this.message = m || ""; };\n' +
  'Test262Error.prototype = Object.create(Error.prototype);\n' +
  // Object.create 不会带上 constructor，assert.throws 依赖它做构造器判型。
  'Test262Error.prototype.constructor = Test262Error;\n' +
  'var $DONOTE = $DONOTE || function(){};\n';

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

function createContext() {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    Buffer,
    structuredClone,
    atob,
    btoa,
  };
  return vm.createContext(sandbox);
}

/** 在全新 realm 中先装 harness，再执行测试代码。 */
function runInFreshRealm(prelude, source) {
  const context = createContext();
  try {
    vm.runInContext(prelude, context, { timeout: 3000, filename: "harness.js" });
    vm.runInContext(source, context, { timeout: 3000, filename: "test262.js" });
    return { ok: true, error: "" };
  } catch (err) {
    return {
      ok: false,
      error: String((err && err.stack) || err).slice(0, 400),
      message: String((err && err.message) || err).slice(0, 300),
    };
  }
}

const results = [];
for (const { rel, info, groups } of selected) {
  const prelude = hostStub + loadHarness(info.includes);
  const strictPrefix = info.flags.includes("strict") ? '"use strict";\n' : "";
  const native = runInFreshRealm(prelude, strictPrefix + info.body);

  let vmResult = { ok: false, error: "", message: "" };
  let compileError = "";
  // native 失败时跳过 VM 编译/执行（native-fail 不依赖 VM 结果）。
  if (native.ok) {
    try {
      // 把整个测试主体包进函数并虚拟化，否则 harness 会先被虚拟化，测试仍跑原生。
      const wrapped =
        strictPrefix + "(function __bv_main(){\n" + info.body + "\n}).call(globalThis);";
      const { code } = obfuscate(wrapped, {
        fallback: "error",
        format: "iife",
        sourceType: "script",
        functionName: "__bv_main",
      });
      vmResult = runInFreshRealm(prelude, code);
    } catch (err) {
      compileError = String((err && err.message) || err).slice(0, 400);
    }
  }

  const status = compileError
    ? "unsupported"
    : native.ok && vmResult.ok
      ? "pass"
      : native.ok
        ? "mismatch"
        : "native-fail";
  results.push({
    rel,
    status,
    groups,
    features: info.features,
    error: compileError || (native.ok ? vmResult.error : native.error),
    message: compileError || (native.ok ? vmResult.message : native.message),
  });
}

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
console.log("\n仅诊断，不作为门禁（退出码始终为 0）。");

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
