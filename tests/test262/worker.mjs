/**
 * Test262 worker：在独立线程中执行 native + VM 测试。
 * 由 runner.mjs 通过 worker_threads 调度。
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parentPort } from "node:worker_threads";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { AcornParserAdapter } from "../../packages/core/dist/frontend/parser/acorn-adapter.js";

// 用例可能留下未处理的 rejection（如 async 函数体内的同步异常），
// 与 runner.mjs 一致地吞掉，避免单个用例击穿整个 worker。
process.on("unhandledRejection", () => {});

const repo = join(import.meta.dirname, "..", "..");

const { obfuscate } = await import(
  pathToFileURL(join(repo, "packages/core/dist/index.js")).href
);

// 运行时不再内嵌：把运行时入口打成 IIFE，注入每个 sandbox realm，
// 保证运行时与用户代码同 realm（异常 instanceof 语义一致）。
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

const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");
const parser = new AcornParserAdapter();

/**
 * 必须在主 realm 里执行的用例。
 *
 * 这些用例会对全局对象调用 Object.preventExtensions，而 Node 的 vm context
 * 全局对象不允许不可扩展（抛 `Cannot prevent extensions`）。主 realm 允许，
 * 所以改在子进程里跑；进程被污染后直接丢弃，每次只跑一个 native / vm。
 */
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

/** 在子进程主 realm 中执行一次，返回与 runInFreshRealm 相同形状的结果。 */
function runInMainRealm(prelude, source) {
  const child = spawnSync(process.execPath, [mainRealmPath], {
    input: JSON.stringify({ runtime: runtimeScript, prelude, source }),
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
  const detail=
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
        collect(property.type === "RestElement" ? property.argument : property.value);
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
  '$262.global = globalThis;\n' +
  // createRealm / evalScript：宿主注入的 __createRealm 由 worker.mjs 提供；evalScript 用间接 eval
  // 在当前 realm 的全局作用域执行脚本（含 GlobalDeclarationInstantiation 语义）。
  'if (typeof __createRealm === "function") $262.createRealm = function(){ return __createRealm(); };\n' +
  '$262.evalScript = function(s){ var c = __evalScriptConflict(s); if (c) throw new SyntaxError("Identifier " + c + " has already been declared"); return __evalScript(s); };\n' +
  'var Test262Error = Test262Error || function Test262Error(m){ this.message = m || ""; };\n' +
  'Test262Error.prototype = Object.create(Error.prototype);\n' +
  'Test262Error.prototype.constructor = Test262Error;\n' +
  'var $DONOTE = $DONOTE || function(){};\n' +
  'var $DONOTEVALUATE = $DONOTEVALUATE || function(){};\n';

// 统一的 sandbox 基础全局对象，主 realm 与 createRealm 新 realm 共用。
function sandboxBase() {
  return {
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
}

// 创建一个全新的 ECMAScript realm（独立 context），并把 $262 API 注入到新 realm 的 global。
// 递归：新 realm 的 $262.createRealm 同样可用。
function makeRealm() {
  const sandbox = sandboxBase();
  sandbox.__createRealm = makeRealm;
  const newCtx = vm.createContext(sandbox);
  // 绑定当前 realm 的脚本执行入口（host 侧 vm.runInContext），供 evalScript 使用。
  newCtx.__evalScript = (src) => vm.runInContext(src, newCtx);
  newCtx.__evalScriptConflict = (src) => evalScriptConflict(newCtx, src);
  // 先注入宿主桩（Test262Error 等），再覆盖 $262 的 createRealm/evalScript/global。
  try {
    vm.runInContext(hostStub, newCtx, { timeout: 3000, filename: "hostStub.js" });
  } catch {
    // 忽略：保证后续仍然尽量可用
  }
  // 覆盖 $262（hostStub 已定义了基础 stub）
  try {
    vm.runInContext(
      '$262.global = globalThis;\n' +
        'if (typeof __createRealm === "function") $262.createRealm = function(){ return __createRealm(); };\n' +
        '$262.evalScript = function(s){ var c = __evalScriptConflict(s); if (c) throw new SyntaxError("Identifier " + c + " has already been declared"); return __evalScript(s); };\n',
      newCtx,
      { timeout: 3000, filename: "realm-setup.js" },
    );
  } catch {
    // 忽略
  }
  // 捕获新 realm 的 global 对象引用
  let g = null;
  newCtx.__cap = (o) => {
    g = o;
  };
  try {
    vm.runInContext("__cap(this);", newCtx, { timeout: 3000, filename: "cap.js" });
  } catch {
    // 兜底：直接使用 sandbox（通常与 global 一致）
    g = sandbox;
  }
  if (!g) g = sandbox;
  return { global: g };
}

function createContext() {
  const sandbox = sandboxBase();
  sandbox.__createRealm = makeRealm;
  const ctx = vm.createContext(sandbox);
  // 绑定当前 realm 的脚本执行入口。
  ctx.__evalScript = (src) => vm.runInContext(src, ctx);
  ctx.__evalScriptConflict = (src) => evalScriptConflict(ctx, src);
  return ctx;
}

/**
 * 是否 SyntaxError。
 *
 * 跨 realm 时 `instanceof` 不可靠（vm context 里的 SyntaxError 不是宿主构造器
 * 的实例），而且 V8 的 stack 首行对部分早期错误不带「SyntaxError:」前缀
 * （例如 `Illegal return statement`），所以只能按错误对象的 name 判定。
 */
function isSyntaxErrorValue(err) {
  if (err === undefined || err === null) return false;
  if (typeof err === "string") return false;
  return err.name === "SyntaxError";
}

const failResult = (err) => ({
  ok: false,
  error: String((err && err.stack) || err).slice(0, 400),
  message: String((err && err.message) || err).slice(0, 300),
  // 错误类型名：negative 用例要核对「抛出的类型对不对」。宿主内建的 name
  // 与构造器同名；Test262Error 这类自定义错误只有构造器名可靠，所以优先
  // 取构造器名。跨 realm 时对象来自 vm 上下文，同样带 name / constructor。
  errorName: errorTypeName(err),
  // 保留类型：后续判定要看「是不是解析期错误」，不能只靠 message 正则。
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

/**
 * 兜底：按 message 猜语法错误。
 *
 * 只用于没有错误对象的路径（历史数据 / 字符串超时信息）。类型可用时一律走
 * {@link isSyntaxErrorValue}。
 */
function isSyntaxError(errorStr) {
  if (!errorStr) return false;
  return /SyntaxError|Unexpected token|Unexpected identifier|Invalid or unexpected token/.test(errorStr);
}

async function runInFreshRealm(prelude, source, waitForDone = false) {
  const context = createContext();
  let finish;
  const donePromise = new Promise((resolve) => {
    finish = resolve;
  });
  if (waitForDone) {
    // Test262 的 async 用例通过宿主注入的 $DONE 报告完成 / 失败。
    context.__bvDone = (err) => {
      finish(
        err === undefined || err === null
          ? { ok: true, error: "", message: "", syntaxError: false }
          : failResult(err),
      );
    };
    prelude += "\nvar $DONE = function(err){ __bvDone(err); };\n";
  }
  // 并行 worker 下 CPU 竞争会让长循环用例接近 3s 上限；5s 仍能拦住死循环，
  // 又不会把正常的重计算用例误判为超时。
  try {
    vm.runInContext(runtimeScript, context, {
      timeout: 5000,
      filename: "runtime.js",
    });
    vm.runInContext(prelude, context, { timeout: 5000, filename: "harness.js" });
    vm.runInContext(source, context, { timeout: 5000, filename: "test262.js" });
    if (!waitForDone) return { ok: true, error: "", message: "" };
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve(failResult("async test timed out")),
        1000,
      );
    });
    try {
      return await Promise.race([donePromise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return failResult(err);
  }
}

parentPort.on("message", async (batch) => {
  const results = [];
  for (const {
    rel,
    body,
    includes,
    modes,
    async: isAsync,
    negative,
    module: isModule,
    raw: isRaw,
  } of batch) {
    const prelude = hostStub + includes;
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
        ? runInMainRealm(prelude, strictPrefix + body)
        : await runInFreshRealm(prelude, strictPrefix + body, isAsync);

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
        let source = strictPrefix + body;
        if (isRaw) {
          try {
            source = readFileSync(
              join(repo, "test262", "test", "language", rel),
              "utf8",
            );
          } catch {
            // 读不到就退回 body，至少不比原来更差。
          }
        }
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
          ? runInMainRealm(prelude, code)
          : await runInFreshRealm(prelude, code, isAsync);
      } catch (err) {
        compileError = String((err && err.message) || err).slice(0, 400);
      }

      // negative（运行期）用例：用例本身就应当在执行时抛错，抛出的类型必须与
      // frontmatter 一致。这里只以 VM 行为为准 —— 宿主可能尚未实现该语法。
      if (negative !== undefined && negative !== null) {
        const expected = negative.type;
        if (!compileError && !vmResult.ok && matchesErrorType(vmResult, expected)) {
          continue;
        }
        failed = {
          mode,
          status: compileError ? "unsupported" : vmResult.ok ? "native-fail" : "mismatch",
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

    results.push({
      rel,
      status: failed ? failed.status : "pass",
      error: failed ? failed.error : "",
      message: failed ? `[${failed.mode}] ${failed.message}` : "",
      failedMode: failed?.mode,
    });
  }
  parentPort.postMessage({ results });
});