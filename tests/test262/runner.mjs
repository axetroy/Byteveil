/**
 * Test262 运行器（复用官方 Test262 子模块或本仓库 fixtures）。
 *
 * 两种模式：
 *   --mode differential（默认）：虚拟化用 fallback:"native"，比较原生/虚拟化是否一致。
 *   --mode vm：真正把用例虚拟化后跑在 VM 上；编译失败记为 unsupported（不回退原生），
 *              运行期抛错/结果与原生不一致记为 mismatch。unsupported 可写入忽略列表逐个消化。
 *
 * 用法：
 *   node tests/test262/runner.mjs --root test262 --mode vm --filter test/language/expressions/
 *   node tests/test262/runner.mjs --root test262 --mode vm   # 全量（需先初始化子模块）
 *
 * 全量逐文件记录：
 *   node tests/test262/runner.mjs --root test262 --mode vm \
 *     --per-file test262-results.jsonl --summary-out test262-summary.json
 *
 * 会读取 frontmatter 与 harness（assert.js + includes），默认跳过 module/async 用例。
 * 依赖已构建的 packages/core/dist（先 `pnpm run build`）。
 *
 * 并发与隔离（--concurrency N）：
 *   --exec inprocess（默认）：worker 线程池，同进程并行，spawn 开销最低；
 *                             每个用例独立 vm realm（propertyHelper 会删内置属性，realm 必须隔离）。
 *   --exec process：独立子进程池，各自独立堆 + OS 级崩溃隔离，吞吐略优，
 *                   适合长跑全量（单进程 OOM 不会连坐其他切片）。
 *   两种模式都由主线程统一「预取读盘 + 按 chunk 动态派发」（work-stealing）：
 *     - 预取：主线程提前 readFile，与执行单元计算重叠，隐藏 I/O 延迟；
 *     - 削尾：chunk 粒度动态分配，超大用例不再让静态切片尾部空转（--chunk 调粒度）。
 *   执行单元崩溃后「用已完成集合续跑剩余文件」，连续失败才回退主线程串行，
 *   因此不会把用例错记为 error。worker 堆上限按可用内存/并发数自适应，避免多单元叠加 OOM。
 */

import { readFile, readdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync, appendFileSync } from "node:fs";
import { execFileSync, fork } from "node:child_process";
import vm from "node:vm";
import { tmpdir, cpus, freemem } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { obfuscate } from "../../packages/core/dist/index.js";
import { versionOf } from "./versions.mjs";

// 同进程模式下，异步用例的 rejection 可能在 runInContext 返回后才触发；
// 吞掉未处理拒绝，避免一个用例拖垮整轮（结果以同步部分判定）。
process.on("unhandledRejection", () => {});

/** 同进程执行源码（node:vm）。共享 context 仅用于 --shared-realm 模式。 */
let sharedSandbox;

/** 创建（或复用）vm context。fresh=true 时每次新建独立 realm。 */
function createSandbox() {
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
  // 注意：不要显式设置 sandbox.globalThis —— 那会覆盖 context 的真实全局对象。
  vm.createContext(sandbox);
  return sandbox;
}

/** 已注入过 prelude 的共享 sandbox（避免重复执行 harness）。 */
const injectedPreludes = new Set();

/**
 * harness 预编译缓存：同一份 prelude 只编译一次，之后可在任意新 realm 中直接执行。
 * 编译（parse + codegen）比执行更贵，而 test262 的 harness 组合高度重复，
 * 因此这里按 prelude 文本缓存 vm.Script，既省编译又保留「每用例独立 realm」的隔离性。
 */
const preludeScriptCache = new Map();

function getPreludeScript(prelude) {
  let script = preludeScriptCache.get(prelude);
  if (!script) {
    script = new vm.Script(prelude, { filename: "harness.js" });
    preludeScriptCache.set(prelude, script);
  }
  return script;
}

/**
 * 同进程执行源码（node:vm）。
 * @param {string} source - 测试源码
 * @param {boolean} fresh - 是否新建 context（false 时用共享 context）
 * @param {string} prelude - harness 代码（字符串形式）
 */
function runInProcess(source, fresh = false, prelude = "") {
  if (!fresh && !sharedSandbox) {
    sharedSandbox = createSandbox();
    injectedPreludes.clear();
  }
  const sandbox = fresh ? createSandbox() : sharedSandbox;
  try {
    if (prelude && (fresh || !injectedPreludes.has(prelude))) {
      // 预编译脚本可在不同 context 中重复执行，语义与 vm.runInContext 一致。
      getPreludeScript(prelude).runInContext(sandbox, {
        timeout: 5000,
        filename: "harness.js",
      });
      if (!fresh) injectedPreludes.add(prelude);
    }
    vm.runInContext(source, sandbox, {
      timeout: 5000,
      filename: "test262.js",
    });
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: String((err && err.stack) || err) };
  }
}

/** 解析 Test262 frontmatter（以 /*--- 开始、以 ---* / 结束的块注释，允许前置版权注释）。 */
function parseFrontmatter(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return { flags: [], features: [], includes: [], body: source };
  const yamlStart = start + 4;
  const end = source.indexOf("---*/", yamlStart);
  if (end < 0) return { flags: [], features: [], includes: [], body: source };
  const yaml = source.slice(yamlStart, end);
  const body = source.slice(end + 5);
  const list = (key) => {
    const m = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(yaml);
    if (!m) return [];
    return m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  };
  return {
    flags: list("flags"),
    features: list("features"),
    includes: list("includes"),
    body,
  };
}

/** harness 文件内容缓存，避免逐用例重复读盘。 */
const harnessCache = new Map();

async function loadHarness(root, includes = []) {
  if (!root) return "";
  const dir = join(root, "harness");
  const names = ["assert.js", ...includes];
  const parts = [];
  for (const name of names) {
    let text = harnessCache.get(name);
    if (text === undefined) {
      try {
        text = await readFile(join(dir, name), "utf8");
      } catch {
        text = "";
      }
      harnessCache.set(name, text);
    }
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

function runNode(file) {
  try {
    // 用 -e + 直接 eval 执行，使顶层 this 为 globalThis（与 test262 期望一致，
    // 避免 Node CJS 包装把顶层 this 变成 module.exports）。
    execFileSync(
      process.execPath,
      ["-e", "eval(require('fs').readFileSync(process.argv[1],'utf8'))", file],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message) };
  }
}

/** 读取忽略列表：每行一个 glob（`*` 通配），`/` 开头视为正则。 */
export async function loadIgnore(file) {
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { patterns: [], reasons: [] };
  }
  const patterns = [];
  const reasons = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // `@reason <substring>`：按编译错误信息忽略（覆盖整类语法，含新增文件）。
    if (line.startsWith("@reason ")) {
      reasons.push(line.slice("@reason ".length).trim());
      continue;
    }
    patterns.push(line);
  }
  return { patterns, reasons };
}

/** 判断相对路径是否命中忽略规则。 */
function isIgnored(relPath, patterns) {
  const posix = relPath.split("\\").join("/");
  for (const p of patterns) {
    if (p.startsWith("/")) {
      try {
        if (new RegExp(p.slice(1)).test(posix)) return true;
      } catch {
        // 无效正则忽略
      }
    } else {
      const re = new RegExp(
        "^" + p.split("*").map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
      );
      if (re.test(posix)) return true;
    }
  }
  return false;
}

export async function runFile(file, root, options = {}) {
  const mode = options.mode ?? "differential";
  // exec!==inprocess 时才需要落盘目录；同进程模式无需临时目录，省掉每文件的 mkdtemp/rm。
  const needDir = (options.exec ?? "inprocess") !== "inprocess";
  const dir = needDir ? (options.dir ?? (await mkdtemp(join(tmpdir(), "bv262-")))) : undefined;
    const ownDir = needDir && !options.dir;
    try {
      // options.raw 由主线程预取时传入（字符串）；为 undefined 时自行读盘
      // （预取失败或单线程路径），保证错误行为与原来一致。
      const raw =
        options.raw !== undefined ? options.raw : await readFile(file, "utf8");
      // 跳过超大用例（避免单个文件撑爆 worker 堆）。读后再判长度，省一次 stat 系统调用。
    if (raw.length > 1_000_000) {
      return { file, status: "skip", reason: "too-large" };
    }
    const { flags, features, includes, body } = parseFrontmatter(raw);
    const harness = root ? await loadHarness(root, includes) : "";

    // 按 features 过滤（开发时只跑某个特性）。
    if (options.features && !features.includes(options.features)) {
      return { file, status: "skip", reason: `feature:${options.features}` };
    }

    // ES 版本分组：不属于目标版本的用例记为 out（不计入 total）。
    if (options.version && versionOf(features) !== Number(options.version)) {
      // 不在本次版本范围内：记为 out（不计入 total）。
      return { file, status: "out", reason: `version:${versionOf(features)}` };
    }

    // ES5 模式：带任意 features 标签的用例视为 ES6+，记为 out（不计入 total）。
    if (options.es5 && features.length > 0) {
      // 非 ES5（带 features 标签）：记为 out（不计入 total）。
      return { file, status: "out", reason: `es5:${features.join(",")}` };
    }

    // 跳过 module / async 用例（需要 ESM/异步 harness，暂不支持）。
    if (flags.includes("module") || flags.includes("async")) {
      return { file, status: "skip", reason: flags.join(",") };
    }

    // 最小 $262 宿主桩：部分 harness（detachArrayBuffer/atomicsHelper）依赖它。
    const hostStub =
      'var $262 = $262 || { agent: { getReport: function(){return {};}, broadcast: function(){}, start: function(){}, stop: function(){} }, gc: function(){}, detachArrayBuffer: function(){} };\n' +
      'var Test262Error = Test262Error || function Test262Error(m){ this.message = m || ""; };\n' +
      'Test262Error.prototype = Object.create(Error.prototype);\n' +
      'var $DONOTE = $DONOTE || function(){};\n';
    const strictPrefix = flags.includes("strict") ? '"use strict";\n' : "";
    // harness 与测试同一 realm 的全局作用域（模拟 test262 官方 runner：
    // harness 先于测试执行，测试通过全局名访问 assert / verifyProperty 等）。
    const prelude = hostStub + harness;
    const source = strictPrefix + body;

    // vm 模式默认把顶层脚本包进函数并虚拟化它，使测试主体真正在 VM 执行
    // （否则 obfuscate 会优先虚拟化 harness 里的 assert 等函数，测试逻辑仍跑原生）。
    const wrapMain = mode === "vm" && options.wrapMain !== false;
    const targetSource = wrapMain
      ? strictPrefix +
        "(function __bv_main(){\n" +
        body +
        "\n}).call(globalThis);"
      : source;
    const targetName = wrapMain ? "__bv_main" : undefined;

    const exec = options.exec ?? "inprocess";
    // vm 模式下默认每个用例独立 realm：test262 的 propertyHelper 会删除属性来验证
    // configurable，同一 realm 内先跑 native 再跑 VM 会互相污染（如 String.prototype.big.name 被删）。
    const freshRealm = options.freshRealm ?? mode === "vm";
    const runSource = async (src, name) => {
      if (exec === "inprocess") return runInProcess(src, freshRealm, prelude);
      const f = join(dir, name);
      await writeFile(f, prelude + "\n" + src);
      return runNode(f);
    };

    const native = await runSource(source, "native.js");

    let vm = { ok: true, error: "" };
    let compileError = "";
    try {
      // vm 模式：编译失败即 unsupported，不回退原生。
      // 非 module 用例按 script（sloppy）解析，避免把 sloppy 脚本误判为严格模式。
      const { code } = obfuscate(targetSource, {
        fallback: mode === "vm" ? "error" : "native",
        format: "iife",
        sourceType: flags.includes("module") ? "module" : "script",
        functionName: targetName,
      });
      vm = await runSource(code, "vm.js");
    } catch (err) {
      compileError = String(err.message || err);
      vm = { ok: false, error: `compile: ${compileError}` };
    }

    let status;
    if (mode === "vm") {
      if (!native.ok && (compileError || !vm.ok)) status = "pass"; // 预期失败（negative）
      else if (compileError) {
        // 按 ignore.txt 的 @reason 忽略整类不支持语法（忽略仍计入 total）。
        const reason = (options.ignoreReasons ?? []).find((r) =>
          compileError.includes(r),
        );
        status = reason ? "ignored" : "unsupported";
      } else if (native.ok && !vm.ok) status = "mismatch";
      else if (native.ok && vm.ok) status = "pass";
      else status = "mismatch"; // 原生失败但 VM 通过
    } else {
      status =
        native.ok && vm.ok
          ? "pass"
          : native.ok && !vm.ok
            ? "mismatch"
            : "native-fail";
    }
    return { file, status, native, vm, compileError };
  } finally {
    if (ownDir) await rm(dir, { recursive: true, force: true });
  }
}

async function collect(dir, filter) {
  const out = [];
  // 统一为 POSIX 分隔符，避免 Windows 路径导致 --filter 匹配失败。
  const needle = filter ? filter.split("\\").join("/") : undefined;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "harness" || entry.name === "support") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collect(full, filter)));
    else if (entry.name.endsWith(".js")) {
      if (!needle || full.split("\\").join("/").includes(needle)) out.push(full);
    }
  }
  return out;
}

/**
 * 动态工作窃取执行池：主线程预取读盘 + 按 chunk 动态派发，执行单元空闲即领新活。
 *
 * - 预取（I/O 重叠）：主线程提前 readFile 并随 chunk 下发，与执行单元的计算重叠，
 *   把原本串在 worker 内的读盘延迟藏到计算背后（libuv 线程池在 worker 计算时不再空转）。
 * - 工作窃取（削尾）：chunk 粒度动态分配，超大用例不再让静态切片尾部空转。
 * - 崩溃隔离：执行单元崩溃只重建自己；未完成文件按尝试次数重入队，连续失败退回主线程串行，
 *   任何执行单元崩溃都不会把用例错记为 error，也不连坐其他单元。
 *
 * @param {string[]} tasks 待执行文件（绝对路径，已过滤 done/ignored）
 * @param {object} cfg { root, plainOptions, concurrency, chunkSize, heapCapMb, useProcesses, track, fallback }
 */
function runPool(tasks, cfg) {
  const {
    root,
    plainOptions,
    concurrency,
    chunkSize,
    heapCapMb,
    useProcesses,
    track,
    fallback,
  } = cfg;
  const workerUrl = new URL("./runner.worker.mjs", import.meta.url);
  const childUrl = new URL("./runner.child.mjs", import.meta.url);

  if (!tasks.length) return Promise.resolve();

  return new Promise((resolve) => {
    const completed = new Set();
    const attempts = new Map();
    const queue = tasks.slice();
    let qi = 0;
    const ready = [];
    const slots = [];
    const inflight = new Map();
    let producerBusy = false;
    let settled = false;
    let seq = 0;
    // 预取深度：至少 2 块，保证主线程读盘能跑在计算前面。
    const MAX_READY = Math.max(2, concurrency * 2);

    const finish = () => {
      if (settled) return;
      settled = true;
      for (const slot of slots) {
        try {
          slot.dispose();
        } catch {
          // 忽略回收异常
        }
      }
      resolve();
    };

    // 全部文件已派发且执行完（无在途、无就绪、读盘空闲）才收尾。
    const checkDone = () => {
      if (settled || producerBusy) return;
      if (qi >= queue.length && ready.length === 0 && inflight.size === 0) finish();
    };

    // 主线程预取：提前读盘并切成 chunk，与执行单元计算重叠。
    // 注意：produce 只在「还有可读且 ready 未满」时才被调用，避免无 await 边界的同步递归。
    const produce = async () => {
      if (producerBusy || settled) return;
      producerBusy = true;
      try {
        while (qi < queue.length && ready.length < MAX_READY) {
          // 块内并行读盘：单线程主进程若逐文件 await 会退化为串行 I/O，
          // 这里一次并发读完整块，让 libuv 线程池跑满并与执行单元计算重叠。
          const files = queue.slice(qi, qi + chunkSize);
          qi += files.length;
          const raws = await Promise.all(
            files.map((f) =>
              readFile(f, "utf8").catch(() => undefined),
            ),
          );
          const chunk = files.map((file, i) => ({ file, raw: raws[i] }));
          ready.push(chunk);
        }
      } finally {
        producerBusy = false;
      }
      pump();
    };

    // 单一驱动：先派发就绪 chunk，再在需要时触发预取；避免 produce/dispatch 互相同步递归。
    const pump = () => {
      if (settled) return;
      dispatch();
      if (qi < queue.length && ready.length < MAX_READY) produce();
      else checkDone();
    };

    const dispatch = () => {
      if (settled) return;
      for (const slot of slots) {
        if (slot.dead || inflight.has(slot.id)) continue;
        if (ready.length === 0) break;
        const chunk = ready.shift();
        inflight.set(slot.id, chunk);
        slot.send({ type: "run", root, options: plainOptions, chunk });
      }
    };

    const onMessage = (slot, m) => {
      if (!m || slot.dead || settled) return;
      if (m.type === "result") {
        completed.add(m.result.file);
        track(m.result);
        return;
      }
      if (m.type === "chunk-done" || m.type === "batch-done") {
        inflight.delete(slot.id);
        pump();
      }
    };

    const onCrash = (slot) => {
      if (slot.dead || settled) return;
      slot.dead = true;
      const chunk = inflight.get(slot.id);
      inflight.delete(slot.id);
      if (chunk) {
        const stuck = [];
        for (const { file } of chunk) {
          if (completed.has(file)) continue;
          attempts.set(file, (attempts.get(file) || 0) + 1);
          if (attempts.get(file) >= 2) stuck.push(file);
          else queue.push(file);
        }
        // 连续崩溃（多为堆上限不足）的文件退回主线程串行，宁可慢也不把用例错记为 error。
        for (const file of stuck) {
          void Promise.resolve(fallback(file)).then((r) => {
            if (r && !settled) {
              completed.add(r.file);
              track(r);
            }
            pump();
          });
        }
      }
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      // 崩溃不连坐：补一个新执行单元继续。
      spawnSlot();
      pump();
    };

    const spawnSlot = () => {
      const id = seq++;
      const slot = { id, dead: false, send: null, dispose: null };
      slots.push(slot);
      if (useProcesses) {
        const child = fork(childUrl, [], {
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        });
        slot.send = (m) => child.send(m);
        slot.dispose = () => {
          try {
            child.removeAllListeners();
            child.disconnect();
          } catch {
            // 忽略
          }
          try {
            child.kill();
          } catch {
            // 忽略
          }
        };
        child.on("message", (m) => onMessage(slot, m));
        child.on("exit", () => onCrash(slot));
        child.on("error", () => onCrash(slot));
      } else {
        const w = new Worker(workerUrl, {
          resourceLimits: { maxOldGenerationSizeMb: heapCapMb, stackSizeMb: 32 },
        });
        slot.send = (m) => w.postMessage(m);
        slot.dispose = () => {
          void w.terminate();
        };
        w.on("message", (m) => onMessage(slot, m));
        w.on("error", () => onCrash(slot));
        w.on("exit", () => onCrash(slot));
      }
    };

    const n = Math.min(concurrency, Math.max(1, tasks.length));
    for (let i = 0; i < n; i++) spawnSlot();
    pump();
  });
}

export async function runDir(root, filter, options = {}) {
  let files = await collect(root, filter);
  if (options.limit) files = files.slice(0, options.limit);
  const ignore = options.ignore ?? { patterns: [], reasons: [] };
  const done = options.doneSet ?? new Set();
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const dir = concurrency === 1 ? await mkdtemp(join(tmpdir(), "bv262-")) : undefined;
  const results = [];

  const handle = async (file) => {
    const rel = relative(root, file).split("\\").join("/");
    if (done.has(rel)) return null;
    let result;
    if (isIgnored(rel, ignore.patterns)) {
      result = { file, status: "ignored", reason: rel };
    } else {
      try {
        result = await runFile(file, root, {
          ...options,
          dir,
          ignoreReasons: ignore.reasons,
        });
      } catch (err) {
        // 单例异常不中断整轮。
        result = { file, status: "error", error: String(err.stack || err) };
      }
    }
    if (options.onResult) await options.onResult(result);
    return result;
  };

  const execMode = options.exec ?? "inprocess";
  // inprocess：worker 线程（同进程、共享地址空间）；process：独立子进程（独立堆、崩溃隔离）。
  const useWorkers = concurrency > 1 && execMode === "inprocess";
  const useProcesses = concurrency > 1 && execMode === "process";
  if (useWorkers || useProcesses) {
    const plainOptions = {
      mode: options.mode,
      exec: "inprocess",
      wrapMain: options.wrapMain,
      features: options.features,
      es5: options.es5,
      version: options.version,
      freshRealm: options.freshRealm,
      ignoreReasons: ignore.reasons,
    };
    // 先过滤已完成/忽略：忽略项直接产出结果，不进入执行池。
    const tasks = [];
    for (const file of files) {
      const rel = relative(root, file).split("\\").join("/");
      if (done.has(rel)) continue;
      if (isIgnored(rel, ignore.patterns)) {
        const r = { file, status: "ignored", reason: rel };
        results.push(r);
        if (options.onResult) await options.onResult(r);
        continue;
      }
      tasks.push(file);
    }
    // 每个执行单元的堆上限按「可用内存 / 并发数」自适应，避免多单元叠加把机器打爆
    // （固定 2GB × 16 worker 在 16 核机器上必然 OOM）。
    const heapCapMb = Math.max(
      512,
      Math.min(2048, Math.floor((freemem() * 0.6) / concurrency / 1024 / 1024)),
    );
    const track = (m) => {
      results.push(m);
      if (options.onResult) options.onResult(m);
    };
    // chunk 粒度：太小则 IPC 占比高，太大则削尾效果差；默认 16，可用 --chunk 调。
    const chunkSize = Math.max(1, options.chunkSize ?? 16);
    await runPool(tasks, {
      root,
      plainOptions,
      concurrency,
      chunkSize,
      heapCapMb,
      useProcesses,
      track,
      fallback: handle,
    });
    return results;
  }

  try {
    if (concurrency === 1) {
      for (const file of files) {
        const r = await handle(file);
        if (r) results.push(r);
      }
    } else {
      // 并发：每个任务独立临时目录，避免 native.js/vm.js 互相覆盖。
      let cursor = 0;
      const worker = async () => {
        while (cursor < files.length) {
          const file = files[cursor++];
          const r = await handle(file);
          if (r) results.push(r);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, files.length) }, worker),
      );
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  return results;
}

function summarize(results) {
  const counts = {
    collected: results.length,
    total: 0,
    pass: 0,
    mismatch: 0,
    unsupported: 0,
    "native-fail": 0,
    skip: 0,
    ignored: 0,
    error: 0,
    out: 0,
  };
  for (const r of results) counts[r.status]++;
  // total 只统计本次范围内的用例；out（版本/特性过滤排除）不算。
  // ignored（ignore.txt 明确不做）仍计入 total —— 忽略会拉低覆盖率，防止刷分。
  counts.total = counts.collected - counts.out;
  counts.coverage = counts.total > 0 ? counts.pass / counts.total : 0;
  return counts;
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
const args = process.argv.slice(2);
const root =
  argValue(args, "--root") ??
  fileURLToPath(new URL("../../test262", import.meta.url));
if (!existsSync(root)) {
  console.error(
    `Test262 目录不存在: ${root}\n请先初始化子模块: git submodule update --init --depth 1 test262`,
  );
  process.exit(1);
}
const filter = argValue(args, "--filter");
const mode = argValue(args, "--mode") ?? "differential";
const ignoreFile =
  argValue(args, "--ignore") ??
  fileURLToPath(new URL("./ignore.txt", import.meta.url));
const reportFile = argValue(args, "--report");
const summaryOut = argValue(args, "--summary-out");
const perFile = argValue(args, "--per-file");
const unsupportedOut = argValue(args, "--unsupported-out");
const concurrency = Number(
  argValue(args, "--concurrency") ?? String(Math.min(16, cpus().length)),
);
const resumeFile = argValue(args, "--resume");
const exec = argValue(args, "--exec") ?? "inprocess";
// 严格校验：拼错时立即报错，避免静默退化成「每用例 spawn 一个 node」的极慢路径。
const EXEC_MODES = ["inprocess", "process", "node"];
if (!EXEC_MODES.includes(exec)) {
  console.error(`未知的 --exec 值: ${exec}\n可选: ${EXEC_MODES.join(" | ")}`);
  process.exit(1);
}
const features = argValue(args, "--features");
const es5 = args.includes("--es5");
const version = argValue(args, "--version");
const freshRealm = args.includes("--fresh-realm")
  ? true
  : args.includes("--shared-realm")
    ? false
    : undefined;
const limit = Number(argValue(args, "--limit") ?? "0");
// 动态派发的 chunk 粒度（文件数）：越小削尾越好但 IPC 占比越高。
const chunkSize = Number(argValue(args, "--chunk") ?? "16");

const ignore = await loadIgnore(ignoreFile);

// 断点续跑：读取已完成的文件集合，跳过它们。
const doneSet = new Set();
if (resumeFile) {
  let text = "";
  try {
    text = await readFile(resumeFile, "utf8");
  } catch {
    // 无已完成文件
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      doneSet.add(JSON.parse(line).file);
    } catch {
      // 忽略坏行
    }
  }
}

// 批量写入优化：减少 I/O 系统调用次数
const WRITE_BATCH = 50; // 每 50 条结果批量写入一次
let writeBuffer = [];

const flushBuffer = () => {
  if (writeBuffer.length > 0 && perFile) {
    appendFileSync(perFile, writeBuffer.join("\n") + "\n");
    writeBuffer = [];
  }
};

// 逐文件流式写入（JSONL），批量优化，中途中断也能保留已完成结果。
const onResult = perFile
  ? (r) => {
      writeBuffer.push(
        JSON.stringify({
          file: relative(root, r.file).split("\\").join("/"),
          status: r.status,
          reason: r.reason,
          compile: r.compileError ? r.compileError.split("\n")[0] : undefined,
          native: r.native && !r.native.ok ? r.native.error.split("\n")[0] : undefined,
          vm: r.vm && !r.vm.ok ? r.vm.error.split("\n")[0] : undefined,
        })
      );
      if (writeBuffer.length >= WRITE_BATCH) flushBuffer();
    }
  : undefined;

if (perFile && !resumeFile) await writeFile(perFile, "");
const results = await runDir(root, filter, {
  mode,
  ignore,
  onResult,
  concurrency,
  doneSet,
  exec,
  features,
  es5,
  version,
  freshRealm,
  limit,
  chunkSize,
});

// 刷新剩余缓冲区
flushBuffer();

const summary = summarize(results);

console.log(JSON.stringify(summary, null, 2));
for (const r of results.filter(
  (x) => x.status === "mismatch" || x.status === "unsupported" || x.status === "native-fail",
)) {
  console.log(`${r.status}: ${relative(root, r.file)}`);
  if (r.status === "unsupported" && r.compileError)
    console.log(`  compile: ${r.compileError.split("\n")[0]}`);
  if (r.native && !r.native.ok)
    console.log(`  native: ${r.native.error.split("\n")[0]}`);
  if (r.vm && !r.vm.ok) console.log(`  vm: ${r.vm.error.split("\n")[0]}`);
}

if (reportFile) {
  await writeFile(reportFile, JSON.stringify({ summary, results }, null, 2));
}
if (summaryOut) {
  await writeFile(summaryOut, JSON.stringify(summary, null, 2));
}
if (unsupportedOut) {
  const list = results
    .filter((r) => r.status === "unsupported")
    .map((r) => relative(root, r.file).split("\\").join("/"));
  await writeFile(unsupportedOut, list.join("\n") + (list.length ? "\n" : ""));
}

process.exitCode = results.some(
  (r) => r.status === "mismatch" || r.status === "unsupported",
)
  ? 1
  : 0;
}

// 仅在直接运行时执行 CLI；被 worker 导入时只暴露函数。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}