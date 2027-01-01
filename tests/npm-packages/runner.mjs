#!/usr/bin/env node
/**
 * 真实 npm 包回归测试（真实场景差分）。
 *
 * 默认读取 `packages.json` 中的固定版本社区包列表，从 npm registry 下载 tarball，
 * 在包内 JS 文件中筛选自包含函数，编译成字节码后用同一份源码分别执行原生 JS
 * 与 Byteveil VM，对比返回值、异常和实参副作用。测试口径与忽略数会同时报告，
 * 不把不支持的语法、外部依赖或超时函数混进通过率。
 *
 * 用法：
 *   pnpm run test:npm-packages
 *   node tests/npm-packages/runner.mjs --limit 50 --report npm-report.json
 *
 * 参数：
 *   --limit <n>          只跑快照中的前 n 个包
 *   --package <name>     只跑指定包（可重复）
 *   --workers <n>        执行 worker 数（默认 min(4, CPU 数)）
 *   --timeout <ms>       单个包执行超时（默认 5000）
 *   --max-unpacked <n>   跳过解压体积超过 n 字节的包（默认 4000000）
 *   --min-packages <n>   要求至少 n 个包有可测函数，默认 1000（--limit 时默认 0）
 *   --report <file>      写出 JSON 报告
 */

/* global fetch, AbortSignal */
import { gunzipSync } from "node:zlib";
import { availableParallelism } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import {
  AcornParserAdapter,
  collectFunctions,
  compileFunctionNode,
} from "../../packages/core/dist/index.js";

const SNAPSHOT_FILE = join(import.meta.dirname, "packages.json");
const WORKER_FILE = join(import.meta.dirname, "worker.mjs");
const REGISTRY = "https://registry.npmjs.org";

const SAFE_GLOBALS = new Set([
  "Math",
  "Number",
  "String",
  "Boolean",
  "Array",
  "Object",
  "JSON",
  "BigInt",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "undefined",
  "NaN",
  "Infinity",
  "Map",
  "Set",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "encodeURI",
  "decodeURI",
  "encodeURIComponent",
  "decodeURIComponent",
]);

/** 这些节点会引入宿主上下文、异步控制流或不必要的副作用；保守跳过。 */
const UNSAFE_NODE_TYPES = new Set([
  "ThisExpression",
  "Super",
  "MetaProperty",
  "YieldExpression",
  "AwaitExpression",
  "ImportExpression",
  "WithStatement",
  "ClassDeclaration",
  "ClassExpression",
  "PrivateIdentifier",
]);

function parseOptions(name, fallback) {
  const values = [];
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === `--${name}`) {
      values.push(process.argv[i + 1]);
      i++;
    }
  }
  return values.length > 0 || fallback === undefined ? values : fallback;
}

function option(name, fallback) {
  const values = parseOptions(name, undefined);
  return values[0] ?? fallback;
}

const limitRaw = option("limit", undefined);
const limit = limitRaw === undefined ? undefined : Number(limitRaw);
const selectedPackages = parseOptions("package", []);
const workers = Math.max(
  1,
  Number(option("workers", String(Math.min(4, availableParallelism())))) || 1,
);
const timeoutMs = Math.max(100, Number(option("timeout", "5000")) || 5000);
const maxUnpacked = Math.max(
  1024,
  Number(option("max-unpacked", "4000000")) || 4_000_000,
);
const reportFile = option("report", undefined);
const minPackages = Math.max(
  0,
  Number(option("min-packages", limit !== undefined ? "0" : "1000")) || 0,
);
const downloadConcurrency = Math.max(
  1,
  Number(option("download-concurrency", "16")) || 16,
);
const batchSize = Math.max(1, Number(option("batch-size", "60")) || 60);
const maxFilesPerPackage = Math.max(1, Number(option("max-files", "50")) || 50);
const maxFunctionsPerPackage = Math.max(
  1,
  Number(option("max-functions", "6")) || 6,
);
const maxFailures = Math.max(0, Number(option("max-failures", "0")) || 0);

const adapter = new AcornParserAdapter();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchBuffer(url, timeout = 30_000, retries = 2) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/octet-stream" },
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(200 * (attempt + 1));
    }
  }
  throw lastError;
}

async function fetchManifest(name, version) {
  const url = `${REGISTRY}/${name.replace("/", "%2f")}/${version}`;
  let lastError;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(200 * (attempt + 1));
    }
  }
  throw lastError;
}

function readTarString(buffer, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buffer[end] !== 0) end++;
  return buffer.subarray(offset, end).toString("utf8");
}

/** 在内存中解析 npm tarball，只保留 JS 文件与 package.json。 */
function extractTarball(tarball) {
  let data = tarball;
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    data = gunzipSync(data);
  }
  const files = [];
  let packageJson;
  let offset = 0;
  while (offset + 512 <= data.length) {
    const nameField = readTarString(data, offset, 100);
    if (nameField === "") break;
    const sizeText = readTarString(data, offset + 124, 12).trim();
    const size = Number.parseInt(sizeText || "0", 8) || 0;
    const type = data[offset + 156];
    const prefix = readTarString(data, offset + 345, 155);
    const name = prefix ? `${prefix}/${nameField}` : nameField;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > data.length) break;

    if (type === 0 || type === 48) {
      if (/(?:^|\/)package\.json$/.test(name) && size <= 200_000) {
        try {
          packageJson = JSON.parse(
            data.subarray(dataStart, dataEnd).toString("utf8"),
          );
        } catch {
          // package.json 损坏不影响其他 JS 文件筛选。
        }
      } else if (
        /\.(?:js|mjs|cjs)$/i.test(name) &&
        !/\.d\.(?:ts|mts|cts)$/i.test(name) &&
        size <= 300_000
      ) {
        files.push({
          path: name,
          text: data.subarray(dataStart, dataEnd).toString("utf8"),
        });
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  files.sort((a, b) => {
    const aEntry = /(?:^|\/)(?:index|main|dist)\b/.test(a.path) ? 0 : 1;
    const bEntry = /(?:^|\/)(?:index|main|dist)\b/.test(b.path) ? 0 : 1;
    return aEntry - bEntry || a.text.length - b.text.length;
  });
  return {
    files: files.slice(0, maxFilesPerPackage),
    packageType: packageJson?.type === "module" ? "module" : "commonjs",
  };
}

function hasUseStrict(ast) {
  for (const statement of ast.body ?? []) {
    if (statement?.type !== "ExpressionStatement") return false;
    const expression = statement.expression;
    if (
      expression?.type !== "Literal" ||
      typeof expression.value !== "string"
    ) {
      return false;
    }
    if (expression.value === "use strict") return true;
  }
  return false;
}

/** 成员表达式的静态属性名（非计算键或字符串字面量键）。 */
function staticPropertyName(node) {
  const property = node.property;
  if (!property) return undefined;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return undefined;
}

/** 扫描函数 AST，过滤会访问宿主上下文或不适合差分执行的节点。 */
function hasUnsafeSyntax(node) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) => hasUnsafeSyntax(item));
  }
  if (typeof node.type === "string") {
    if (UNSAFE_NODE_TYPES.has(node.type)) return true;
    if (node.type === "Identifier" && node.name === "arguments") {
      return true;
    }
    if (node.type === "MemberExpression") {
      const propertyName = staticPropertyName(node);
      // Error.stack 依赖宿主调用栈文本，VM 与原生不可能逐字一致。
      if (propertyName === "stack") return true;
      if (
        propertyName === "random" &&
        node.object?.type === "Identifier" &&
        node.object.name === "Math"
      ) {
        return true;
      }
    }
  }
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "loc" || key === "range") {
      continue;
    }
    if (hasUnsafeSyntax(node[key])) return true;
  }
  return false;
}

function parseFile(text, preferredSourceType) {
  const attempts =
    preferredSourceType === "module"
      ? ["module", "script"]
      : ["script", "module"];
  let lastError;
  for (const sourceType of attempts) {
    try {
      const parsed = adapter.parse(text, {
        sourceType,
        ecmaVersion: "latest",
        preserveComments: false,
      });
      return {
        ast: parsed.ast,
        strict: sourceType === "module" || hasUseStrict(parsed.ast),
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function functionLabel(node, file) {
  if (node.id && typeof node.id.name === "string") return node.id.name;
  const shortFile = file.split("/").slice(-2).join("/");
  return `<anonymous@${shortFile}:${node.start ?? 0}>`;
}

function preparePackage(pkg) {
  return (async () => {
    const ignored = {};
    const ignore = (reason) => {
      ignored[reason] = (ignored[reason] ?? 0) + 1;
    };
    const result = {
      name: pkg.name,
      version: pkg.version,
      items: [],
      ignored,
      files: 0,
      networkErrors: [],
    };
    let manifest;
    try {
      manifest = await fetchManifest(pkg.name, pkg.version);
    } catch (error) {
      ignore("manifestError");
      result.networkErrors.push({
        name: pkg.name,
        version: pkg.version,
        reason: `manifestError:${String(error?.message ?? error)}`,
      });
      return result;
    }
    const tarballUrl = manifest?.dist?.tarball;
    if (typeof tarballUrl !== "string") {
      ignore("missingTarball");
      result.networkErrors.push({
        name: pkg.name,
        version: pkg.version,
        reason: "missingTarball",
      });
      return result;
    }
    const unpackedSize = Number(manifest?.dist?.unpackedSize) || 0;
    if (unpackedSize > maxUnpacked) {
      ignore("tooLarge");
      return result;
    }
    let tarball;
    try {
      tarball = await fetchBuffer(tarballUrl);
    } catch (error) {
      ignore("tarballError");
      result.networkErrors.push({
        name: pkg.name,
        version: pkg.version,
        reason: `tarballError:${String(error?.message ?? error)}`,
      });
      return result;
    }
    if (tarball.length > maxUnpacked) {
      ignore("tooLarge");
      return result;
    }
    let extracted;
    try {
      extracted = extractTarball(tarball);
    } catch (error) {
      ignore("extractError");
      result.networkErrors.push({
        name: pkg.name,
        version: pkg.version,
        reason: `extractError:${String(error?.message ?? error)}`,
      });
      return result;
    }
    result.files = extracted.files.length;
    if (extracted.files.length === 0) {
      ignore("noJsFiles");
      return result;
    }

    for (const file of extracted.files) {
      if (result.items.length >= maxFunctionsPerPackage) break;
      let parsed;
      try {
        const ext = file.path
          .slice(file.path.lastIndexOf(".") + 1)
          .toLowerCase();
        const preferred =
          ext === "mjs"
            ? "module"
            : ext === "cjs"
              ? "script"
              : extracted.packageType;
        parsed = parseFile(file.text, preferred);
      } catch {
        ignore("parseError");
        continue;
      }
      let functions;
      try {
        functions = collectFunctions(parsed.ast);
      } catch {
        ignore("collectError");
        continue;
      }
      for (const node of functions) {
        if (result.items.length >= maxFunctionsPerPackage) break;
        if (node.async || node.generator) {
          ignore("asyncOrGenerator");
          continue;
        }
        if (typeof node.start !== "number" || typeof node.end !== "number") {
          ignore("missingRange");
          continue;
        }
        const snippet = file.text.slice(node.start, node.end).trim();
        if (snippet.length === 0 || snippet.length > 2000) {
          ignore("tooLargeFunction");
          continue;
        }
        if (hasUnsafeSyntax(node)) {
          ignore("unsafeSyntax");
          continue;
        }
        let compiled;
        try {
          compiled = compileFunctionNode(node, 0, parsed.strict);
        } catch {
          ignore("compileError");
          continue;
        }
        const unresolved = [...(compiled.unresolved ?? [])];
        if (unresolved.some((name) => !SAFE_GLOBALS.has(name))) {
          ignore("externalReference");
          continue;
        }
        result.items.push({
          file: file.path,
          label: functionLabel(node, file.path),
          strict: parsed.strict,
          snippet,
          module: compiled.module,
          arity: Math.min(node.params?.length ?? 0, 8),
        });
      }
    }
    if (result.items.length === 0) ignore("noTestableFunctions");
    return result;
  })();
}

/** 限制并发执行异步任务。 */
async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, run),
  );
  return results;
}

class WorkerSlot {
  constructor() {
    this.worker = null;
    this.pending = null;
    this.timer = null;
    this.queue = [];
    this.busy = false;
  }

  spawn() {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_FILE);
    worker.on("message", (message) => {
      if (this.worker !== worker || !this.pending) return;
      const pending = this.pending;
      this.pending = null;
      clearTimeout(this.timer);
      this.timer = null;
      pending.resolve(message);
    });
    const fail = (reason) => {
      // 旧 worker 终止事件可能在新 worker 已创建后才到达；此时不能误把
      // 新任务标记为 workerExit，也不能清空新 worker 的 pending。
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        clearTimeout(this.timer);
        this.timer = null;
        pending.resolve({ status: reason });
      }
    };
    worker.on("error", (error) => fail(`workerError:${String(error)}`));
    worker.on("exit", (code) => fail(`workerExit:${code}`));
    this.worker = worker;
    return worker;
  }

  run(task) {
    return new Promise((resolve) => {
      this.queue.push({ task, resolve });
      void this.pump();
    });
  }

  async pump() {
    if (this.busy || this.queue.length === 0) return;
    this.busy = true;
    const item = this.queue.shift();
    try {
      const result = await this.runNow(item.task);
      item.resolve(result);
    } finally {
      this.busy = false;
      if (this.queue.length > 0) void this.pump();
    }
  }

  runNow(task) {
    const worker = this.spawn();
    return new Promise((resolve) => {
      this.pending = { resolve };
      this.timer = setTimeout(() => {
        if (this.worker === worker) this.worker = null;
        const pending = this.pending;
        this.pending = null;
        this.timer = null;
        worker.terminate().catch(() => undefined);
        pending?.resolve({ status: "timeout" });
      }, timeoutMs);
      try {
        worker.postMessage(task);
      } catch (error) {
        if (this.worker === worker) this.worker = null;
        const pending = this.pending;
        this.pending = null;
        clearTimeout(this.timer);
        this.timer = null;
        worker.terminate().catch(() => undefined);
        pending?.resolve({ status: `postMessageError:${String(error)}` });
      }
    });
  }
}

async function main() {
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8"));
  } catch (error) {
    throw new Error(`无法读取 ${SNAPSHOT_FILE}: ${String(error)}`, {
      cause: error,
    });
  }
  let packages = Array.isArray(snapshot?.packages) ? snapshot.packages : [];
  if (selectedPackages.length > 0) {
    packages = packages.filter((pkg) => selectedPackages.includes(pkg.name));
  }
  if (limit !== undefined && Number.isFinite(limit)) {
    packages = packages.slice(0, Math.max(0, limit));
  }
  if (packages.length === 0) throw new Error("没有可运行的包");

  const slots = Array.from({ length: workers }, () => new WorkerSlot());
  let slotCursor = 0;
  async function executePackage(task) {
    // 选择当前空闲槽位：用 round-robin 即可，每个槽位内部串行。
    const slot = slots[slotCursor++ % slots.length];
    return slot.run(task);
  }

  const summary = {
    snapshotPackages: snapshot.packages?.length ?? 0,
    selectedPackages: packages.length,
    downloadedPackages: 0,
    testedPackages: 0,
    testedFunctions: 0,
    testedCases: 0,
    failedFunctions: 0,
    failedCases: 0,
    failures: [],
    ignored: {},
    packageIgnored: {},
    timedOutPackages: [],
    errors: [],
    networkErrors: [],
    semanticRegression: false,
  };
  const startedAt = Date.now();

  for (let offset = 0; offset < packages.length; offset += batchSize) {
    const batch = packages.slice(offset, offset + batchSize);
    const prepared = await mapLimit(batch, downloadConcurrency, (pkg) =>
      preparePackage(pkg),
    );
    const tasks = [];
    for (const pkg of prepared) {
      for (const [reason, count] of Object.entries(pkg.ignored)) {
        summary.packageIgnored[reason] =
          (summary.packageIgnored[reason] ?? 0) + count;
      }
      if (Array.isArray(pkg.networkErrors)) {
        summary.networkErrors.push(...pkg.networkErrors);
      }
      if (pkg.files > 0) summary.downloadedPackages++;
      if (pkg.items.length === 0) continue;
      tasks.push({
        id: tasks.length + offset,
        pkg,
      });
    }
    if (tasks.length > 0) {
      const results = await Promise.all(
        tasks.map((task) =>
          executePackage({
            id: task.id,
            items: task.pkg.items.map((item) => ({
              file: `${task.pkg.name}@${task.pkg.version}/${item.file}`,
              name: item.label,
              strict: item.strict,
              snippet: item.snippet,
              module: item.module,
              arity: item.arity,
            })),
          }),
        ),
      );
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const task = tasks[i];
        if (result.status === "ok") {
          if (result.testedFunctions > 0) summary.testedPackages++;
          summary.testedFunctions += result.testedFunctions ?? 0;
          summary.testedCases += result.testedCases ?? 0;
          summary.failedFunctions += result.failedFunctions ?? 0;
          summary.failedCases += result.failedCases ?? 0;
          for (const failure of result.failures ?? []) {
            if (maxFailures === 0 || summary.failures.length < maxFailures) {
              summary.failures.push(failure);
            }
          }
          for (const [reason, count] of Object.entries(result.ignored ?? {})) {
            summary.ignored[reason] = (summary.ignored[reason] ?? 0) + count;
          }
          continue;
        }
        const reason =
          result.status === "timeout" ? "timeout" : `worker:${result.status}`;
        summary.ignored[reason] = (summary.ignored[reason] ?? 0) + 1;
        if (result.status === "timeout") {
          summary.timedOutPackages.push({
            name: task.pkg.name,
            version: task.pkg.version,
            functions: task.pkg.items.length,
          });
        } else {
          summary.errors.push({
            name: task.pkg.name,
            version: task.pkg.version,
            reason: result.status,
          });
        }
      }
    }
    console.log(
      `进度: ${Math.min(offset + batch.length, packages.length)}/${packages.length} 包，` +
        `已测包=${summary.testedPackages} 函数=${summary.testedFunctions} 用例=${summary.testedCases} 失败=${summary.failedCases}`,
    );
  }

  for (const slot of slots) {
    slot.worker?.terminate().catch(() => undefined);
  }

  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  summary.elapsedSeconds = elapsedSeconds;
  summary.minPackages = minPackages;
  summary.minPackagesSatisfied = summary.testedPackages >= minPackages;
  summary.semanticRegression = summary.failedCases > 0;

  console.log("");
  console.log(`真实 npm 包回归测试完成（${elapsedSeconds.toFixed(1)}s）`);
  console.log(`  快照包数: ${summary.snapshotPackages}`);
  console.log(`  本次选择: ${summary.selectedPackages}`);
  console.log(`  下载解析包: ${summary.downloadedPackages}`);
  console.log(`  有可测函数的包: ${summary.testedPackages}`);
  console.log(`  差分函数: ${summary.testedFunctions}`);
  console.log(`  差分用例: ${summary.testedCases}`);
  console.log(`  失败用例: ${summary.failedCases}`);
  console.log(
    `  最低包数门槛: ${minPackages}（${summary.minPackagesSatisfied ? "通过" : "未通过"}）`,
  );
  const ignoredEntries = Object.entries(summary.packageIgnored);
  if (ignoredEntries.length > 0) {
    console.log(
      `  包级忽略: ${ignoredEntries
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ")}`,
    );
  }
  const itemIgnoredEntries = Object.entries(summary.ignored);
  if (itemIgnoredEntries.length > 0) {
    console.log(
      `  函数/执行忽略: ${itemIgnoredEntries
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ")}`,
    );
  }
  if (summary.timedOutPackages.length > 0) {
    console.log(
      `  超时包: ${summary.timedOutPackages
        .map((item) => `${item.name}@${item.version}(${item.functions})`)
        .join(", ")}`,
    );
  }
  if (summary.failures.length > 0) {
    console.log("  首批失败样例:");
    for (const failure of summary.failures.slice(0, 10)) {
      console.log(
        `    - ${failure.file} :: ${failure.name} [variant=${failure.variant}]`,
      );
      console.log(`      native=${JSON.stringify(failure.native)}`);
      console.log(`      vm=${JSON.stringify(failure.vm)}`);
    }
  }
  if (reportFile) {
    writeFileSync(reportFile, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`  报告: ${reportFile}`);
  }
  // 语义回归只看差分失败；网络失败与超时单独记录，不计入 failedCases。
  if (summary.failedCases > 0 || !summary.minPackagesSatisfied) {
    process.exitCode = 1;
  }
}

await main();
