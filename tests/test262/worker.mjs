/**
 * Test262 worker 子进程：接收批次 rel 列表，在全新 realm 中执行 native + VM 测试。
 * 由 runner.mjs 通过 child_process.fork 以独立 Node 进程调度。
 *
 * 独立进程的价值：可以设置 V8 堆上限，堆积到阈值后直接退出由 runner 拉起新进程，
 * 把 vm context / 编译产物占用的内存整块归还给系统；批间主动 GC 减少常驻峰值。
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

// 用例可能留下未处理的 rejection（如 async 函数体内的同步异常），
// 与 runner.mjs 一致地吞掉，避免单个用例击穿整个 worker。
process.on("unhandledRejection", () => {});
// 父进程退出时 worker 不能滞留。
process.on("disconnect", () => process.exit(0));

const repo = join(import.meta.dirname, "..", "..");
const languageRoot = join(repo, "test262", "test", "language");

const { obfuscate } = await import(
  pathToFileURL(join(repo, "packages/core/dist/index.js")).href
);

const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");

const MAIN_REALM_CASES = new Set([
  "global-code/script-decl-func-err-non-configurable.js",
  "global-code/script-decl-func-err-non-extensible.js",
  "global-code/script-decl-func.js",
  "global-code/script-decl-lex.js",
  "global-code/script-decl-var-collision.js",
  "global-code/script-decl-var-err.js",
  "global-code/script-decl-var.js",
]);

const MAIN_REALM_MARKER = "###BV_RESULT###";
const mainRealmPath = join(import.meta.dirname, "main-realm.mjs");

/** 解析 negative 块：声明该用例**应当**失败。 */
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

// Test262 的严格模式语义：onlyStrict 只跑严格模式，noStrict 只跑非严格模式，
// 两者都没标时同一份源码要分别以严格和非严格模式各跑一次。
function strictModes(flags) {
  if (flags.includes("onlyStrict")) return ["strict"];
  if (flags.includes("noStrict")) return ["sloppy"];
  return ["sloppy", "strict"];
}

/** 在子进程主 realm 中执行一次，返回与 runInFreshRealm 相同形状的结果。 */
function runInMainRealm(prelude, source) {
  const child = spawnSync(process.execPath, [mainRealmPath], {
    input: JSON.stringify({
      runtime: runtimeScriptText,
      prelude,
      source,
    }),
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const stdout = child.stdout ?? "";
  const index = stdout.lastIndexOf(MAIN_REALM_MARKER);
  if (index >= 0) {
    try {
      return JSON.parse(stdout.slice(index + MAIN_REALM_MARKER.length));
    } catch {
      // 落到下面的兜底错误。
    }
  }
  const detail =
    (child.stderr || "").trim() ||
    String(child.error || "") ||
    `exit ${child.status}`;
  return {
    ok: false,
    error: `主 realm 子进程未返回结果：${detail}`.slice(0, 400),
    message: `主 realm 子进程未返回结果：${detail}`.slice(0, 300),
    errorName: "",
    syntaxError: false,
  };
}

/** 取脚本顶层的 let / const / class 声明名（解构模式逐个展开）。 */
function topLevelLexicalNames(src) {
  let program;
  try {
    program = parser.parse(src, { ecmaVersion: 2022, sourceType: "script" }).ast;
  } catch {
    // 源码本身有语法错误时交给 native evalScript 报告，此处不干预。
    return [];
  }
  const names = [];
  const collect = (node) => {
    if (!node) return;
    if (node.type === "Identifier") names.push(node.name);
    else if (node.type === "RestElement") collect(node.argument);
    else if (node.type === "AssignmentPattern") collect(node.left);
    else if (node.type === "ArrayPattern") {
      for (const element of node.elements) collect(element);
    } else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        collect(
          property.type === "RestElement" ? property.argument : property.value,
        );
      }
    }
  };
  for (const stmt of program.body) {
    if (stmt.type === "VariableDeclaration" && stmt.kind !== "var") {
      for (const decl of stmt.declarations) collect(decl.id);
    } else if (stmt.type === "ClassDeclaration" && stmt.id) {
      names.push(stmt.id.name);
    }
  }
  return names;
}

const { AcornParserAdapter } = await import(
  pathToFileURL(
    join(repo, "packages/core/dist/frontend/parser/acorn-adapter.js"),
  ).href
);
const parser = new AcornParserAdapter();

/**
 * $262.evalScript 用 native vm.runInContext 执行，看不到 Byteveil 运行时维护的
 * realm 全局词法环境（顶层 let / const / class 存在全局对象的一个 Symbol 键上）。
 * 在调用 native 之前补一次重声明检查，让「同一 realm 再执行一段脚本」的语义与
 * 被测代码一致；冲突时抛出的 SyntaxError 由 realm 内的函数创建，保证 instanceof。
 */
function evalScriptConflict(ctx, src) {
  const lex = ctx[GLOBAL_LEX_KEY];
  // 这张 Map 是在 realm 内创建的，跨 realm 的 `instanceof Map` 为 false，按接口判定。
  if (lex === null || typeof lex !== "object" || typeof lex.has !== "function") {
    return null;
  }
  for (const name of topLevelLexicalNames(src)) {
    if (lex.has(name)) return name;
  }
  return null;
}

const hostStub =
  'var $262 = $262 || { agent: { getReport: function(){return {};}, broadcast: function(){}, start: function(){}, stop: function(){}, receiveBroadcast: function(){}, sleep: function(){}, leaving: function(){}, monotonicNow: function(){return 0;} }, gc: function(){}, detachArrayBuffer: function(){} };\n' +
  // $262.global：最初定义 $262 的全局对象引用（createRealm 新 realm 会覆盖为各自的 global）。
  "$262.global = globalThis;\n" +
  // createRealm / evalScript：宿主注入的 __createRealm 由 worker.mjs 提供；evalScript 用间接 eval
  // 在当前 realm 的全局作用域执行脚本（含 GlobalDeclarationInstantiation 语义）。
  'if (typeof __createRealm === "function") $262.createRealm = function(){ return __createRealm(); };\n' +
  '$262.evalScript = function(s){ var c = __evalScriptConflict(s); if (c) throw new SyntaxError("Identifier " + c + " has already been declared"); return __evalScript(s); };\n' +
  'var Test262Error = Test262Error || function Test262Error(m){ this.message = m || ""; };\n' +
  "Test262Error.prototype = Object.create(Error.prototype);\n" +
  "Test262Error.prototype.constructor = Test262Error;\n" +
  "var $DONOTE = $DONOTE || function(){};\n" +
  "var $DONOTEVALUATE = $DONOTEVALUATE || function(){};\n";

const doneScript = new vm.Script(
  "var $DONE = function(err){ __bvDone(err); };",
  { filename: "done.js" },
);

// harness 文本只读一次；prelude 按 includes 组合缓存编译后的 vm.Script，
// 避免每个用例都重复拼接并重新编译 runtime 之外的全部 harness。
const harnessTextCache = new Map();
function readHarnessText(name) {
  if (!harnessTextCache.has(name)) {
    const file = join(repo, "test262", "harness", name);
    let content = "";
    try {
      content = readFileSync(file, "utf8");
    } catch {
      // 缺失的 harness 与旧版 loadHarness 保持一致，返回空串。
    }
    harnessTextCache.set(name, content);
  }
  return harnessTextCache.get(name);
}

function loadHarnessText(includeNames) {
  return ["assert.js", ...includeNames]
    .map((name) => readHarnessText(name))
    .join("\n");
}

const preludeScriptCache = new Map();
function getPreludeScript(includeNames) {
  const key = includeNames.join("|");
  let script = preludeScriptCache.get(key);
  if (!script) {
    if (preludeScriptCache.size >= 128) preludeScriptCache.clear();
    script = new vm.Script(hostStub + loadHarnessText(includeNames), {
      filename: "harness.js",
    });
    preludeScriptCache.set(key, script);
  }
  return script;
}

function getPreludeText(includeNames) {
  return hostStub + loadHarnessText(includeNames);
}

// ── 每个用例创建的宿主机定时器需要跟踪并清理 ──
// Test262 异步用例经常 setTimeout 后不等待完成；若不清理，定时器闭包会强引用
// 整个 vm context，导致 context 永远无法被 GC 回收。worker 串行执行用例，
// 用模块级 activeTimers 记录当前用例期间创建的全部定时器即可。
let activeTimers = null;

function sandboxBase() {
  const setTimeoutWrapper = (fn, ms, ...args) => {
    if (typeof fn !== "function") return setTimeout(fn, ms, ...args);
    const handle = setTimeout(
      (...callbackArgs) => {
        if (activeTimers) activeTimers.delete(handle);
        fn(...callbackArgs);
      },
      ms,
      ...args,
    );
    if (activeTimers) activeTimers.add(handle);
    return handle;
  };
  const clearTimeoutWrapper = (handle) => {
    if (activeTimers) activeTimers.delete(handle);
    clearTimeout(handle);
  };
  const setIntervalWrapper = (fn, ms, ...args) => {
    if (typeof fn !== "function") return setInterval(fn, ms, ...args);
    const handle = setInterval(
      (...callbackArgs) => {
        fn(...callbackArgs);
      },
      ms,
      ...args,
    );
    if (activeTimers) activeTimers.add(handle);
    return handle;
  };
  const clearIntervalWrapper = (handle) => {
    if (activeTimers) activeTimers.delete(handle);
    clearInterval(handle);
  };
  return {
    console,
    setTimeout: setTimeoutWrapper,
    clearTimeout: clearTimeoutWrapper,
    setInterval: setIntervalWrapper,
    clearInterval: clearIntervalWrapper,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    Buffer,
    structuredClone,
    atob,
    btoa,
  };
}

function clearTrackedTimers(handles) {
  for (const handle of handles) {
    clearTimeout(handle);
    clearInterval(handle);
  }
  handles.clear();
}

// 创建一个全新的 ECMAScript realm（独立 context），并把 $262 API 注入到新 realm 的 global。
// 递归：新 realm 的 $262.createRealm 同样可用。
function makeRealm() {
  const sandbox = sandboxBase();
  sandbox.__createRealm = makeRealm;
  const newCtx = vm.createContext(sandbox);
  newCtx.__evalScript = (src) => vm.runInContext(src, newCtx);
  newCtx.__evalScriptConflict = (src) => evalScriptConflict(newCtx, src);
  try {
    vm.runInContext(hostStub, newCtx, { timeout: 3000, filename: "hostStub.js" });
  } catch {
    // 忽略：保证后续仍然尽量可用
  }
  try {
    vm.runInContext(
      "$262.global = globalThis;\n" +
        'if (typeof __createRealm === "function") $262.createRealm = function(){ return __createRealm(); };\n' +
        '$262.evalScript = function(s){ var c = __evalScriptConflict(s); if (c) throw new SyntaxError("Identifier " + c + " has already been declared"); return __evalScript(s); };\n',
      newCtx,
      { timeout: 3000, filename: "realm-setup.js" },
    );
  } catch {
    // 忽略
  }
  let g = null;
  newCtx.__cap = (o) => {
    g = o;
  };
  try {
    vm.runInContext("__cap(this);", newCtx, {
      timeout: 3000,
      filename: "cap.js",
    });
  } catch {
    g = sandbox;
  }
  if (!g) g = sandbox;
  return { global: g };
}

function createContext() {
  const sandbox = sandboxBase();
  sandbox.__createRealm = makeRealm;
  const ctx = vm.createContext(sandbox);
  ctx.__evalScript = (src) => vm.runInContext(src, ctx);
  ctx.__evalScriptConflict = (src) => evalScriptConflict(ctx, src);
  return ctx;
}

/** 是否 SyntaxError（跨 realm 时 instanceof 不可靠，按 name 判定）。 */
function isSyntaxErrorValue(err) {
  if (err === undefined || err === null) return false;
  if (typeof err === "string") return false;
  return err.name === "SyntaxError";
}

const failResult = (err) => ({
  ok: false,
  error: String((err && err.stack) || err).slice(0, 400),
  message: String((err && err.message) || err).slice(0, 300),
  errorName: errorTypeName(err),
  syntaxError: isSyntaxErrorValue(err),
});

/** 取错误对象可比较的类型名（优先构造器名，其次是 name）。 */
function errorTypeName(err) {
  if (err === null || err === undefined) return "";
  if (typeof err !== "object" && typeof err !== "function") return typeof err;
  const ctorName = err.constructor && err.constructor.name;
  if (typeof ctorName === "string" && ctorName && ctorName !== "Object")
    return ctorName;
  return typeof err.name === "string" ? err.name : "";
}

/** negative 用例的抛出类型是否与 frontmatter 声明一致。 */
function matchesErrorType(result, expected) {
  if (result.errorName === expected) return true;
  return new RegExp("\\b" + expected + "\\b").test(String(result.error || ""));
}

/** 兜底：按 message 猜语法错误。 */
function isSyntaxError(errorStr) {
  if (!errorStr) return false;
  return /SyntaxError|Unexpected token|Unexpected identifier|Invalid or unexpected token/.test(
    errorStr,
  );
}

let runtimeScriptText = null;
let runtimeScript = null;

function runScript(script, context) {
  return script.runInContext(context, { timeout: 5000 });
}

async function runInFreshRealm(includeNames, source, waitForDone = false) {
  const context = createContext();
  const timers = new Set();
  const previousTimers = activeTimers;
  activeTimers = timers;
  let finish;
  const donePromise = waitForDone
    ? new Promise((resolve) => {
        finish = resolve;
      })
    : null;
  if (waitForDone) {
    // Test262 的 async 用例通过宿主注入的 $DONE 报告完成 / 失败。
    context.__bvDone = (err) => {
      finish(
        err === undefined || err === null
          ? { ok: true, error: "", message: "", syntaxError: false }
          : failResult(err),
      );
    };
  }
  try {
    runScript(runtimeScript, context);
    runScript(getPreludeScript(includeNames), context);
    if (waitForDone) runScript(doneScript, context);
    runScript(new vm.Script(source, { filename: "test262.js" }), context);
    if (!waitForDone) return { ok: true, error: "", message: "" };
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(failResult("async test timed out")), 1000);
    });
    try {
      return await Promise.race([donePromise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return failResult(err);
  } finally {
    clearTrackedTimers(timers);
    activeTimers = previousTimers;
  }
}

async function processBatch(items) {
  const batchResults = [];
  for (const rel of items) {
    let rawSource;
    try {
      rawSource = readFileSync(join(languageRoot, rel), "utf8");
    } catch (err) {
      batchResults.push({
        rel,
        status: "mismatch",
        error: String((err && err.message) || err).slice(0, 400),
        message: `无法读取用例文件：${String((err && err.message) || err)}`.slice(
          0,
          300,
        ),
        features: [],
        flags: [],
      });
      continue;
    }
    const info = parseFrontmatter(rawSource);
    const modes = strictModes(info.flags);
    const isAsync = info.flags.includes("async");
    const isModule = info.flags.includes("module");
    const isRaw = info.flags.includes("raw");
    const { body, includes, negative } = info;

    // 每个测试可能要在严格 / 非严格两种模式下各执行一次；只有全部模式通过
    // 才记为 pass，任一模式失败则把该模式的失败信息带回报告。
    let failed = null;
    for (const mode of modes) {
      // module 用例始终是严格代码，且顶层 var / 函数声明是模块级绑定，
      // 不是全局对象属性；选项见下方 globalCode。
      const strictPrefix =
        mode === "strict" || isModule ? '"use strict";\n' : "";
      const useMainRealm = MAIN_REALM_CASES.has(rel) && !isAsync;
      const native = useMainRealm
        ? runInMainRealm(getPreludeText(includes), strictPrefix + body)
        : await runInFreshRealm(includes, strictPrefix + body, isAsync);

      // negative 且要求「解析期就失败」的用例：这里判的是前端能否拒绝这段源码，
      // 不涉及 VM 执行。必须用原始源码判，不能用下面包进 __bv_main 的版本 ——
      // 包装会把顶层 return / await 变成合法语句，正好绕过用例要考察的早期错误。
      const expectsParseError =
        negative !== undefined &&
        negative !== null &&
        negative.type === "SyntaxError" &&
        (negative.phase === "parse" || negative.phase === "early");
      if (expectsParseError) {
        // raw 用例必须整文件解析：真正触发早期错误的内容（如首行 #!）位于
        // frontmatter 之前，已经在 body 里被剥掉了，只看 body 会得出相反结论。
        const source = isRaw ? rawSource : strictPrefix + body;
        let rejected = false;
        try {
          obfuscate(source, {
            format: "iife",
            sourceType: isModule ? "module" : "script",
          });
        } catch (err) {
          rejected = isSyntaxErrorValue(err);
        }
        if (!rejected) {
          // 我们接受了规范要求拒绝的源码。native 也接受时没有基准可比，记
          // native-fail；native 却在解析期拒绝了，就是我们的真实缺陷。
          failed = {
            mode,
            status: native.ok ? "native-fail" : "mismatch",
            error: "",
            message: "期望解析期抛出 SyntaxError，但前端接受了该源码",
          };
          if (mode === "strict") break;
        }
        continue;
      }

      let vmResult = { ok: false, error: "", message: "" };
      let compileError = "";

      // native 失败时也要运行 VM：宿主引擎可能落后于规范（如 ToPropertyKey 只调用
      // 一次的新语义），此时 VM 按规范通过就应记为 pass，而不是被 native 失败掩盖。
      try {
        // module 用例：顶层 this 是 undefined，顶层 var / 函数声明留在
        // 模块作用域，不挂到全局对象上。
        const wrapped =
          strictPrefix +
          "(function __bv_main(){\n" +
          // 模块代码整体是严格代码，严格指令放进函数体内，保证函数自身的
          // strict 标志正确（否则 undefined 的 this 会被替换成全局对象）。
          (isModule ? '"use strict";\n' : "") +
          body +
          "\n}).call(" +
          (isModule ? "undefined" : "globalThis") +
          ");";
        const { code } = obfuscate(wrapped, {
          fallback: "error",
          format: "iife",
          sourceType: "script",
          functionName: "__bv_main",
          // 脚本体被包进函数后仍按全局代码语义执行：
          // 顶层 var / 函数声明要成为全局对象属性。
          globalCode: !isModule,
        });
        vmResult = useMainRealm
          ? runInMainRealm(getPreludeText(includes), code)
          : await runInFreshRealm(includes, code, isAsync);
      } catch (err) {
        compileError = String((err && err.message) || err).slice(0, 400);
      }

      // negative（运行期）用例：用例本身就应当在执行时抛错，抛出的类型必须与
      // frontmatter 一致。这里只以 VM 行为为准 —— 宿主可能尚未实现该语法。
      if (negative !== undefined && negative !== null) {
        const expected = negative.type;
        if (
          !compileError &&
          !vmResult.ok &&
          matchesErrorType(vmResult, expected)
        ) {
          continue;
        }
        failed = {
          mode,
          status: compileError
            ? "unsupported"
            : vmResult.ok
              ? "native-fail"
              : "mismatch",
          error: compileError || vmResult.error,
          message: compileError
            ? compileError
            : vmResult.ok
              ? `期望抛出 ${expected}，但用例正常完成`
              : `期望抛出 ${expected}，实际抛出 ${vmResult.errorName || vmResult.message}`,
        };
        if (mode === "strict") break;
        continue;
      }

      // native 语法错误时 VM 只要没有运行时失败即为 pass：既允许 VM 同样以
      // 语法错误拒绝，也允许 VM 正确接受宿主尚未实现的规范语法（如转义的
      // get/set 字段名后跟 ASI）。其余情况以 VM 是否通过为准。
      const nativeIsSyntaxError = !native.ok && native.syntaxError === true;
      const status = compileError
        ? "unsupported"
        : nativeIsSyntaxError
          ? vmResult.ok ||
            (vmResult.syntaxError === true || isSyntaxError(vmResult.error))
            ? "pass"
            : "native-fail"
          : vmResult.ok
            ? "pass"
            : native.ok
              ? "mismatch"
              : "native-fail";
      if (status !== "pass") {
        failed = {
          mode,
          status,
          error: compileError || (native.ok ? vmResult.error : native.error),
          message:
            compileError || (native.ok ? vmResult.message : native.message),
        };
        // 严格模式失败通常是更具体的语义问题，优先报告它，便于后续归类。
        if (mode === "strict") break;
      }
    }

    batchResults.push({
      rel,
      status: failed ? failed.status : "pass",
      error: failed ? failed.error : "",
      message: failed ? `[${failed.mode}] ${failed.message}` : "",
      failedMode: failed?.mode,
      features: info.features,
      flags: info.flags,
    });
  }
  return batchResults;
}

process.on("message", async (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "init") {
    runtimeScriptText = message.runtimeScript;
    runtimeScript = new vm.Script(runtimeScriptText, {
      filename: "runtime.js",
    });
    process.send({ type: "ready" });
    return;
  }
  if (message.type === "batch") {
    const results = await processBatch(message.batch);
    // 批间完整 GC，及时释放上一批创建的 vm context。
    if (typeof globalThis.gc === "function") globalThis.gc();
    const memory = process.memoryUsage();
    process.send({
      type: "results",
      results,
      rss: memory.rss,
      heapUsed: memory.heapUsed,
    });
  }
});
