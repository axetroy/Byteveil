/**
 * Test262 worker：在独立线程中执行 native + VM 测试。
 * 由 runner.mjs 通过 worker_threads 调度。
 */
import { parentPort } from "node:worker_threads";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";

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
  'var $262 = $262 || { agent: { getReport: function(){return {};}, broadcast: function(){}, start: function(){}, stop: function(){} }, gc: function(){}, detachArrayBuffer: function(){} };\n' +
  'var Test262Error = Test262Error || function Test262Error(m){ this.message = m || ""; };\n' +
  'Test262Error.prototype = Object.create(Error.prototype);\n' +
  'Test262Error.prototype.constructor = Test262Error;\n' +
  'var $DONOTE = $DONOTE || function(){};\n';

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

function runInFreshRealm(prelude, source) {
  const context = createContext();
  try {
    vm.runInContext(runtimeScript, context, {
      timeout: 3000,
      filename: "runtime.js",
    });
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

parentPort.on("message", (batch) => {
  const results = [];
  for (const { rel, body, includes, modes } of batch) {
    const prelude = hostStub + includes;
    // 每个测试可能要在严格 / 非严格两种模式下各执行一次；只有全部模式通过
    // 才记为 pass，任一模式失败则把该模式的失败信息带回报告。
    let failed = null;
    for (const mode of modes) {
      const strictPrefix = mode === "strict" ? '"use strict";\n' : "";
      const native = runInFreshRealm(prelude, strictPrefix + body);

      const isTco = /\/tco-/.test(rel) || (body || "").includes("$MAX_ITERATIONS");

      let vmResult = { ok: false, error: "", message: "" };
      let compileError = "";
      if (native.ok || isTco) {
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
          });
          vmResult = runInFreshRealm(prelude, code);
        } catch (err) {
          compileError = String((err && err.message) || err).slice(0, 400);
        }
      }

      const status = compileError
        ? "unsupported"
        : (native.ok || isTco) && vmResult.ok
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