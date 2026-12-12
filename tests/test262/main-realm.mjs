/**
 * 在独立子进程的「主 realm」中执行单个 Test262 用例。
 *
 * 少数 global-code 用例需要把全局对象设为不可扩展（Object.preventExtensions）。
 * Node 的 vm context 全局对象不允许这一步，会直接抛
 * `TypeError: Cannot prevent extensions`，所以这些用例改在真正的主 realm 里跑。
 * 主 realm 被污染后进程就作废，因此每次只跑一个 kind（native / vm），
 * 由 worker.mjs 用 spawnSync 拉起。
 *
 * 输入：stdin 上的 JSON（kind / prelude / source / runtime）。
 * 输出：stdout 上以 RESULT_MARKER 开头的一行 JSON。
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { AcornParserAdapter } from "../../packages/core/dist/frontend/parser/acorn-adapter.js";

const RESULT_MARKER = "###BV_RESULT###";
// 全局对象之后可能被冻结 / 不可扩展，先抓住不受影响的写入入口。
const writeOut = process.stdout.write.bind(process.stdout);

function errorTypeName(err) {
  if (err === null || err === undefined) return "";
  if (typeof err !== "object" && typeof err !== "function") return typeof err;
  const ctorName = err.constructor && err.constructor.name;
  if (typeof ctorName === "string" && ctorName && ctorName !== "Object")
    return ctorName;
  return typeof err.name === "string" ? err.name : "";
}

function isSyntaxErrorValue(err) {
  if (err === undefined || err === null) return false;
  if (typeof err === "string") return false;
  return err.name === "SyntaxError";
}

function failResult(err) {
  return {
    ok: false,
    error: String((err && err.stack) || err).slice(0, 400),
    message: String((err && err.message) || err).slice(0, 300),
    errorName: errorTypeName(err),
    syntaxError: isSyntaxErrorValue(err),
  };
}

function emit(result) {
  writeOut(RESULT_MARKER + JSON.stringify(result) + "\n");
}

let payload;
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
} catch (err) {
  emit(failResult(err));
  process.exit(0);
}

const parser = new AcornParserAdapter();
const GLOBAL_LEX_KEY = Symbol.for("byteveil.realm.globalLex");

/** 取脚本顶层的 var / 函数声明名（含 for 头部的 var）。 */
function topLevelVarNames(src) {
  let program;
  try {
    program = parser.parse(src, { ecmaVersion: 2022, sourceType: "script" })
      .ast;
  } catch {
    // 语法错误交给 native 报告。
    return { vars: [], funcs: [] };
  }
  const vars = [];
  const funcs = [];
  const addPattern = (node) => {
    if (!node) return;
    if (node.type === "Identifier") vars.push(node.name);
    else if (node.type === "AssignmentPattern") addPattern(node.left);
    else if (node.type === "ArrayPattern") {
      for (const element of node.elements) addPattern(element);
    } else if (node.type === "ObjectPattern") {
      for (const property of node.properties) {
        addPattern(
          property.type === "RestElement" ? property.argument : property.value,
        );
      }
    }
  };
  const addDeclaration = (stmt) => {
    if (stmt.type === "VariableDeclaration" && stmt.kind === "var") {
      for (const decl of stmt.declarations) addPattern(decl.id);
    }
  };
  for (const stmt of program.body) {
    addDeclaration(stmt);
    if (stmt.type === "FunctionDeclaration" && stmt.id) {
      funcs.push(stmt.id.name);
    } else if (
      (stmt.type === "ForStatement" ||
        stmt.type === "ForInStatement" ||
        stmt.type === "ForOfStatement") &&
      stmt.init?.type === "VariableDeclaration"
    ) {
      addDeclaration(stmt.init);
    } else if (
      (stmt.type === "ForInStatement" || stmt.type === "ForOfStatement") &&
      stmt.left?.type === "VariableDeclaration"
    ) {
      addDeclaration(stmt.left);
    }
  }
  return { vars, funcs };
}

/**
 * 主 realm 里是否存在同名全局词法绑定。
 *
 * 两种来源都要看：宿主脚本自己的顶层 let / const（只能靠是否抛 ReferenceError
 * 探测），以及 Byteveil 运行时登记在全局对象 symbol 属性上的词法环境（VM 用例
 * 的顶层 let / const 在那里）。
 */
function hasGlobalLexical(name) {
  const lex = globalThis[GLOBAL_LEX_KEY];
  if (lex instanceof Map && lex.has(name)) return true;
  try {
    vm.runInThisContext(name, { timeout: 1000 });
    return true;
  } catch (err) {
    return err?.name !== "ReferenceError";
  }
}

/**
 * $262.evalScript 的声明预检查。
 *
 * 规范要求 GlobalDeclarationInstantiation 在失败时（SyntaxError / TypeError）
 * 不留下任何绑定，但 V8 在抛错前会先建好 var 属性，还会把函数声明的类型
 * 错误报成 SyntaxError。宿主的这些偏差会成为用例的参考基准，所以这里先按
 * CanDeclareGlobalVar / CanDeclareGlobalFunction 自己判一次。
 */
function checkGlobalDeclaration(src) {
  const { vars, funcs } = topLevelVarNames(src);
  const globals = globalThis;
  const extensible = Object.isExtensible(globals);

  for (const name of vars) {
    if (!Object.prototype.hasOwnProperty.call(globals, name)) {
      if (hasGlobalLexical(name)) {
        throw new SyntaxError(`Identifier '${name}' has already been declared`);
      }
      if (!extensible) {
        throw new TypeError(`Cannot declare global property '${name}'`);
      }
    }
  }

  for (const name of funcs) {
    if (!Object.prototype.hasOwnProperty.call(globals, name)) {
      if (hasGlobalLexical(name)) {
        throw new SyntaxError(`Identifier '${name}' has already been declared`);
      }
      if (!extensible) {
        throw new TypeError(`Cannot declare global function '${name}'`);
      }
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(globals, name);
    if (desc?.configurable === true) continue;
    const declarable =
      "value" in desc && desc.writable === true && desc.enumerable === true;
    if (!declarable) {
      throw new TypeError(`Cannot declare global function '${name}'`);
    }
  }
}

try {
  globalThis.__evalScript = (src) => {
    checkGlobalDeclaration(src);
    return vm.runInThisContext(src, {
      timeout: 5000,
      filename: "evalScript.js",
    });
  };
  globalThis.__evalScriptConflict = () => null;

  vm.runInThisContext(payload.runtime, {
    timeout: 5000,
    filename: "runtime.js",
  });
  vm.runInThisContext(payload.prelude, {
    timeout: 5000,
    filename: "harness.js",
  });
  vm.runInThisContext(payload.source, {
    timeout: 5000,
    filename: "test262.js",
  });
  emit({ ok: true, error: "", message: "", errorName: "", syntaxError: false });
} catch (err) {
  emit(failResult(err));
}

// 用例可能留下计时器，直接结束进程。
process.exit(0);
