/**
 * 构造器内联与「循环内非逃逸 new」标量替换。
 *
 * 形态：
 *   class C { constructor(x) { this.x = x; } ... }
 *   const q = new C(expr);   // q 只被常量属性读取消费 / 被可内联方法用作 this
 *   ... q.x ...
 *
 * 编译期证明类绑定未逃逸（原型不能被外部改写、无访问器成员）、构造器为单块
 * 直线体、对象绑定不逃逸（所有读取都是已知字段）后，去掉构造器调用与对象
 * 分配，把构造器里的 `this.field = expr` 直接写进字段临时槽，读取改为读槽。
 * 派生类会递归展开 `super(...)` 的基类构造器，字段共享同一组临时槽。
 *
 * 保守策略：任何一步无法证明就原样返回原 IR，不插运行时守卫。
 */

import type { BindingId } from "../analysis/binding.js";
import type { Constant } from "../bytecode/container.js";
import {
  TEMP_BINDING_BASE,
  type BasicBlock,
  type BlockId,
  type FunctionIR,
  type IRInstruction,
} from "./nodes.js";
import { scanClassBindings } from "./class-method-table.js";
import { instructionBindings, remapInstruction } from "./relocate.js";
import { slotAccess } from "./slots.js";
import { stackPopsPushes } from "./stack-flow.js";
import { blockSuccessors } from "./successors.js";

const MAX_CTOR_BODY = 64;
const MAX_ROUNDS = 16;

interface ClassEntry {
  readonly ctorId: number;
  readonly derived: boolean;
  readonly bindings: Set<BindingId>;
  readonly definingFn: FunctionIR;
  superCtorId?: number;
}

interface ScalarizeContext {
  readonly allIrs: readonly FunctionIR[];
  readonly captured: ReadonlySet<BindingId>;
  readonly byId: Map<number, FunctionIR>;
  readonly entries: ClassEntry[];
  readonly entryByCtor: Map<number, ClassEntry>;
  readonly bindingToEntry: Map<BindingId, ClassEntry>;
  readonly ambiguousBindings: Set<BindingId>;
  readonly defCounts: Map<BindingId, number>;
  readonly refBlocks: Map<BindingId, Set<string>>;
  readonly safetyCache: Map<number, boolean>;
  readonly accessorFnCache: Map<FunctionIR, boolean>;
  /** 模块内出现原型改写相关操作时，保守放弃构造器标量替换。 */
  readonly prototypeMutationSuspected: boolean;
}

const contextCache = new WeakMap<
  readonly FunctionIR[],
  { captured: ReadonlySet<BindingId>; context: ScalarizeContext }
>();

function getContext(
  allIrs: readonly FunctionIR[],
  captured: ReadonlySet<BindingId>,
): ScalarizeContext {
  const cached = contextCache.get(allIrs);
  if (cached && cached.captured === captured) return cached.context;
  const context = buildContext(allIrs, captured);
  contextCache.set(allIrs, { captured, context });
  return context;
}

function buildContext(
  allIrs: readonly FunctionIR[],
  captured: ReadonlySet<BindingId>,
): ScalarizeContext {
  const byId = new Map<number, FunctionIR>();
  for (const f of allIrs) byId.set(f.id, f);

  const scan = scanClassBindings(allIrs);
  const entries: ClassEntry[] = [];
  const entryByCtor = new Map<number, ClassEntry>();
  const bindingToEntry = new Map<BindingId, ClassEntry>();
  const ambiguousBindings = new Set<BindingId>();
  for (const [ctorId, definingFn] of scan.ctorDefiningFn) {
    const entry: ClassEntry = {
      ctorId,
      derived: scan.ctorDerived.get(ctorId) === true,
      bindings: new Set(scan.ctorBindings.get(ctorId) ?? []),
      definingFn,
    };
    entries.push(entry);
    entryByCtor.set(ctorId, entry);
    for (const binding of entry.bindings) {
      const prev = bindingToEntry.get(binding);
      if (prev !== undefined && prev !== entry) {
        ambiguousBindings.add(binding);
        continue;
      }
      bindingToEntry.set(binding, entry);
    }
  }

  // 派生的父构造器：由该类的实例方法元数据（owningClassSuperConstructorId）给出。
  for (const entry of entries) {
    if (!entry.derived) continue;
    for (const f of allIrs) {
      if (
        f.owningClassConstructorId === entry.ctorId &&
        f.owningClassSuperConstructorId !== undefined
      ) {
        entry.superCtorId = f.owningClassSuperConstructorId;
        break;
      }
    }
  }

  const suspiciousKeys = new Set<string>([
    "defineProperty",
    "defineProperties",
    "setPrototypeOf",
    "__defineSetter__",
    "__proto__",
  ]);
  let prototypeMutationSuspected = false;
  for (const f of allIrs) {
    for (const block of f.blocks) {
      for (let i = 0; i < block.instructions.length; i++) {
        const ins = block.instructions[i]!;
        if (ins.op === "load-global" && ins.name === "Reflect") {
          prototypeMutationSuspected = true;
          break;
        }
        if (ins.op === "load-global" && ins.name === "Object") {
          // 编译器自身的派生类原型构造只用 Object.create；其余对全局 Object
          // 的访问可能改写原型（defineProperty / setPrototypeOf / assign 等），
          // 为保守起见放弃标量替换。
          let usesCreate = false;
          for (
            let k = i + 1;
            k < Math.min(block.instructions.length, i + 6);
            k++
          ) {
            const n = block.instructions[k]!;
            if (
              (n.op === "get-property-const" || n.op === "push-const") &&
              (n.op === "get-property-const" ? n.key : n.value) === "create"
            ) {
              usesCreate = true;
              break;
            }
          }
          if (!usesCreate) {
            prototypeMutationSuspected = true;
            break;
          }
        }
        if (
          (ins.op === "push-const" || ins.op === "store-const-local") &&
          typeof ins.value === "string" &&
          suspiciousKeys.has(ins.value)
        ) {
          prototypeMutationSuspected = true;
          break;
        }
        if (
          ins.op === "get-property-const" &&
          typeof ins.key === "string" &&
          (ins.key === "prototype" || suspiciousKeys.has(ins.key))
        ) {
          prototypeMutationSuspected = true;
          break;
        }
        if (
          ins.op === "get-property-local-const" &&
          typeof ins.key === "string" &&
          suspiciousKeys.has(ins.key)
        ) {
          prototypeMutationSuspected = true;
          break;
        }
        if (
          (ins.op === "set-property-local-const" ||
            ins.op === "set-property-const-local") &&
          typeof ins.key === "string" &&
          suspiciousKeys.has(ins.key)
        ) {
          prototypeMutationSuspected = true;
          break;
        }
      }
      if (prototypeMutationSuspected) break;
    }
    if (prototypeMutationSuspected) break;
  }

  const defCounts = new Map<BindingId, number>();
  const refBlocks = new Map<BindingId, Set<string>>();
  const addRef = (binding: BindingId, key: string): void => {
    let set = refBlocks.get(binding);
    if (!set) refBlocks.set(binding, (set = new Set()));
    set.add(key);
  };
  for (const f of allIrs) {
    for (const block of f.blocks) {
      const blockKey = `${f.id}:${block.id}`;
      for (const ins of block.instructions) {
        const access = slotAccess(ins);
        if (access) {
          for (const def of access.defs) {
            defCounts.set(def, (defCounts.get(def) ?? 0) + 1);
            addRef(def, blockKey);
          }
          for (const use of access.uses) addRef(use, blockKey);
        }
        for (const b of instructionBindings(ins)) addRef(b, blockKey);
      }
    }
  }

  return {
    allIrs,
    captured,
    byId,
    entries,
    entryByCtor,
    bindingToEntry,
    ambiguousBindings,
    defCounts,
    refBlocks,
    safetyCache: new Map(),
    accessorFnCache: new Map(),
    prototypeMutationSuspected,
  };
}

/** 属性键规范化；`__proto__` 会触发原型 setter，私有 mangled 键会触发品牌校验，均不支持。 */
function canonicalFieldKey(value: Constant | undefined): string | undefined {
  if (typeof value === "string") {
    if (value === "__proto__" || value.startsWith("__bvP")) return undefined;
    return value;
  }
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return String(value);
  return undefined;
}

function functionHasClassAccessors(
  ctx: ScalarizeContext,
  f: FunctionIR,
): boolean {
  const cached = ctx.accessorFnCache.get(f);
  if (cached !== undefined) return cached;
  let result = false;
  for (const block of f.blocks) {
    for (const ins of block.instructions) {
      if (ins.op === "make-accessor") {
        result = true;
        break;
      }
      if (ins.op === "define-class-member" && ins.kind !== "method") {
        result = true;
        break;
      }
      if (ins.op === "define-field") {
        result = true;
        break;
      }
    }
    if (result) break;
  }
  ctx.accessorFnCache.set(f, result);
  return result;
}

// ── 类句柄安全校验 ────────────────────────────────────────────────────────

interface ClassToken {
  readonly cls: boolean;
  readonly binding?: BindingId;
}

const UNKNOWN_TOKEN: ClassToken = { cls: false };

/** 预扫描：收集被 `make-derived-class` 当作父类使用的类句柄临时绑定。 */
function collectSuperAliases(
  ctx: ScalarizeContext,
  aliasSet: ReadonlySet<BindingId>,
): Set<BindingId> {
  const result = new Set<BindingId>();
  for (const f of ctx.allIrs) {
    for (const block of f.blocks) {
      const stack: ClassToken[] = [];
      for (const ins of block.instructions) {
        switch (ins.op) {
          case "load-local":
            stack.push({
              cls: aliasSet.has(ins.binding),
              binding: ins.binding,
            });
            continue;
          case "load-local2":
            stack.push({ cls: aliasSet.has(ins.first), binding: ins.first });
            stack.push({ cls: aliasSet.has(ins.second), binding: ins.second });
            continue;
          case "load-up":
            stack.push({
              cls: aliasSet.has(ins.binding),
              binding: ins.binding,
            });
            continue;
          case "make-derived-class": {
            const superTok = stack.pop();
            const protoTok = stack.pop();
            if (superTok?.cls && superTok.binding !== undefined) {
              result.add(superTok.binding);
            }
            void protoTok;
            stack.push({ cls: false, binding: undefined });
            continue;
          }
          case "construct": {
            const argc = ins.argc;
            if (stack.length >= argc + 1) stack.length -= argc + 1;
            else stack.length = 0;
            stack.push({ cls: false, binding: undefined });
            continue;
          }
          case "store-local":
          case "store-const-local":
          case "init-binding":
          case "init-const-binding":
          case "init-local-binding":
          case "copy-local": {
            const flow = stackPopsPushes(ins);
            if (flow.pops > 0) {
              if (stack.length >= flow.pops) stack.length -= flow.pops;
              else stack.length = 0;
            }
            for (let j = 0; j < flow.pushes; j++)
              stack.push({ cls: false, binding: undefined });
            continue;
          }
          default:
            break;
        }
        const flow = stackPopsPushes(ins);
        if (flow.pops > 0) {
          if (stack.length >= flow.pops) stack.length -= flow.pops;
          else stack.length = 0;
        }
        for (let j = 0; j < flow.pushes; j++)
          stack.push({ cls: false, binding: undefined });
      }
    }
  }
  return result;
}

/** 收集某类句柄（含副本）的全部绑定：种子绑定 + 单次定义的临时副本。 */
function collectClassAliases(
  ctx: ScalarizeContext,
  entry: ClassEntry,
): Set<BindingId> | undefined {
  const aliasSet = new Set<BindingId>(entry.bindings);
  let changed = true;
  let guard = 0;
  while (changed && guard < 8) {
    guard++;
    changed = false;
    for (const f of ctx.allIrs) {
      for (const block of f.blocks) {
        for (const ins of block.instructions) {
          let source: BindingId | undefined;
          let target: BindingId | undefined;
          if (ins.op === "copy-local") {
            source = ins.source;
            target = ins.target;
          } else if (ins.op === "init-local-binding") {
            source = ins.source;
            target = ins.target;
          }
          if (source === undefined || target === undefined) continue;
          if (!aliasSet.has(source) || aliasSet.has(target)) continue;
          if (ctx.ambiguousBindings.has(target)) continue;
          if (target < TEMP_BINDING_BASE) continue;
          if ((ctx.defCounts.get(target) ?? 0) !== 1) continue;
          aliasSet.add(target);
          changed = true;
        }
      }
    }
  }
  for (const b of aliasSet) {
    if (ctx.ambiguousBindings.has(b)) return undefined;
  }
  return aliasSet;
}

/**
 * 校验类句柄没有被用户代码持有 / 传入外部 / 改原型，且类内没有访问器成员。
 * 允许编译器自身生成的类定义语句、构造调用与 `extends` 读取 prototype。
 */
function validateClassEntry(ctx: ScalarizeContext, entry: ClassEntry): boolean {
  const cached = ctx.safetyCache.get(entry.ctorId);
  if (cached !== undefined) return cached;
  ctx.safetyCache.set(entry.ctorId, false);
  if (ctx.prototypeMutationSuspected) return false;
  if (functionHasClassAccessors(ctx, entry.definingFn)) return false;

  const aliasSet = collectClassAliases(ctx, entry);
  if (!aliasSet) return false;
  const superAliases = collectSuperAliases(ctx, aliasSet);

  for (const f of ctx.allIrs) {
    for (const block of f.blocks) {
      if (
        !validateClassBlock(ctx, block, aliasSet, superAliases, entry.ctorId)
      ) {
        return false;
      }
    }
  }

  if (entry.derived) {
    if (entry.superCtorId === undefined) return false;
    const superEntry = ctx.entryByCtor.get(entry.superCtorId);
    if (!superEntry || !validateClassEntry(ctx, superEntry)) return false;
  }

  ctx.safetyCache.set(entry.ctorId, true);
  return true;
}

function validateClassBlock(
  ctx: ScalarizeContext,
  block: BasicBlock,
  aliasSet: ReadonlySet<BindingId>,
  superAliases: ReadonlySet<BindingId>,
  entryCtorId: number,
): boolean {
  void ctx;
  const stack: ClassToken[] = [];
  let failed = false;
  const fail = (): void => {
    failed = true;
  };
  const popTok = (): ClassToken => {
    if (stack.length === 0) return UNKNOWN_TOKEN;
    return stack.pop()!;
  };
  const pushTok = (t: ClassToken): void => {
    stack.push(t);
  };
  for (const ins of block.instructions) {
    if (failed) return false;
    const binds = instructionBindings(ins);
    const touchesAlias = binds.some((b) => aliasSet.has(b));

    switch (ins.op) {
      case "load-local":
        pushTok({ cls: aliasSet.has(ins.binding), binding: ins.binding });
        continue;
      case "load-local2":
        pushTok({ cls: aliasSet.has(ins.first), binding: ins.first });
        pushTok({ cls: aliasSet.has(ins.second), binding: ins.second });
        continue;
      case "load-up":
        pushTok({ cls: aliasSet.has(ins.binding), binding: ins.binding });
        continue;
      case "push-const":
      case "push-undefined":
      case "load-global":
      case "load-this":
      case "new-object":
      case "load-new-target":
      case "load-import-meta":
      case "load-well-known-symbol":
        pushTok(UNKNOWN_TOKEN);
        continue;
      case "dup": {
        const top = stack.length > 0 ? stack[stack.length - 1]! : UNKNOWN_TOKEN;
        pushTok(top);
        continue;
      }
      case "pop":
        popTok();
        continue;
      case "mark-tdz":
      case "mark-const":
      case "refresh-binding":
      case "prologue-end":
        continue;
      case "cmp-local-const":
      case "cmp-branch":
        // 只比较类句柄身份，不会泄漏或修改原型。
        continue;
      case "copy-local":
      case "init-local-binding": {
        const srcAlias = aliasSet.has(ins.source);
        const dstAlias = aliasSet.has(ins.target);
        if (srcAlias !== dstAlias) fail();
        continue;
      }
      case "store-local":
      case "init-binding": {
        const t = popTok();
        const dstAlias = aliasSet.has(ins.binding);
        if (dstAlias) {
          if (!t.cls) fail();
        } else if (t.cls) {
          fail();
        }
        continue;
      }
      case "store-const-local":
      case "init-const-binding":
      case "init-undefined-binding":
        if (aliasSet.has(ins.binding)) fail();
        continue;
      case "get-property-local-const": {
        if (aliasSet.has(ins.binding)) {
          if (
            typeof ins.key !== "string" ||
            ins.key !== "prototype" ||
            ins.binding < TEMP_BINDING_BASE ||
            !superAliases.has(ins.binding)
          ) {
            fail();
          }
          pushTok(UNKNOWN_TOKEN);
          continue;
        }
        pushTok(UNKNOWN_TOKEN);
        continue;
      }
      case "get-property-local-const-store":
        if (aliasSet.has(ins.source) || aliasSet.has(ins.target)) fail();
        continue;
      case "get-property-local-dynamic":
        if (aliasSet.has(ins.target) || aliasSet.has(ins.key)) fail();
        pushTok(UNKNOWN_TOKEN);
        continue;
      case "optional-get-property-const":
        if (aliasSet.has(ins.source) || aliasSet.has(ins.target)) fail();
        continue;
      case "nullish-select-local":
        if (aliasSet.has(ins.binding)) fail();
        continue;
      case "set-property-local":
        if (
          aliasSet.has(ins.obj) ||
          aliasSet.has(ins.key) ||
          aliasSet.has(ins.value)
        )
          fail();
        continue;
      case "set-property-local-const":
        if (aliasSet.has(ins.obj) || aliasSet.has(ins.value)) fail();
        continue;
      case "set-property-const-local":
        if (aliasSet.has(ins.obj)) fail();
        continue;
      case "prop-accum-local":
        if (
          aliasSet.has(ins.obj) ||
          aliasSet.has(ins.key) ||
          aliasSet.has(ins.source) ||
          aliasSet.has(ins.result)
        )
          fail();
        continue;
      case "prop-accum-const-local":
        if (
          aliasSet.has(ins.obj) ||
          aliasSet.has(ins.key) ||
          aliasSet.has(ins.result)
        )
          fail();
        continue;
      case "construct": {
        const argc = ins.argc;
        const args: ClassToken[] = [];
        for (let j = 0; j < argc; j++) args.push(popTok());
        const callee = popTok();
        if (args.some((t) => t.cls)) fail();
        void callee;
        pushTok(UNKNOWN_TOKEN);
        continue;
      }
      case "make-derived-class": {
        const superTok = popTok();
        const protoTok = popTok();
        if (protoTok.cls) fail();
        void superTok;
        pushTok({ cls: ins.ctor === entryCtorId, binding: undefined });
        continue;
      }
      case "make-class": {
        const protoTok = popTok();
        if (protoTok.cls) fail();
        pushTok({ cls: ins.ctor === entryCtorId, binding: undefined });
        continue;
      }
      case "get-proto": {
        popTok();
        pushTok(UNKNOWN_TOKEN);
        continue;
      }
      case "set-function-name": {
        const t = popTok();
        pushTok(t);
        continue;
      }
      case "set-function-name-key": {
        const t = popTok();
        if (t.cls) fail();
        pushTok(t);
        continue;
      }
      case "get-property":
      case "get-property-const": {
        let key: Constant | undefined;
        if (ins.op === "get-property-const") {
          key = ins.key;
          const obj = popTok();
          if (obj.cls) fail();
          void key;
          pushTok(UNKNOWN_TOKEN);
          continue;
        }
        popTok();
        const obj = popTok();
        if (obj.cls) {
          fail();
        }
        pushTok(UNKNOWN_TOKEN);
        continue;
      }
      default:
        break;
    }

    if (touchesAlias) {
      // 不在上面白名单内的指令直接引用了类句柄绑定：保守拒绝。
      return false;
    }

    const flow = stackPopsPushes(ins);
    if (flow.pops > 0) {
      for (let j = 0; j < flow.pops; j++) {
        const t = popTok();
        if (t.cls) fail();
      }
    }
    for (let j = 0; j < flow.pushes; j++) pushTok(UNKNOWN_TOKEN);
  }
  if (failed) {
    return false;
  }
  if (stack.some((t) => t.cls)) {
    return false;
  }
  const term = block.terminator;
  if (term.op === "return") {
    // 返回类句柄本身（或栈上残留类句柄）视为逃逸。
    if (stack.some((t) => t.cls)) return false;
  }
  return true;
}

// ── 构造器翻译 ────────────────────────────────────────────────────────────

type FieldWriteSource =
  | { readonly kind: "const"; readonly value: Constant }
  | { readonly kind: "binding"; readonly binding: BindingId };

interface FieldTempIo {
  getFieldTemp(key: string): BindingId;
}

interface TranslateIo extends FieldTempIo {
  paramTemps: BindingId[];
  allocateTemp(): BindingId;
  resolveUp(binding: BindingId, depth: number): BindingId | undefined;
}

interface TranslateResult {
  readonly instructions: IRInstruction[];
  readonly fields: string[];
}

interface TranslateStackToken {
  readonly kind: "this" | "value" | "home" | "super-callee";
  readonly constValue?: Constant;
  readonly hasConst?: boolean;
}

function cloneConstToken(value: Constant): TranslateStackToken {
  return { kind: "value", constValue: value, hasConst: true };
}

function valueToken(): TranslateStackToken {
  return { kind: "value" };
}

/**
 * 把单块构造器翻译成直接写字段临时槽的指令序列。
 * 无法等价翻译时返回 undefined。
 */
function translateConstructor(
  ctorIr: FunctionIR,
  superIr: FunctionIR | undefined,
  ctx: ScalarizeContext,
  caller: FunctionIR,
  io: TranslateIo,
  depth: number,
): TranslateResult | undefined {
  if (depth > 4) return undefined;
  if (!ctorIr.isClassConstructor) return undefined;
  if (ctorIr.async || ctorIr.generator || ctorIr.hasNestedFunction)
    return undefined;
  if (ctorIr.blocks.length !== 1) return undefined;
  const block = ctorIr.blocks[0]!;
  if (block.handler !== undefined || block.finallyHandler !== undefined)
    return undefined;
  if (block.terminator.op !== "return") return undefined;
  if (block.instructions.length > MAX_CTOR_BODY) return undefined;

  const derived = ctorIr.derived;
  if (derived && superIr === undefined) return undefined;
  if (!derived && superIr !== undefined) return undefined;
  if (superIr) {
    if (!superIr.isClassConstructor || superIr.derived) return undefined;
    if (superIr.blocks.length !== 1) return undefined;
  }

  const paramBindingToTemp = new Map<BindingId, BindingId>();
  for (let i = 0; i < ctorIr.params.length; i++) {
    const temp = io.paramTemps[i];
    if (temp === undefined) return undefined;
    paramBindingToTemp.set(ctorIr.params[i]!, temp);
  }
  const bindingMap = new Map<BindingId, BindingId>();
  const mapBinding = (id: BindingId): BindingId => {
    const known = bindingMap.get(id);
    if (known !== undefined) return known;
    const fromParam = paramBindingToTemp.get(id);
    if (fromParam !== undefined) {
      bindingMap.set(id, fromParam);
      return fromParam;
    }
    const fresh = io.allocateTemp();
    bindingMap.set(id, fresh);
    return fresh;
  };

  const out: IRInstruction[] = [];
  const emit = (ins: IRInstruction): void => {
    out.push(ins);
  };
  const aliasState = new Set<BindingId>();
  const constOf = new Map<BindingId, Constant>();
  const writtenFields = new Set<string>();
  const fieldOrder: string[] = [];
  const tokens: TranslateStackToken[] = [];
  let sawSuperCall = false;
  let homeCount = 0;

  const pushToken = (t: TranslateStackToken): void => {
    tokens.push(t);
  };
  const popToken = (): TranslateStackToken | undefined => tokens.pop();
  const peekToken = (): TranslateStackToken | undefined =>
    tokens[tokens.length - 1];

  const remap = (ins: IRInstruction): IRInstruction =>
    remapInstruction(
      ins,
      mapBinding,
      (fn) => fn,
      (priv) => priv,
    );

  const requireFieldKey = (key: string | undefined): string | undefined => {
    if (key === undefined) return undefined;
    if (!writtenFields.has(key)) return undefined;
    return key;
  };

  const emitFieldWrite = (
    key: string,
    value: FieldWriteSource,
    temp: BindingId,
  ): void => {
    if (!writtenFields.has(key)) fieldOrder.push(key);
    writtenFields.add(key);
    if (value.kind === "const") {
      if (value.value === undefined) {
        emit({ op: "push-undefined" });
        emit({ op: "store-local", binding: temp });
      } else {
        emit({ op: "store-const-local", binding: temp, value: value.value });
      }
    } else {
      emit({ op: "copy-local", source: value.binding, target: temp });
    }
  };

  const resolveBindingValue = (
    binding: BindingId,
  ): FieldWriteSource | undefined => {
    if (aliasState.has(binding)) return undefined;
    if (constOf.has(binding)) {
      return { kind: "const", value: constOf.get(binding)! };
    }
    return { kind: "binding", binding: mapBinding(binding) };
  };

  const keyFromBinding = (binding: BindingId): string | undefined => {
    if (!constOf.has(binding)) return undefined;
    return canonicalFieldKey(constOf.get(binding));
  };

  let superArgsTemps: BindingId[] | undefined;
  const ensureSuperParamTemps = (): BindingId[] => {
    if (superArgsTemps) return superArgsTemps;
    const temps: BindingId[] = [];
    for (let i = 0; i < (superIr?.params.length ?? 0); i++) {
      temps.push(io.allocateTemp());
    }
    superArgsTemps = temps;
    return temps;
  };

  for (const ins of block.instructions) {
    switch (ins.op) {
      case "load-this":
        pushToken({ kind: "this" });
        break;
      case "load-home":
        homeCount++;
        pushToken({ kind: "home" });
        break;
      case "load-local": {
        if (aliasState.has(ins.binding)) {
          pushToken({ kind: "this" });
        } else {
          emit(remap(ins));
          const hasC = constOf.has(ins.binding);
          pushToken(
            hasC ? cloneConstToken(constOf.get(ins.binding)!) : valueToken(),
          );
        }
        break;
      }
      case "load-local2": {
        const a = aliasState.has(ins.first);
        const b = aliasState.has(ins.second);
        if (!a && !b) {
          emit(remap(ins));
          const ca = constOf.has(ins.first);
          pushToken(
            ca ? cloneConstToken(constOf.get(ins.first)!) : valueToken(),
          );
          const cb = constOf.has(ins.second);
          pushToken(
            cb ? cloneConstToken(constOf.get(ins.second)!) : valueToken(),
          );
        } else if (a && !b) {
          emit({ op: "load-local", binding: mapBinding(ins.second) });
          pushToken({ kind: "this" });
          pushToken(valueToken());
        } else if (!a && b) {
          emit({ op: "load-local", binding: mapBinding(ins.first) });
          pushToken(valueToken());
          pushToken({ kind: "this" });
        } else {
          pushToken({ kind: "this" });
          pushToken({ kind: "this" });
        }
        break;
      }
      case "load-up": {
        const resolved = io.resolveUp(ins.binding, ins.depth);
        if (resolved === undefined) return undefined;
        emit({ op: "load-local", binding: resolved });
        pushToken(valueToken());
        break;
      }
      case "push-const":
        emit(remap(ins));
        pushToken(cloneConstToken(ins.value));
        break;
      case "push-undefined":
        emit(remap(ins));
        pushToken(cloneConstToken(undefined));
        break;
      case "store-const-local":
        if (aliasState.has(ins.binding)) return undefined;
        emit(remap(ins));
        constOf.set(ins.binding, ins.value);
        break;
      case "store-local": {
        const t = popToken();
        if (!t || (t.kind !== "this" && t.kind !== "value")) return undefined;
        if (t.kind === "this") {
          aliasState.add(ins.binding);
          constOf.delete(ins.binding);
        } else {
          if (aliasState.has(ins.binding)) return undefined;
          constOf.delete(ins.binding);
          emit(remap(ins));
        }
        break;
      }
      case "init-binding": {
        const t = popToken();
        if (!t || (t.kind !== "this" && t.kind !== "value")) return undefined;
        if (t.kind === "this") {
          aliasState.add(ins.binding);
          constOf.delete(ins.binding);
        } else {
          if (aliasState.has(ins.binding)) return undefined;
          constOf.delete(ins.binding);
          emit(remap(ins));
        }
        break;
      }
      case "init-const-binding":
        if (aliasState.has(ins.binding)) return undefined;
        emit(remap(ins));
        constOf.set(ins.binding, ins.value);
        break;
      case "init-undefined-binding":
        if (aliasState.has(ins.binding)) return undefined;
        emit(remap(ins));
        constOf.set(ins.binding, undefined);
        break;
      case "init-local-binding": {
        if (aliasState.has(ins.source)) {
          if (!aliasState.has(ins.target)) aliasState.add(ins.target);
          constOf.delete(ins.target);
        } else {
          if (aliasState.has(ins.target)) return undefined;
          emit(remap(ins));
          if (constOf.has(ins.source)) {
            constOf.set(ins.target, constOf.get(ins.source)!);
          } else {
            constOf.delete(ins.target);
          }
        }
        break;
      }
      case "copy-local": {
        if (aliasState.has(ins.source)) {
          if (!aliasState.has(ins.target)) aliasState.add(ins.target);
          constOf.delete(ins.target);
        } else {
          if (aliasState.has(ins.target)) return undefined;
          emit(remap(ins));
          if (constOf.has(ins.source)) {
            constOf.set(ins.target, constOf.get(ins.source)!);
          } else {
            constOf.delete(ins.target);
          }
        }
        break;
      }
      case "mark-tdz":
      case "mark-const":
      case "refresh-binding":
      case "prologue-end":
        if (!("binding" in ins) || !aliasState.has(ins.binding)) {
          emit(remap(ins));
        }
        break;
      case "get-property-local-const": {
        if (aliasState.has(ins.binding)) {
          const key = canonicalFieldKey(ins.key);
          const valid = requireFieldKey(key);
          if (valid === undefined) return undefined;
          const ft = io.getFieldTemp(valid);
          emit({ op: "load-local", binding: ft });
          pushToken(valueToken());
        } else {
          emit(remap(ins));
          pushToken(valueToken());
        }
        break;
      }
      case "get-property-local-const-store": {
        if (aliasState.has(ins.source)) {
          if (aliasState.has(ins.target)) return undefined;
          const key = canonicalFieldKey(ins.key);
          const valid = requireFieldKey(key);
          if (valid === undefined) return undefined;
          const ft = io.getFieldTemp(valid);
          emit({ op: "load-local", binding: ft });
          emit({ op: "store-local", binding: mapBinding(ins.target) });
          constOf.delete(ins.target);
        } else {
          if (aliasState.has(ins.target)) return undefined;
          emit(remap(ins));
          constOf.delete(ins.target);
        }
        break;
      }
      case "get-property-const": {
        const obj = popToken();
        if (!obj) return undefined;
        if (obj.kind === "this") {
          const key = canonicalFieldKey(ins.key);
          const valid = requireFieldKey(key);
          if (valid === undefined) return undefined;
          const ft = io.getFieldTemp(valid);
          emit({ op: "load-local", binding: ft });
          pushToken(valueToken());
        } else if (obj.kind === "home") {
          if (ins.key !== "constructor") return undefined;
          pushToken({ kind: "super-callee" });
        } else if (obj.kind === "value") {
          emit(remap(ins));
          pushToken(valueToken());
        } else {
          return undefined;
        }
        break;
      }
      case "get-property": {
        const keyTok = popToken();
        const obj = popToken();
        if (!keyTok || !obj) return undefined;
        if (obj.kind === "this") {
          if (!keyTok.hasConst) return undefined;
          const key = canonicalFieldKey(keyTok.constValue);
          const valid = requireFieldKey(key);
          if (valid === undefined) return undefined;
          const ft = io.getFieldTemp(valid);
          // obj 未落到运行时栈，key 已压栈：先弹掉 key，再压入字段槽值。
          emit({ op: "pop" });
          emit({ op: "load-local", binding: ft });
          pushToken(valueToken());
        } else if (obj.kind === "value" && keyTok.kind === "value") {
          emit(remap(ins));
          pushToken(valueToken());
        } else {
          return undefined;
        }
        break;
      }
      case "get-property-local-dynamic":
        if (aliasState.has(ins.target) || aliasState.has(ins.key))
          return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      case "set-property-local": {
        if (aliasState.has(ins.obj)) {
          if (aliasState.has(ins.key) || aliasState.has(ins.value))
            return undefined;
          const key = keyFromBinding(ins.key);
          if (key === undefined) return undefined;
          const value = resolveBindingValue(ins.value);
          if (!value) return undefined;
          emitFieldWrite(key, value, io.getFieldTemp(key));
        } else {
          if (aliasState.has(ins.key) || aliasState.has(ins.value))
            return undefined;
          emit(remap(ins));
        }
        break;
      }
      case "set-property-local-const": {
        if (aliasState.has(ins.obj)) {
          if (aliasState.has(ins.value)) return undefined;
          const key = canonicalFieldKey(ins.key);
          if (key === undefined) return undefined;
          const value = resolveBindingValue(ins.value);
          if (!value) return undefined;
          emitFieldWrite(key, value, io.getFieldTemp(key));
        } else {
          if (aliasState.has(ins.value)) return undefined;
          emit(remap(ins));
        }
        break;
      }
      case "set-property-const-local": {
        if (aliasState.has(ins.obj)) {
          const key = canonicalFieldKey(ins.key);
          if (key === undefined) return undefined;
          emitFieldWrite(
            key,
            { kind: "const", value: ins.value },
            io.getFieldTemp(key),
          );
        } else {
          emit(remap(ins));
        }
        break;
      }
      case "set-property": {
        const valueTok = popToken();
        const keyTok = popToken();
        const objTok = popToken();
        if (!valueTok || !keyTok || !objTok) return undefined;
        if (objTok.kind === "this") {
          if (keyTok.kind !== "value" || !keyTok.hasConst) return undefined;
          if (valueTok.kind !== "value") return undefined;
          const key = canonicalFieldKey(keyTok.constValue);
          if (key === undefined) return undefined;
          if (!writtenFields.has(key)) fieldOrder.push(key);
          writtenFields.add(key);
          const ft = io.getFieldTemp(key);
          // obj 未压栈，运行时栈上是 [key, value]：先写 value 再弹 key。
          if (valueTok.hasConst) {
            const value = valueTok.constValue;
            if (value === undefined) {
              emit({ op: "pop" });
              emit({ op: "pop" });
              emit({ op: "push-undefined" });
              emit({ op: "store-local", binding: ft });
            } else {
              emit({ op: "pop" });
              emit({ op: "pop" });
              emit({ op: "store-const-local", binding: ft, value });
            }
          } else {
            emit({ op: "store-local", binding: ft });
            emit({ op: "pop" });
          }
        } else if (
          objTok.kind === "value" &&
          keyTok.kind === "value" &&
          valueTok.kind === "value"
        ) {
          emit(remap(ins));
        } else {
          return undefined;
        }
        break;
      }
      case "binary": {
        const b = popToken();
        const a = popToken();
        if (!a || !b || a.kind !== "value" || b.kind !== "value")
          return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      }
      case "binary-const": {
        const a = popToken();
        if (!a || a.kind !== "value") return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      }
      case "unary": {
        const a = popToken();
        if (!a || a.kind !== "value") return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      }
      case "load-global":
        emit(remap(ins));
        pushToken(valueToken());
        break;
      case "init-brand":
        // 非逃逸实例的品牌只服务于私有键 / 动态键运行时校验；翻译器已拒绝
        // 私有成员与动态字段访问，展开后可安全忽略。
        break;
      case "dup": {
        const top = peekToken();
        if (!top) return undefined;
        if (top.kind === "this") pushToken({ kind: "this" });
        else if (top.kind === "value") {
          emit({ op: "dup" });
          pushToken(
            top.hasConst ? cloneConstToken(top.constValue!) : valueToken(),
          );
        } else {
          return undefined;
        }
        break;
      }
      case "pop": {
        const t = popToken();
        if (!t) return undefined;
        if (t.kind === "this") {
          // 未落栈的 this 直接丢弃。
        } else if (t.kind === "value") {
          emit({ op: "pop" });
        } else {
          return undefined;
        }
        break;
      }
      case "call": {
        const flow = stackPopsPushes(ins);
        const popped: TranslateStackToken[] = [];
        for (let j = 0; j < flow.pops; j++) {
          const t = popToken();
          if (!t) return undefined;
          popped.push(t);
        }
        if (popped.some((t) => t.kind !== "value")) return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      }
      case "construct": {
        const flow = stackPopsPushes(ins);
        const popped: TranslateStackToken[] = [];
        for (let j = 0; j < flow.pops; j++) {
          const t = popToken();
          if (!t) return undefined;
          popped.push(t);
        }
        if (popped.some((t) => t.kind !== "value")) return undefined;
        emit(remap(ins));
        pushToken(valueToken());
        break;
      }
      case "super-call": {
        if (!derived || !superIr) return undefined;
        if (sawSuperCall) return undefined;
        if (ins.argc !== superIr.params.length) return undefined;
        const args: TranslateStackToken[] = [];
        for (let j = 0; j < ins.argc; j++) {
          const t = popToken();
          if (!t) return undefined;
          args.push(t);
        }
        const callee = popToken();
        const thisTok = popToken();
        if (!callee || !thisTok) return undefined;
        if (thisTok.kind !== "this") return undefined;
        if (callee.kind !== "super-callee") return undefined;
        if (args.some((t) => t.kind !== "value")) return undefined;
        sawSuperCall = true;
        const temps = ensureSuperParamTemps();
        for (let k = ins.argc - 1; k >= 0; k--) {
          emit({ op: "store-local", binding: temps[k]! });
        }
        const superIo: TranslateIo = {
          getFieldTemp: (key) => io.getFieldTemp(key),
          paramTemps: temps,
          allocateTemp: () => io.allocateTemp(),
          resolveUp: (binding, d) => io.resolveUp(binding, d),
        };
        const lowered = translateConstructor(
          superIr,
          undefined,
          ctx,
          caller,
          superIo,
          depth + 1,
        );
        if (!lowered) return undefined;
        for (const superIns of lowered.instructions) emit(superIns);
        for (const f of lowered.fields) {
          if (!writtenFields.has(f)) fieldOrder.push(f);
          writtenFields.add(f);
        }
        pushToken({ kind: "this" });
        break;
      }
      case "set-construct-result": {
        if (!derived) return undefined;
        const t = popToken();
        if (!t) return undefined;
        if (t.kind !== "this") return undefined;
        break;
      }
      default:
        return undefined;
    }
  }

  if (tokens.some((t) => t.kind === "home" || t.kind === "super-callee"))
    return undefined;
  if (derived && homeCount > 1) return undefined;
  if (tokens.length > 0) {
    // 只允许显式 `return this` 留下的单个 this 令牌。
    if (!(tokens.length === 1 && tokens[0]!.kind === "this")) return undefined;
  }
  if (derived && !sawSuperCall) return undefined;
  if (!derived && homeCount > 0) return undefined;

  return { instructions: out, fields: fieldOrder };
}

// ── 构造点扫描 ────────────────────────────────────────────────────────────

interface ConstructSite {
  readonly blockIndex: number;
  readonly index: number;
  readonly argc: number;
  readonly calleeIndex: number;
  readonly calleeBinding: BindingId;
  readonly calleeKind: "load-local" | "load-local2";
  readonly calleeOther?: BindingId;
  readonly storeIndex: number;
  readonly targetBinding: BindingId;
}

function collectConstructSites(
  ir: FunctionIR,
  ctx: ScalarizeContext,
): ConstructSite[] {
  const sites: ConstructSite[] = [];
  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;
    const list = block.instructions;
    const entries: { index: number; binding?: BindingId }[] = [];
    let reliable = true;
    for (let i = 0; i < list.length; i++) {
      const ins = list[i]!;
      if (ins.op === "load-local") {
        entries.push({ index: i, binding: ins.binding });
        continue;
      }
      if (ins.op === "load-local2") {
        entries.push({ index: i, binding: ins.first });
        entries.push({ index: i, binding: ins.second });
        continue;
      }
      if (ins.op === "load-up") {
        entries.push({ index: i, binding: ins.binding });
        continue;
      }
      if (ins.op === "push-const" || ins.op === "push-undefined") {
        entries.push({ index: i });
        continue;
      }
      if (ins.op === "dup") {
        const top = entries[entries.length - 1];
        entries.push(top ? { ...top } : { index: i });
        continue;
      }
      if (ins.op === "construct") {
        const argc = ins.argc;
        if (entries.length >= argc + 1) {
          const callee = entries[entries.length - 1 - argc]!;
          const calleeIns = list[callee.index];
          const next = list[i + 1];
          if (
            calleeIns &&
            (calleeIns.op === "load-local" || calleeIns.op === "load-local2") &&
            callee.binding !== undefined &&
            ctx.bindingToEntry.has(callee.binding) &&
            !ctx.ambiguousBindings.has(callee.binding) &&
            next &&
            (next.op === "store-local" || next.op === "init-binding")
          ) {
            if (calleeIns.op === "load-local") {
              if (calleeIns.binding === callee.binding) {
                sites.push({
                  blockIndex: bi,
                  index: i,
                  argc,
                  calleeIndex: callee.index,
                  calleeBinding: callee.binding,
                  calleeKind: "load-local",
                  storeIndex: i + 1,
                  targetBinding: next.binding,
                });
              }
            } else {
              const isFirst = calleeIns.first === callee.binding;
              const isSecond = calleeIns.second === callee.binding;
              if (isFirst !== isSecond) {
                const other = isFirst ? calleeIns.second : calleeIns.first;
                sites.push({
                  blockIndex: bi,
                  index: i,
                  argc,
                  calleeIndex: callee.index,
                  calleeBinding: callee.binding,
                  calleeKind: "load-local2",
                  calleeOther: other,
                  storeIndex: i + 1,
                  targetBinding: next.binding,
                });
              }
            }
          }
        }
        if (entries.length >= argc + 1) entries.length -= argc + 1;
        else {
          entries.length = 0;
          reliable = false;
        }
        entries.push({ index: i });
        continue;
      }
      const flow = stackPopsPushes(ins);
      if (flow.pops > entries.length) {
        reliable = false;
        entries.length = 0;
      } else if (flow.pops > 0) {
        entries.length -= flow.pops;
      }
      for (let j = 0; j < flow.pushes; j++) entries.push({ index: i });
    }
    if (!reliable) {
      // 栈深度跨块或含不可靠形态时，移除该块里识别出的构造点。
      for (let k = sites.length - 1; k >= 0; k--) {
        if (sites[k]!.blockIndex === bi) sites.splice(k, 1);
      }
    }
  }
  return sites;
}

// ── 对象绑定分析与重写 ────────────────────────────────────────────────────

interface ScalarizeRuntime {
  readonly addedLocals: BindingId[];
  allocateTemp(): BindingId;
}

function createRuntime(ir: FunctionIR): ScalarizeRuntime {
  const prefix = TEMP_BINDING_BASE + ir.id * 0x10000;
  let next = 0;
  for (const id of ir.locals) {
    if (id >= prefix && id < prefix + 0x10000) {
      next = Math.max(next, id - prefix + 1);
    }
  }
  const added: BindingId[] = [];
  return {
    addedLocals: added,
    allocateTemp: () => {
      const id = prefix + next++;
      added.push(id);
      return id;
    },
  };
}

interface RewriteBlockToken {
  readonly kind: "object" | "value";
  readonly constValue?: Constant;
  readonly hasConst?: boolean;
}

function hasConstructInstruction(ir: FunctionIR): boolean {
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (ins.op === "construct") return true;
    }
  }
  return false;
}

export function scalarizeNewInstances(
  ir: FunctionIR,
  allIrs: readonly FunctionIR[],
  captured: ReadonlySet<BindingId>,
): FunctionIR {
  if (!hasConstructInstruction(ir)) return ir;
  const ctx = getContext(allIrs, captured);
  let current = ir;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const next = tryScalarizeOne(current, ctx);
    if (next === current) break;
    current = next;
  }
  return current;
}

function tryScalarizeOne(ir: FunctionIR, ctx: ScalarizeContext): FunctionIR {
  const sites = collectConstructSites(ir, ctx);
  if (sites.length === 0) return ir;

  const sitesByTarget = new Map<BindingId, ConstructSite[]>();
  for (const site of sites) {
    let list = sitesByTarget.get(site.targetBinding);
    if (!list) sitesByTarget.set(site.targetBinding, (list = []));
    list.push(site);
  }

  for (const [target, targetSites] of sitesByTarget) {
    if (ctx.captured.has(target)) continue;
    if (ir.params.includes(target)) continue;
    if (!ir.locals.includes(target)) continue;

    // 该绑定必须是局部临时 / 用户局部：参数除外；并且所有写入都必须正是这些
    // 构造点的结果写入。
    const storeSiteKeys = new Set<string>();
    for (const site of targetSites) {
      storeSiteKeys.add(`${site.blockIndex}:${site.storeIndex}`);
    }
    let badDef = false;
    let defCount = 0;
    for (let bi = 0; bi < ir.blocks.length; bi++) {
      const block = ir.blocks[bi]!;
      for (let i = 0; i < block.instructions.length; i++) {
        const access = slotAccess(block.instructions[i]!);
        if (!access || !access.defs.includes(target)) continue;
        defCount++;
        if (!storeSiteKeys.has(`${bi}:${i}`)) {
          badDef = true;
          break;
        }
      }
      if (badDef) break;
    }
    if (badDef || defCount === 0 || defCount !== targetSites.length) continue;

    let entry: ClassEntry | undefined;
    let sameClass = true;
    for (const site of targetSites) {
      const e = ctx.bindingToEntry.get(site.calleeBinding);
      if (!e) {
        sameClass = false;
        break;
      }
      if (entry === undefined) entry = e;
      else if (entry.ctorId !== e.ctorId) {
        sameClass = false;
        break;
      }
    }
    if (!sameClass || !entry) continue;
    if (!validateClassEntry(ctx, entry)) continue;

    const ctorIr = ctx.byId.get(entry.ctorId);
    if (!ctorIr) continue;
    const superIr =
      entry.derived && entry.superCtorId !== undefined
        ? ctx.byId.get(entry.superCtorId)
        : undefined;
    if (entry.derived && !superIr) continue;

    // 先做一次无副作用的构造器翻译，拿到字段集合与合法性。
    const analysisFields: string[] = [];
    const analysisFieldMap = new Map<string, BindingId>();
    const analysisIo: TranslateIo = {
      getFieldTemp: (key) => {
        let id = analysisFieldMap.get(key);
        if (id === undefined) {
          id = 1;
          analysisFieldMap.set(key, id);
          analysisFields.push(key);
        }
        return id;
      },
      paramTemps: ctorIr.params.map(() => 1),
      allocateTemp: () => 1,
      resolveUp: (b, d) => resolveLoadUpBinding(ir, b, d),
    };
    const analysis = translateConstructor(
      ctorIr,
      superIr,
      ctx,
      ir,
      analysisIo,
      0,
    );
    if (!analysis) continue;
    const fieldKeys = analysis.fields;

    // 初始化支配检查（所有对目标绑定的读取都必须先经过某个构造写入）。
    if (!validateInitialization(ir, target, targetSites)) continue;

    // 真正重写所有块；任何失败都不改动 IR。
    const rewritten = rewriteWithObjectBinding(
      ir,
      ctx,
      entry,
      ctorIr,
      superIr,
      fieldKeys,
      target,
      targetSites,
    );
    if (rewritten) return rewritten;
  }
  return ir;
}

function resolveLoadUpBinding(
  caller: FunctionIR,
  binding: BindingId,
  depth: number,
): BindingId | undefined {
  if (depth !== 1) return undefined;
  if (caller.locals.includes(binding) || caller.params.includes(binding)) {
    return binding;
  }
  return undefined;
}

function validateInitialization(
  ir: FunctionIR,
  target: BindingId,
  sites: readonly ConstructSite[],
): boolean {
  const defPositions = new Map<BlockId, Set<number>>();
  for (const site of sites) {
    const block = ir.blocks[site.blockIndex]!;
    let set = defPositions.get(block.id);
    if (!set) defPositions.set(block.id, (set = new Set()));
    set.add(site.storeIndex);
  }
  const readPositions = new Map<BlockId, number[]>();
  for (const block of ir.blocks) {
    const reads: number[] = [];
    for (let i = 0; i < block.instructions.length; i++) {
      const ins = block.instructions[i]!;
      if (
        ins.op === "mark-tdz" ||
        ins.op === "mark-const" ||
        ins.op === "refresh-binding"
      ) {
        continue;
      }
      if (defPositions.get(block.id)?.has(i)) continue;
      const binds = instructionBindings(ins);
      if (binds.includes(target)) reads.push(i);
    }
    if (reads.length > 0) readPositions.set(block.id, reads);
  }

  const reachable = new Set<BlockId>();
  const queue: BlockId[] = [ir.entry];
  const blockById = new Map<BlockId, BasicBlock>();
  for (const b of ir.blocks) blockById.set(b.id, b);
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const block = blockById.get(id);
    if (!block) continue;
    for (const next of blockSuccessors(block)) queue.push(next);
  }
  const normalPreds = new Map<BlockId, BlockId[]>();
  const handlerPreds = new Map<BlockId, BlockId[]>();
  for (const block of ir.blocks) {
    if (!reachable.has(block.id)) continue;
    normalPreds.set(block.id, []);
    handlerPreds.set(block.id, []);
  }
  for (const block of ir.blocks) {
    if (!reachable.has(block.id)) continue;
    for (const next of blockSuccessors(block)) {
      if (!reachable.has(next)) continue;
      normalPreds.get(next)?.push(block.id);
    }
    // 异常 / finally 边可能在块内任意指令抛出时进入，按块入口状态保守计算
    // （可能尚未执行块内的构造写入）。
    const handlerTargets = new Set<BlockId>();
    if (block.handler !== undefined) handlerTargets.add(block.handler);
    if (block.finallyHandler !== undefined)
      handlerTargets.add(block.finallyHandler);
    for (const target of handlerTargets) {
      if (!reachable.has(target)) continue;
      const normals = normalPreds.get(target);
      if (normals) {
        const idx = normals.indexOf(block.id);
        if (idx >= 0) normals.splice(idx, 1);
      }
      handlerPreds.get(target)?.push(block.id);
    }
  }

  const inState = new Map<BlockId, boolean>();
  const outState = new Map<BlockId, boolean>();
  for (const id of reachable) {
    inState.set(id, id === ir.entry ? false : true);
    outState.set(id, id === ir.entry ? false : true);
  }

  const simulate = (
    block: BasicBlock,
    initial: boolean,
  ): { out: boolean; failed: boolean } => {
    let state = initial;
    const reads = readPositions.get(block.id);
    const defs = defPositions.get(block.id);
    for (let i = 0; i < block.instructions.length; i++) {
      if (defs?.has(i)) {
        state = true;
        continue;
      }
      if (reads?.includes(i) && !state) return { out: state, failed: true };
    }
    return { out: state, failed: false };
  };

  let changed = true;
  let guard = 0;
  while (changed && guard < 64) {
    guard++;
    changed = false;
    for (const block of ir.blocks) {
      if (!reachable.has(block.id)) continue;
      if (block.id === ir.entry) {
        inState.set(block.id, false);
      } else {
        const normals = normalPreds.get(block.id) ?? [];
        const handlers = handlerPreds.get(block.id) ?? [];
        let value = normals.length + handlers.length > 0;
        for (const p of normals) {
          if (!outState.get(p)) {
            value = false;
            break;
          }
        }
        if (value) {
          for (const p of handlers) {
            if (!inState.get(p)) {
              value = false;
              break;
            }
          }
        }
        inState.set(block.id, value);
      }
      const sim = simulate(block, inState.get(block.id)!);
      if (sim.failed) return false;
      if (outState.get(block.id) !== sim.out) {
        outState.set(block.id, sim.out);
        changed = true;
      }
    }
  }
  // 最终状态再检查一次读取。
  for (const block of ir.blocks) {
    if (!reachable.has(block.id)) continue;
    if (simulate(block, inState.get(block.id)!).failed) return false;
  }
  return true;
}

function rewriteWithObjectBinding(
  ir: FunctionIR,
  ctx: ScalarizeContext,
  entry: ClassEntry,
  ctorIr: FunctionIR,
  superIr: FunctionIR | undefined,
  fieldKeys: readonly string[],
  target: BindingId,
  sites: readonly ConstructSite[],
): FunctionIR | undefined {
  const runtime = createRuntime(ir);
  const fieldTempMap = new Map<string, BindingId>();
  const getFieldTemp = (key: string): BindingId => {
    let t = fieldTempMap.get(key);
    if (t === undefined) {
      t = runtime.allocateTemp();
      fieldTempMap.set(key, t);
    }
    return t;
  };
  const fieldKeySet = new Set(fieldKeys);
  void ctx;

  const siteByConstructKey = new Map<string, ConstructSite>();
  const siteByStoreKey = new Map<string, ConstructSite>();
  for (const site of sites) {
    siteByConstructKey.set(`${site.blockIndex}:${site.index}`, site);
    siteByStoreKey.set(`${site.blockIndex}:${site.storeIndex}`, site);
  }

  const newBlocks: BasicBlock[] = [];

  for (let bi = 0; bi < ir.blocks.length; bi++) {
    const block = ir.blocks[bi]!;
    const list = block.instructions;
    const out: IRInstruction[] = [];
    const stack: RewriteBlockToken[] = [];
    const aliasState = new Set<BindingId>();
    let failed = false;

    const isObjectBinding = (b: BindingId): boolean =>
      b === target || aliasState.has(b);

    const popTok = (): RewriteBlockToken => {
      if (stack.length === 0) return { kind: "value" };
      return stack.pop()!;
    };
    const pushTok = (t: RewriteBlockToken): void => {
      stack.push(t);
    };
    const fail = (): void => {
      failed = true;
    };

    // 该块内的构造点与 callee 载入点（按指令下标索引）。
    const constructAt = new Map<number, ConstructSite>();
    const calleeAt = new Map<number, ConstructSite>();
    for (const site of sites) {
      if (site.blockIndex !== bi) continue;
      constructAt.set(site.index, site);
      if (!calleeAt.has(site.calleeIndex)) calleeAt.set(site.calleeIndex, site);
    }

    for (let i = 0; i < list.length; i++) {
      if (failed) break;
      const ins = list[i]!;
      const storeSite = siteByStoreKey.get(`${bi}:${i}`);
      if (storeSite) continue;
      const constructSite = constructAt.get(i);

      // 构造点：先把参数弹进参数临时槽，再展开构造器字段写入。
      if (constructSite) {
        if (stack.length < constructSite.argc) {
          fail();
          break;
        }
        const argTokens: RewriteBlockToken[] = [];
        for (let k = 0; k < constructSite.argc; k++) {
          argTokens.push(popTok());
        }
        if (argTokens.some((t) => t.kind !== "value")) {
          fail();
          break;
        }
        if (constructSite.argc !== ctorIr.params.length) {
          fail();
          break;
        }
        const paramTemps: BindingId[] = [];
        for (let k = 0; k < constructSite.argc; k++) {
          paramTemps.push(runtime.allocateTemp());
        }
        for (let k = constructSite.argc - 1; k >= 0; k--) {
          out.push({ op: "store-local", binding: paramTemps[k]! });
        }
        const io: TranslateIo = {
          getFieldTemp,
          paramTemps,
          allocateTemp: () => runtime.allocateTemp(),
          resolveUp: (b, d) => resolveLoadUpBinding(ir, b, d),
        };
        const lowered = translateConstructor(ctorIr, superIr, ctx, ir, io, 0);
        if (!lowered) {
          fail();
          break;
        }
        for (const ins2 of lowered.instructions) out.push(ins2);
        continue;
      }

      // 构造点对应的 callee 载入指令：抑制或替换为只载入另一个操作数。
      const calleeSite = calleeAt.get(i);
      if (calleeSite) {
        if (calleeSite.calleeKind === "load-local") {
          // 该 load-local 只用于压入 callee，直接删掉。
        } else if (calleeSite.calleeOther !== undefined) {
          const other = calleeSite.calleeOther;
          if (isObjectBinding(other)) {
            pushTok({ kind: "object" });
          } else {
            out.push({ op: "load-local", binding: other });
            pushTok({ kind: "value" });
          }
        } else {
          fail();
        }
        if (failed) break;
        continue;
      }

      const binds = instructionBindings(ins);
      const touchesObject = binds.some((b) => isObjectBinding(b));

      switch (ins.op) {
        case "load-local": {
          if (isObjectBinding(ins.binding)) {
            pushTok({ kind: "object" });
          } else {
            out.push(ins);
            pushTok({ kind: "value" });
          }
          break;
        }
        case "load-local2": {
          const aObj = isObjectBinding(ins.first);
          const bObj = isObjectBinding(ins.second);
          if (!aObj && !bObj) {
            out.push(ins);
            pushTok({ kind: "value" });
            pushTok({ kind: "value" });
          } else if (aObj && !bObj) {
            out.push({ op: "load-local", binding: ins.second });
            pushTok({ kind: "object" });
            pushTok({ kind: "value" });
          } else if (!aObj && bObj) {
            out.push({ op: "load-local", binding: ins.first });
            pushTok({ kind: "value" });
            pushTok({ kind: "object" });
          } else {
            fail();
          }
          break;
        }
        case "push-const": {
          out.push(ins);
          pushTok({
            kind: "value",
            constValue: ins.value,
            hasConst: true,
          });
          break;
        }
        case "push-undefined": {
          out.push(ins);
          pushTok({ kind: "value", constValue: undefined, hasConst: true });
          break;
        }
        case "dup": {
          const top = stack.length > 0 ? stack[stack.length - 1]! : undefined;
          if (top?.kind === "object") {
            pushTok({ kind: "object" });
          } else if (top?.kind === "value") {
            out.push({ op: "dup" });
            pushTok(
              top.hasConst
                ? {
                    kind: "value",
                    constValue: top.constValue,
                    hasConst: true,
                  }
                : { kind: "value" },
            );
          } else {
            // 块入口带进来的未知值：按值处理。
            out.push({ op: "dup" });
            pushTok({ kind: "value" });
          }
          break;
        }
        case "pop": {
          if (stack.length > 0) {
            const t = popTok();
            if (t.kind === "value") out.push({ op: "pop" });
          } else {
            out.push({ op: "pop" });
          }
          break;
        }
        case "store-local":
        case "init-binding": {
          const t = popTok();
          if (t.kind === "object") {
            if (ins.binding === target) {
              fail();
              break;
            }
            if (
              ins.binding < TEMP_BINDING_BASE ||
              (ctx.defCounts.get(ins.binding) ?? 0) !== 1 ||
              ctx.refBlocks.get(ins.binding)?.size !== 1 ||
              !ctx.refBlocks.get(ins.binding)?.has(`${ir.id}:${block.id}`)
            ) {
              fail();
              break;
            }
            aliasState.add(ins.binding);
            // 不再生成运行时的 store。
          } else {
            if (ins.binding === target || aliasState.has(ins.binding)) {
              fail();
              break;
            }
            out.push(ins);
          }
          break;
        }
        case "copy-local":
        case "init-local-binding": {
          const srcObj = isObjectBinding(ins.source);
          if (srcObj) {
            if (ins.target === target) {
              fail();
              break;
            }
            if (
              ins.target < TEMP_BINDING_BASE ||
              (ctx.defCounts.get(ins.target) ?? 0) !== 1 ||
              ctx.refBlocks.get(ins.target)?.size !== 1 ||
              !ctx.refBlocks.get(ins.target)?.has(`${ir.id}:${block.id}`)
            ) {
              fail();
              break;
            }
            aliasState.add(ins.target);
            // 对象值不落运行时栈 / 槽：只记录别名关系，不生成复制指令。
            break;
          }
          if (isObjectBinding(ins.target)) {
            fail();
            break;
          }
          out.push(ins);
          break;
        }
        case "store-const-local":
        case "init-const-binding":
        case "init-undefined-binding": {
          if (isObjectBinding(ins.binding)) {
            fail();
            break;
          }
          out.push(ins);
          break;
        }
        case "mark-tdz":
        case "mark-const":
        case "refresh-binding":
        case "prologue-end":
          out.push(ins);
          break;
        case "get-property-local-const": {
          if (isObjectBinding(ins.binding)) {
            const key = canonicalFieldKey(ins.key);
            if (key === undefined || !fieldKeySet.has(key)) {
              fail();
              break;
            }
            out.push({ op: "load-local", binding: getFieldTemp(key) });
            pushTok({ kind: "value" });
          } else {
            out.push(ins);
            pushTok({ kind: "value" });
          }
          break;
        }
        case "get-property-local-const-store": {
          if (touchesObject) {
            if (isObjectBinding(ins.target) || !isObjectBinding(ins.source)) {
              fail();
              break;
            }
            const key = canonicalFieldKey(ins.key);
            if (key === undefined || !fieldKeySet.has(key)) {
              fail();
              break;
            }
            out.push({ op: "load-local", binding: getFieldTemp(key) });
            out.push({ op: "store-local", binding: ins.target });
          } else {
            out.push(ins);
          }
          break;
        }
        case "get-property-const": {
          const obj = popTok();
          if (obj.kind === "object") {
            const key = canonicalFieldKey(ins.key);
            if (key === undefined || !fieldKeySet.has(key)) {
              fail();
              break;
            }
            out.push({ op: "load-local", binding: getFieldTemp(key) });
            pushTok({ kind: "value" });
          } else {
            out.push(ins);
            pushTok({ kind: "value" });
          }
          break;
        }
        case "get-property": {
          const keyTok = popTok();
          const obj = popTok();
          if (obj.kind === "object") {
            if (!keyTok.hasConst) {
              fail();
              break;
            }
            const key = canonicalFieldKey(keyTok.constValue);
            if (key === undefined || !fieldKeySet.has(key)) {
              fail();
              break;
            }
            out.push({ op: "pop" });
            out.push({ op: "load-local", binding: getFieldTemp(key) });
            pushTok({ kind: "value" });
          } else {
            if (keyTok.kind === "object") {
              fail();
              break;
            }
            out.push(ins);
            pushTok({ kind: "value" });
          }
          break;
        }
        case "get-property-local-dynamic":
          if (touchesObject) {
            fail();
            break;
          }
          out.push(ins);
          pushTok({ kind: "value" });
          break;
        case "optional-get-property-const":
        case "nullish-select-local":
          if (touchesObject) {
            fail();
            break;
          }
          out.push(ins);
          break;
        case "set-property-local":
        case "set-property-local-const":
        case "set-property-const-local":
        case "prop-accum-local":
        case "prop-accum-const-local":
          if (touchesObject) {
            fail();
            break;
          }
          out.push(ins);
          break;
        case "set-property": {
          const valueTok = popTok();
          const keyTok = popTok();
          const objTok = popTok();
          if (
            objTok.kind === "object" ||
            keyTok.kind === "object" ||
            valueTok.kind === "object"
          ) {
            fail();
            break;
          }
          out.push(ins);
          break;
        }
        case "binary": {
          const b = popTok();
          const a = popTok();
          if (a.kind === "object" || b.kind === "object") {
            fail();
            break;
          }
          out.push(ins);
          pushTok({ kind: "value" });
          break;
        }
        case "binary-const":
        case "unary": {
          const a = popTok();
          if (a.kind === "object") {
            fail();
            break;
          }
          out.push(ins);
          pushTok({ kind: "value" });
          break;
        }
        case "call":
        case "super-call": {
          const flow = stackPopsPushes(ins);
          const popped: RewriteBlockToken[] = [];
          for (let k = 0; k < flow.pops; k++) popped.push(popTok());
          if (popped.some((t) => t.kind === "object")) {
            fail();
            break;
          }
          out.push(ins);
          if (flow.pushes > 0) pushTok({ kind: "value" });
          break;
        }
        case "construct": {
          const flow = stackPopsPushes(ins);
          const popped: RewriteBlockToken[] = [];
          for (let k = 0; k < flow.pops; k++) popped.push(popTok());
          if (popped.some((t) => t.kind === "object")) {
            fail();
            break;
          }
          out.push(ins);
          pushTok({ kind: "value" });
          break;
        }
        default: {
          if (touchesObject) {
            fail();
            break;
          }
          const flow = stackPopsPushes(ins);
          const popped: RewriteBlockToken[] = [];
          for (let k = 0; k < flow.pops; k++) popped.push(popTok());
          if (popped.some((t) => t.kind === "object")) {
            fail();
            break;
          }
          out.push(ins);
          for (let k = 0; k < flow.pushes; k++) pushTok({ kind: "value" });
          break;
        }
      }
    }

    if (failed) return undefined;
    if (stack.some((t) => t.kind === "object")) return undefined;
    newBlocks.push({ ...block, instructions: out });
  }

  return {
    ...ir,
    locals:
      runtime.addedLocals.length > 0
        ? [...ir.locals, ...runtime.addedLocals]
        : ir.locals,
    blocks: newBlocks,
  };
}
