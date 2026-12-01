/**
 * 栈式虚拟机解释器（M4：闭包版）。
 *
 * 变量访问基于环境单元（Cell）：本函数用 LOAD_LOCAL/STORE_LOCAL，祖先函数用
 * LOAD_UP/STORE_UP（按深度）。嵌套函数通过 MAKE_CLOSURE 捕获当前环境；调用闭包
 * 时新帧的 parent 指向捕获环境，实现词法作用域与共享可变状态。
 */

import { ByteveilError } from "../diagnostics/diagnostic.js";
import type { BytecodeModule } from "../bytecode/container.js";
import { NO_NAME } from "../bytecode/container.js";
import { isOpcode, opcodeName, OP } from "../bytecode/isa.js";
import { BytecodeFormatError, BytecodeReader } from "../bytecode/reader.js";
import type { EnvironmentRecord, VMFrame } from "./frame.js";
import {
  callHost,
  getGlobal,
  getProperty,
  setProperty,
} from "./host-interop.js";

/** VM 函数值句柄：携带定义处环境，CALL 时据此建立新帧。 */
export interface VMFunctionHandle {
  readonly __byteveilVM: true;
  readonly functionId: number;
  readonly environment?: EnvironmentRecord;
}

export function makeVMFunction(
  functionId: number,
  environment?: EnvironmentRecord,
): VMFunctionHandle {
  return { __byteveilVM: true, functionId, environment };
}

export function isVMFunctionHandle(value: unknown): value is VMFunctionHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __byteveilVM?: unknown }).__byteveilVM === true
  );
}

/** VM 类句柄：持有原型对象与构造函数编号。 */
export interface VMClassHandle {
  readonly __byteveilClass: true;
  readonly prototype: object;
  readonly ctor: number;
}

export function isVMClassHandle(value: unknown): value is VMClassHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __byteveilClass?: unknown }).__byteveilClass === true
  );
}

export interface ExecuteOptions {
  args?: unknown[];
  thisValue?: unknown;
  globalObject?: object;
}

function popStack(frame: VMFrame): unknown {
  if (frame.stack.length === 0) {
    throw new ByteveilError("Byteveil VM: 操作数栈下溢");
  }
  return frame.stack.pop();
}

function pushFrame(
  frames: VMFrame[],
  module: BytecodeModule,
  functionId: number,
  thisValue: unknown,
  args: unknown[],
  captured?: EnvironmentRecord,
): void {
  const fn = module.functions[functionId];
  if (!fn) {
    throw new ByteveilError(`Byteveil VM: 无效的函数索引 ${functionId}`);
  }
  const cells = new Array(fn.localCount);
  for (let i = 0; i < fn.localCount; i++) {
    cells[i] = { value: undefined, initialized: false };
  }
  const count = Math.min(args.length, fn.paramCount);
  for (let i = 0; i < count; i++) {
    cells[i]!.value = args[i];
    cells[i]!.initialized = true;
  }

  const reader = new BytecodeReader(
    module.code,
    fn.codeOffset,
    fn.codeOffset + fn.codeLength,
  );
  frames.push({
    functionId,
    reader,
    environment: { parent: captured, cells },
    stack: [],
    thisValue,
    args,
  });
}

function resolveCell(
  frame: VMFrame,
  depth: number,
  index: number,
): { value: unknown; initialized: boolean } {
  let env: EnvironmentRecord | undefined = frame.environment;
  for (let i = 0; i < depth; i++) {
    env = env?.parent;
    if (!env) {
      throw new ByteveilError(`Byteveil VM: 环境深度越界 ${depth}`);
    }
  }
  const cell = env!.cells[index];
  if (!cell) {
    throw new ByteveilError(`Byteveil VM: 单元索引越界 ${index}`);
  }
  return cell;
}

/** 在函数的异常表中查找覆盖 ip 的处理器。 */
function findHandler(
  module: BytecodeModule,
  functionId: number,
  ip: number,
): { handler: number } | undefined {
  for (const entry of module.exceptions) {
    if (
      entry.functionId === functionId &&
      ip >= entry.start &&
      ip < entry.end
    ) {
      return entry;
    }
  }
  return undefined;
}

/** 在指定模块中执行某个函数，返回其返回值或抛出异常。 */
export function executeFunction(
  module: BytecodeModule,
  functionId: number,
  options: ExecuteOptions = {},
): unknown {
  if (module.functions.length === 0) {
    throw new ByteveilError("Byteveil VM: 模块中没有可执行函数");
  }

  const globalObject = options.globalObject ?? globalThis;
  const frames: VMFrame[] = [];
  pushFrame(frames, module, functionId, options.thisValue, options.args ?? []);

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const reader = frame.reader;

    if (reader.remaining() === 0) {
      frames.pop();
      const value: unknown =
        frame.constructResult !== undefined ? frame.constructResult : undefined;
      if (frames.length > 0) frames[frames.length - 1]!.stack.push(value);
      else return value;
      continue;
    }

    const op = reader.readU8();
    if (!isOpcode(op)) {
      throw new BytecodeFormatError(`非法 Opcode ${op} @ ${reader.pos - 1}`);
    }

    try {
      switch (op) {
        case OP.NOP:
          break;

        case OP.PUSH_CONST: {
          const index = reader.readU32();
          if (index >= module.constants.length) {
            throw new BytecodeFormatError(`常量索引越界: ${index}`);
          }
          frame.stack.push(module.constants[index]);
          break;
        }

        case OP.PUSH_UNDEFINED:
          frame.stack.push(undefined);
          break;

        case OP.LOAD_LOCAL: {
          const slot = reader.readU32();
          frame.stack.push(resolveCell(frame, 0, slot).value);
          break;
        }

        case OP.STORE_LOCAL: {
          const slot = reader.readU32();
          const cell = resolveCell(frame, 0, slot);
          cell.value = popStack(frame);
          cell.initialized = true;
          break;
        }

        case OP.LOAD_UP: {
          const depth = reader.readU32();
          const slot = reader.readU32();
          frame.stack.push(resolveCell(frame, depth, slot).value);
          break;
        }

        case OP.STORE_UP: {
          const depth = reader.readU32();
          const slot = reader.readU32();
          const cell = resolveCell(frame, depth, slot);
          cell.value = popStack(frame);
          cell.initialized = true;
          break;
        }

        case OP.MAKE_CLOSURE: {
          const fid = reader.readU32();
          frame.stack.push(makeVMFunction(fid, frame.environment));
          break;
        }

        case OP.REST: {
          const start = reader.readU32();
          frame.stack.push(frame.args.slice(start));
          break;
        }

        case OP.MAKE_CLASS: {
          const ctor = reader.readU32();
          const proto = popStack(frame);
          frame.stack.push({ __byteveilClass: true, prototype: proto, ctor });
          break;
        }

        case OP.CONSTRUCT: {
          const argc = reader.readU32();
          const args = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          if (isVMClassHandle(callee)) {
            const instance = Object.create(callee.prototype as object);
            if (callee.ctor !== NO_NAME) {
              pushFrame(frames, module, callee.ctor, instance, args);
              frames[frames.length - 1]!.constructResult = instance;
            } else {
              frame.stack.push(instance);
            }
          } else if (typeof callee === "function") {
            frame.stack.push(Reflect.construct(callee, args));
          } else {
            throw new TypeError("Byteveil VM: 构造目标不可构造");
          }
          break;
        }

        case OP.LOAD_GLOBAL: {
          const nameIndex = reader.readU32();
          const name = module.constants[nameIndex];
          if (
            nameIndex >= module.constants.length ||
            typeof name !== "string"
          ) {
            throw new BytecodeFormatError(`非法的全局名索引: ${nameIndex}`);
          }
          frame.stack.push(getGlobal(globalObject, name));
          break;
        }

        case OP.GET_PROP: {
          const key = popStack(frame);
          const object = popStack(frame);
          frame.stack.push(getProperty(object, key));
          break;
        }

        case OP.SET_PROP: {
          const value = popStack(frame);
          const key = popStack(frame);
          const object = popStack(frame);
          setProperty(object, key, value);
          break;
        }

        case OP.DUP: {
          const top = frame.stack[frame.stack.length - 1];
          frame.stack.push(top);
          break;
        }

        case OP.POP:
          popStack(frame);
          break;

        case OP.ADD: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) + (right as number));
          break;
        }
        case OP.SUB: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) - (right as number));
          break;
        }
        case OP.MUL: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) * (right as number));
          break;
        }
        case OP.DIV: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) / (right as number));
          break;
        }
        case OP.MOD: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) % (right as number));
          break;
        }
        case OP.STRICT_EQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push(left === right);
          break;
        }
        case OP.STRICT_NEQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push(left !== right);
          break;
        }
        case OP.EQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          // eslint-disable-next-line eqeqeq
          frame.stack.push((left as never) == (right as never));
          break;
        }
        case OP.NEQ: {
          const right = popStack(frame);
          const left = popStack(frame);
          // eslint-disable-next-line eqeqeq
          frame.stack.push((left as never) != (right as never));
          break;
        }
        case OP.LT: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) < (right as number));
          break;
        }
        case OP.GT: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) > (right as number));
          break;
        }
        case OP.LTE: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) <= (right as number));
          break;
        }
        case OP.GTE: {
          const right = popStack(frame);
          const left = popStack(frame);
          frame.stack.push((left as number) >= (right as number));
          break;
        }
        case OP.LOAD_THIS:
          frame.stack.push(frame.thisValue);
          break;
        case OP.NEW_OBJECT:
          frame.stack.push({});
          break;
        case OP.NEW_ARRAY: {
          const length = reader.readU32();
          frame.stack.push(new Array(length));
          break;
        }
        case OP.TYPEOF:
          frame.stack.push(typeof popStack(frame));
          break;
        case OP.VOID:
          popStack(frame);
          frame.stack.push(undefined);
          break;
        case OP.NOT:
          frame.stack.push(!popStack(frame));
          break;
        case OP.NEG:
          frame.stack.push(-(popStack(frame) as number));
          break;

        case OP.JUMP: {
          const target = reader.readU32();
          reader.pos = target;
          break;
        }
        case OP.JUMP_IF_FALSE: {
          const target = reader.readU32();
          if (!popStack(frame)) reader.pos = target;
          break;
        }

        case OP.CALL: {
          // 调用约定：栈布局 [thisArg, callee, ...args]。
          const argc = reader.readU32();
          const args = frame.stack.splice(frame.stack.length - argc, argc);
          const callee = popStack(frame);
          const thisArg = popStack(frame);
          if (isVMFunctionHandle(callee)) {
            pushFrame(
              frames,
              module,
              callee.functionId,
              thisArg,
              args,
              callee.environment,
            );
          } else {
            frame.stack.push(callHost(callee, thisArg, args));
          }
          break;
        }

        case OP.RETURN: {
          const value =
            frame.constructResult !== undefined
              ? frame.constructResult
              : frame.stack.pop();
          frames.pop();
          if (frames.length > 0) frames[frames.length - 1]!.stack.push(value);
          else return value;
          break;
        }
        case OP.THROW:
          throw popStack(frame);
        case OP.HALT:
          return undefined;

        default:
          throw new BytecodeFormatError(
            `未实现的 Opcode: ${opcodeName(op)} (${op})`,
          );
      }
    } catch (err) {
      // 异常处理：在当前帧及其调用者中查找处理器；找到则跳转，否则继续向上传播。
      let handled = false;
      while (frames.length > 0) {
        const f = frames[frames.length - 1]!;
        const entry = findHandler(module, f.functionId, f.reader.pos - 1);
        if (entry) {
          f.stack.push(err);
          f.reader.pos = entry.handler;
          handled = true;
          break;
        }
        frames.pop();
      }
      if (!handled) throw err;
      continue;
    }
  }

  return undefined;
}

/** 执行模块入口函数（函数 #0）。 */
export function execute(
  module: BytecodeModule,
  options: ExecuteOptions = {},
): unknown {
  return executeFunction(module, 0, options);
}
