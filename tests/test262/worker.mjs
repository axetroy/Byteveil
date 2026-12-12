/**
 * Test262 worker：在独立线程中执行 native + VM 测试。
 * 由 runner.mjs 通过 worker_threads 调度。
 */
import { parentPort } from "node:worker_threads";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";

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

const hostStub =
  'var $262 = $262 || { agent: { getReport: function(){return {};}, broadcast: function(){}, start: function(){}, stop: function(){}, receiveBroadcast: function(){}, sleep: function(){}, leaving: function(){}, monotonicNow: function(){return 0;} }, gc: function(){}, detachArrayBuffer: function(){} };\n' +
  // $262.global：最初定义 $262 的全局对象引用（createRealm 新 realm 会覆盖为各自的 global）。
  '$262.global = globalThis;\n' +
  // createRealm / evalScript：宿主注入的 __createRealm 由 worker.mjs 提供；evalScript 用间接 eval
  // 在当前 realm 的全局作用域执行脚本（含 GlobalDeclarationInstantiation 语义）。
  'if (typeof __createRealm === "function") $262.createRealm = function(){ return __createRealm(); };\n' +
  '$262.evalScript = function(s){ return __evalScript(s); };\n' +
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
        '$262.evalScript = function(s){ return __evalScript(s); };\n',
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
  return ctx;
}

const failResult = (err) => ({
  ok: false,
  error: String((err && err.stack) || err).slice(0, 400),
  message: String((err && err.message) || err).slice(0, 300),
});

/**
 * 检查错误是否是语法错误（SyntaxError）
 * 语法错误的测试用例，VM 应该也能正确抛出语法错误，应视为 pass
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
          ? { ok: true, error: "", message: "" }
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
  } of batch) {
    const prelude = hostStub + includes;
    // 每个测试可能要在严格 / 非严格两种模式下各执行一次；只有全部模式通过
    // 才记为 pass，任一模式失败则把该模式的失败信息带回报告。
    let failed = null;
    for (const mode of modes) {
      const strictPrefix = mode === "strict" ? '"use strict";\n' : "";
      const native = await runInFreshRealm(
        prelude,
        strictPrefix + body,
        isAsync,
      );

      const isTco = /\/tco-/.test(rel) || (body || "").includes("$MAX_ITERATIONS");

      let vmResult = { ok: false, error: "", message: "" };
      let compileError = "";
      let compileErr;

      // 检查 native 是否是语法错误：如果是，也要运行 VM 验证它是否也抛出语法错误
      const nativeIsSyntaxError = !native.ok && isSyntaxError(native.error);

      if (native.ok || isTco || nativeIsSyntaxError) {
        try {
          const wrapped =
            strictPrefix +
            "(function __bv_main(){\n" +
            body +
            "\n}).call(globalThis);";
          const { code } = obfuscate(wrapped, {
            fallback: "error",
            format: "iife",
            sourceType: "script",
            functionName: "__bv_main",
            // 脚本体被包进函数后仍按全局代码语义执行：
            // 顶层 var / 函数声明要成为全局对象属性。
            globalCode: true,
          });
          vmResult = await runInFreshRealm(prelude, code, isAsync);
        } catch (err) {
          compileErr = err;
          compileError = String((err && err.message) || err).slice(0, 400);
        }
      }

      // negative 且要求解析期失败的用例：Acorn 拒绝它正是预期结果，
      // 与「本引擎不支持该语法」是两回事，不能记成 unsupported。
      const expectsParseError =
        negative !== undefined &&
        negative !== null &&
        negative.type === "SyntaxError" &&
        (negative.phase === "parse" || negative.phase === "early");
      const compileIsSyntaxError =
        compileErr instanceof SyntaxError ||
        (compileErr !== undefined &&
          compileErr !== null &&
          compileErr.name === "SyntaxError");

      const status = compileError
        ? expectsParseError && compileIsSyntaxError
          ? "pass"
          : "unsupported"
        : (native.ok || isTco) && vmResult.ok
          ? "pass"
          : native.ok
            ? "mismatch"
            : native.ok === false && nativeIsSyntaxError && !vmResult.ok && isSyntaxError(vmResult.error)
              ? "pass"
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