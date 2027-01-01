/**
 * 差分执行器：分别以原生 JS 与 Byteveil VM 运行同一程序，产出可比较的结果快照。
 *
 * 比较维度（缺一不可）：
 * - 返回值：保留类型、NaN、-0、数组空洞、对象自有键与对象身份（共享引用 / 环）；
 * - 异常：错误类型名；非 Error 抛出值做结构快照；VM 内部诊断文案允许不同；
 * - 副作用：宿主 `log()` 调用序列与实际传参，以及参数对象被就地修改后的形态。
 */
import { compile } from "../../packages/core/dist/index.js";
import { executeFunction } from "../../packages/core/dist/advanced.js";

/**
 * 结构化快照。只产出 JSON 可表示的数据，同时保留 JS 语义细节，
 * 避免 `JSON.stringify(value)` 丢类型 / 吞 -0 / 抹平对象身份的问题。
 */
export function snapshot(value, seen = new Map(), state = { nodes: 0 }) {
  if (state.nodes++ > 5000) return ["truncated"];
  if (value === undefined) return ["undefined"];
  if (value === null) return ["null"];
  const type = typeof value;
  if (type === "number") {
    if (Number.isNaN(value)) return ["number", "NaN"];
    if (Object.is(value, -0)) return ["number", "-0"];
    return ["number", String(value)];
  }
  if (type === "bigint") return ["bigint", value.toString()];
  if (type === "string") return ["string", value];
  if (type === "boolean") return ["boolean", value];
  if (type === "symbol") return ["symbol", String(value)];
  if (type === "function") return ["function", value.name || "anonymous"];
  const object = /** @type {object} */ (value);

  if (seen.has(object)) return ["ref", seen.get(object)];
  const id = seen.size;
  seen.set(object, id);

  if (object instanceof Error) {
    // 错误消息 / 栈在原生与 VM 之间必然不同，只比较错误类别。
    return ["error", object.name];
  }
  if (Array.isArray(object)) {
    const items = [];
    for (let i = 0; i < object.length; i++) {
      items.push(
        i in object ? [i, snapshot(object[i], seen, state)] : [i, "hole"],
      );
    }
    return ["array", id, object.length, items];
  }
  if (object instanceof Date) {
    return [
      "date",
      id,
      Number.isNaN(object.getTime()) ? "NaN" : object.toISOString(),
    ];
  }
  if (object instanceof RegExp) {
    return ["regexp", id, object.source, object.flags];
  }
  if (object instanceof Map) {
    return [
      "map",
      id,
      [...object.entries()].map(([k, v]) => [
        snapshot(k, seen, state),
        snapshot(v, seen, state),
      ]),
    ];
  }
  if (object instanceof Set) {
    return [
      "set",
      id,
      [...object.values()].map((v) => snapshot(v, seen, state)),
    ];
  }
  const keys = Object.keys(object).sort();
  return [
    "object",
    id,
    keys.map((key) => [
      key,
      snapshot(
        /** @type {Record<string, unknown>} */ (object)[key],
        seen,
        state,
      ),
    ]),
  ];
}

/** 抛出值归一化：错误类只记 name，其它值保留完整结构。 */
export function describeThrown(error) {
  if (error instanceof Error) {
    return { type: "error", name: error.name };
  }
  return { type: "value", value: snapshot(error) };
}

/** 序列化比较键；对象自有键已在 snapshot 中排序，序列化结果稳定。 */
export function outcomeKey(outcome) {
  return JSON.stringify(outcome);
}

function isThenable(value) {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof value.then === "function"
  );
}

/** 编译入口函数 `f`；编译错误直接由调用方捕获归类。 */
export function compileProgram(source) {
  return compile(source, { functionName: "f", sourceType: "script" }).module;
}

/**
 * 原生执行：注入了 `log()` 的独立包装函数，参数每次重新克隆，互不污染。
 */
export async function runNative(source, inputs) {
  const logs = [];
  const log = (...args) => {
    logs.push(args.map((arg) => snapshot(arg)));
  };
  const args = structuredClone(inputs);
  try {
    const factory = new Function("log", `${source}\nreturn f;`);
    const fn = factory(log);
    let result = fn(...args);
    if (isThenable(result)) result = await result;
    return {
      status: "return",
      value: snapshot(result),
      logs,
      inputs: snapshot(args),
    };
  } catch (error) {
    return {
      status: "throw",
      error: describeThrown(error),
      logs,
      inputs: snapshot(args),
    };
  }
}

/**
 * VM 执行：globals 派生自 globalThis（可访问 Math / Promise / Symbol 等内建），
 * 仅额外注入 `log`；其余全局解析语义与产物一致。
 */
export async function runVM(module, inputs, options = {}) {
  const logs = [];
  const log = (...args) => {
    logs.push(args.map((arg) => snapshot(arg)));
  };
  const globals = Object.create(globalThis);
  globals.log = log;
  const args = structuredClone(inputs);
  try {
    let result = executeFunction(module, 0, {
      args,
      globalObject: globals,
      maxSteps: options.maxSteps,
    });
    if (isThenable(result)) result = await result;
    return {
      status: "return",
      value: snapshot(result),
      logs,
      inputs: snapshot(args),
    };
  } catch (error) {
    return {
      status: "throw",
      error: describeThrown(error),
      logs,
      inputs: snapshot(args),
    };
  }
}

/** 比较一组输入下原生与 VM 的结果是否完全一致。 */
export function outcomesEqual(nativeOutcome, vmOutcome) {
  return outcomeKey(nativeOutcome) === outcomeKey(vmOutcome);
}
