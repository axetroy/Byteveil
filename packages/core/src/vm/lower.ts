/**
 * 栈式 FunctionIR → 寄存器字节码的降级器。
 *
 * 只接受明确受支持的 IR 指令集合；遇到不支持的能力直接抛
 * `RegisterUnsupportedError`，避免悄悄生成语义不一致的代码。
 */

import type { BindingId } from "../analysis/binding.js";
import type {
  BlockId,
  FunctionIR,
  IRInstruction,
  Terminator,
} from "../ir/nodes.js";
import { stackEffect } from "../ir/verifier.js";
import { RegAssembler } from "./assembler.js";
import { BIN_KIND, ROP, type BinKind, type RegOpcode } from "./isa.js";
import type { RegConstant, RegModule } from "./module.js";

export class RegisterUnsupportedError extends Error {
  constructor(
    readonly op: string,
    detail = "",
  ) {
    super(
      `Byteveil VM: unsupported IR op "${op}"${detail ? `: ${detail}` : ""}`,
    );
    this.name = "RegisterUnsupportedError";
  }
}

const BINARY_OPCODE: Partial<Record<string, RegOpcode>> = {
  "+": ROP.ADD,
  "-": ROP.SUB,
  "*": ROP.MUL,
  "/": ROP.DIV,
  "%": ROP.MOD,
  "**": ROP.EXP,
  "&": ROP.BIT_AND,
  "|": ROP.BIT_OR,
  "^": ROP.BIT_XOR,
  "<<": ROP.SHL,
  ">>": ROP.SHR,
  ">>>": ROP.USHR,
  "===": ROP.SEQ,
  "!==": ROP.SNEQ,
  "==": ROP.EQ,
  "!=": ROP.NEQ,
  "<": ROP.LT,
  ">": ROP.GT,
  "<=": ROP.LE,
  ">=": ROP.GE,
  in: ROP.IN,
  instanceof: ROP.INSTANCEOF,
};

const BINARY_KIND: Record<string, BinKind> = {
  "+": BIN_KIND.ADD,
  "-": BIN_KIND.SUB,
  "*": BIN_KIND.MUL,
  "/": BIN_KIND.DIV,
  "%": BIN_KIND.MOD,
  "**": BIN_KIND.EXP,
  "&": BIN_KIND.BIT_AND,
  "|": BIN_KIND.BIT_OR,
  "^": BIN_KIND.BIT_XOR,
  "<<": BIN_KIND.SHL,
  ">>": BIN_KIND.SHR,
  ">>>": BIN_KIND.USHR,
  "===": BIN_KIND.SEQ,
  "!==": BIN_KIND.SNEQ,
  "==": BIN_KIND.EQ,
  "!=": BIN_KIND.NEQ,
  "<": BIN_KIND.LT,
  ">": BIN_KIND.GT,
  "<=": BIN_KIND.LE,
  ">=": BIN_KIND.GE,
  in: BIN_KIND.IN,
  instanceof: BIN_KIND.INSTANCEOF,
};

const UNARY_OPCODE: Partial<Record<string, RegOpcode>> = {
  "-": ROP.NEG,
  "+": ROP.TO_NUMBER,
  "!": ROP.NOT,
  "~": ROP.BIT_NOT,
  typeof: ROP.TYPEOF,
  void: ROP.VOID,
};

const LOCAL_BIN_OP: Record<string, string> = {
  "add-locals": "+",
  "sub-locals": "-",
  "mul-locals": "*",
  "div-locals": "/",
  "mod-locals": "%",
};

/** 属性复合赋值 IR 操作 → 底层二元运算符。 */
const PROP_ACCUM_OPERATOR: Record<string, string> = {
  "accum-prop-const-local": "+",
  "accum-prop-const-local-sub": "-",
  "accum-prop-const-local-mul": "*",
  "accum-prop-const-local-div": "/",
  "accum-prop-const-local-mod": "%",
  "accum-prop-local-local": "+",
  "accum-prop-local-local-sub": "-",
  "accum-prop-local-local-mul": "*",
  "accum-prop-local-local-div": "/",
  "accum-prop-local-local-mod": "%",
};

function binKind(op: string): BinKind {
  const kind = BINARY_KIND[op];
  if (kind === undefined) throw new RegisterUnsupportedError("binary", op);
  return kind;
}

function successorsOf(term: Terminator): BlockId[] {
  switch (term.op) {
    case "jump":
      return [term.target];
    case "branch":
      return [term.then, term.else];
    default:
      return [];
  }
}

function terminatorDelta(term: Terminator): number {
  switch (term.op) {
    case "branch":
    case "return":
    case "throw":
      return -1;
    default:
      return 0;
  }
}

/** 计算每个可达块入口的操作数栈深度；不一致时拒绝降级。 */
function computeEntryDepths(ir: FunctionIR): Map<BlockId, number> {
  const blockById = new Map(ir.blocks.map((b) => [b.id, b]));
  const depths = new Map<BlockId, number>();
  depths.set(ir.entry, 0);
  const worklist: BlockId[] = [ir.entry];
  const propagate = (target: BlockId, depth: number, from: BlockId): void => {
    if (depth < 0)
      throw new RegisterUnsupportedError("stack", `underflow at block ${from}`);
    const existing = depths.get(target);
    if (existing === undefined) {
      depths.set(target, depth);
      worklist.push(target);
    } else if (existing !== depth) {
      throw new RegisterUnsupportedError(
        "stack",
        `inconsistent depth at block ${target} (${existing} vs ${depth})`,
      );
    }
  };
  while (worklist.length > 0) {
    const id = worklist.pop()!;
    const block = blockById.get(id);
    if (!block)
      throw new RegisterUnsupportedError("block", `missing block ${id}`);
    let depth = depths.get(id)!;
    for (const ins of block.instructions) {
      depth += stackEffect(ins);
      if (depth < 0) {
        throw new RegisterUnsupportedError("stack", `underflow in block ${id}`);
      }
      if (
        ins.op === "cmp-branch" ||
        ins.op === "cmp-local-const" ||
        ins.op === "cmp-local-prop-const" ||
        ins.op === "inc-cmp-local" ||
        ins.op === "inc-cmp-local-prop-const"
      ) {
        propagate(ins.target, depth, id);
      }
    }
    // return 允许空栈（自然结束，返回 undefined）。
    const afterTerm =
      block.terminator.op === "return"
        ? Math.max(0, depth - 1)
        : depth + terminatorDelta(block.terminator);
    if (afterTerm < 0) {
      throw new RegisterUnsupportedError(
        "stack",
        `underflow at terminator of block ${id}`,
      );
    }
    for (const target of successorsOf(block.terminator)) {
      propagate(target, afterTerm, id);
    }
    // 异常处理器入口会先清空异常抛出时的临时值，再压入异常对象：
    // 因此处理器块的入口深度固定为 1。
    if (block.handler !== undefined) propagate(block.handler, 1, id);
    if (block.finallyHandler !== undefined) {
      propagate(block.finallyHandler, 1, id);
    }
  }
  return depths;
}

/** 检查块内是否有降级器不支持的指令（先给出明确错误而不是部分生成）。 */
function assertSupported(ir: FunctionIR): void {
  for (const block of ir.blocks) {
    for (const ins of block.instructions) {
      if (!SUPPORTED_IR_OPS.has(ins.op)) {
        throw new RegisterUnsupportedError(ins.op, `block ${block.id}`);
      }
    }
  }
}

const SUPPORTED_IR_OPS: ReadonlySet<string> = new Set([
  "mark-tdz",
  "mark-const",
  "init-binding",
  "push-const",
  "push-undefined",
  "load-local",
  "store-local",
  "store-const-local",
  "copy-local",
  "load-local2",
  "add-locals",
  "sub-locals",
  "mul-locals",
  "div-locals",
  "mod-locals",
  "binary",
  "binary-const",
  "unary",
  "dup",
  "pop",
  "get-property-const",
  "get-property-local-const",
  "get-property-local-const-store",
  "get-property-local-dynamic",
  "get-property",
  "set-property",
  "new-object",
  "make-array",
  "make-object",
  "define-data-property",
  "array-push",
  "load-global",
  "load-this",
  "call",
  "to-numeric",
  "to-property-key",
  "update-numeric",
  "inc-local",
  "accum-local",
  "accum-const-local",
  "cmp-branch",
  "cmp-local-const",
  "cmp-local-prop-const",
  "inc-cmp-local",
  "inc-cmp-local-prop-const",
  "accum-local-index-local",
  "accum-local-prop-const",
  "accum-local-mul",
  "get-property-const-local",
  "make-closure",
  "load-up",
  "store-up",
  "accum-up-local",
  "accum-up-up",
  "iterator-open",
  "iterator-next",
  "iterator-close",
  "iterator-close-throw",
  "get-iterator",
  "iterator-step",
  "define-field",
  "make-method",
  "set-function-name",
  "load-arguments",
  "rest",
  "get-proto",
  "make-class",
  "make-derived-class",
  "check-constructor",
  "set-handle-brand",
  "init-brand",
  "get-priv",
  "set-priv",
  "init-priv",
  "has-priv",
  "brand-check",
  "load-home",
  "construct",
  "super-call",
  "super-check-this",
  "set-construct-result",
  "new-array",
  "copy-data-excluded",
  "for-in-keys",
  "using",
  "dispose",
  "check-dispose-error",
  "refresh-binding",
  "load-local-optional",
  "prologue-end",
  "await",
  "yield",
  "yield-delegate",
  "async-from-sync",
  "declare-global-var",
  "declare-global-lex",
  "set-global-var",
  "resolve-global",
  "set-global-ref",
  "typeof-global",
  "delete-global",
  "load-import-meta",
  "dynamic-import",
  "delete",
  "prepare-ref-key",
  "load-new-target",
  "super-get",
  "super-set",
  "make-accessor",
  "load-dynamic-home",
  "get-priv-static",
  "set-priv-static",
  "init-priv-static",
  "init-fn-name",
  "load-template-cache",
  "store-template-cache",
  "make-template-object",
  "set-proto-literal",
  "super-construct-spread",
  "accum-prop-const-local",
  "accum-prop-local-local",
  "accum-prop-const-local-sub",
  "accum-prop-const-local-mul",
  "accum-prop-const-local-div",
  "accum-prop-const-local-mod",
  "accum-prop-local-local-sub",
  "accum-prop-local-local-mul",
  "accum-prop-local-local-div",
  "accum-prop-local-local-mod",
]);

class FunctionEmitter {
  private readonly regs: number[] = [];
  private nextReg = 0;
  private readonly boundary = new Map<BlockId, number[]>();
  private edgeLabelSeq = 0;

  constructor(
    private readonly fn: FunctionIR,
    private readonly fnId: number,
    private readonly asm: RegAssembler,
    private readonly asmFn: ReturnType<RegAssembler["beginFunction"]>,
    private readonly slotOf: Map<BindingId, number>,
    private readonly entryDepths: Map<BlockId, number>,
  ) {}

  private allocReg(): number {
    const reg = this.nextReg++;
    this.regs.push(reg);
    return reg;
  }

  private allocRegBlock(n: number): number {
    if (n === 0) return this.nextReg;
    const start = this.nextReg;
    for (let i = 0; i < n; i++) this.allocReg();
    return start;
  }

  get registerCount(): number {
    return Math.max(this.nextReg, 1);
  }

  private slot(binding: BindingId): number {
    const slot = this.slotOf.get(binding);
    if (slot === undefined) {
      throw new RegisterUnsupportedError(
        "binding",
        `unknown binding ${binding}`,
      );
    }
    return slot;
  }

  private constIndex(value: RegConstant): number {
    return this.asm.addConstant(value);
  }

  private newRegWith(op: RegOpcode, a?: number, b?: number): number {
    const r = this.allocReg();
    this.asmFn.op(op);
    this.asmFn.u16(r);
    if (a !== undefined) this.asmFn.u16(a);
    if (b !== undefined) this.asmFn.u16(b);
    return r;
  }

  private emitLoadLocal(slot: number): number {
    const r = this.allocReg();
    this.asmFn.op(ROP.LOAD_LOCAL);
    this.asmFn.u16(r);
    this.asmFn.u16(slot);
    return r;
  }

  private emitConst(value: RegConstant): number {
    const r = this.allocReg();
    if (value === undefined) {
      this.asmFn.op(ROP.LD_UNDEFINED);
      this.asmFn.u16(r);
    } else {
      this.asmFn.op(ROP.LD_CONST);
      this.asmFn.u16(r);
      this.asmFn.u16(this.constIndex(value));
    }
    return r;
  }

  private emitBinary(kindOp: string, rd: number, a: number, b: number): void {
    const op = BINARY_OPCODE[kindOp];
    if (op === undefined) throw new RegisterUnsupportedError("binary", kindOp);
    this.asmFn.op(op);
    this.asmFn.u16(rd);
    this.asmFn.u16(a);
    this.asmFn.u16(b);
  }

  private emitEdgeCopies(target: BlockId, stack: readonly number[]): void {
    const dst = this.boundary.get(target);
    if (dst === undefined || dst.length !== stack.length) {
      throw new RegisterUnsupportedError(
        "control-flow",
        `edge to block ${target} expects ${dst?.length ?? 0} values, got ${stack.length}`,
      );
    }
    for (let i = 0; i < stack.length; i++) {
      const from = stack[i]!;
      const to = dst[i]!;
      if (from !== to) {
        this.asmFn.op(ROP.MOV);
        this.asmFn.u16(to);
        this.asmFn.u16(from);
      }
    }
  }

  emit(): void {
    // 先为每个可达块分配入口边界寄存器，再按块顺序发射代码。
    for (const block of this.fn.blocks) {
      const depth = this.entryDepths.get(block.id);
      if (depth === undefined) continue;
      const regs: number[] = [];
      for (let i = 0; i < depth; i++) regs.push(this.allocReg());
      this.boundary.set(block.id, regs);
    }
    for (const block of this.fn.blocks) {
      if (!this.entryDepths.has(block.id)) continue;
      this.emitBlock(block);
    }
    // 为带处理器的块生成异常表项（区间 = 块入口到块尾）。
    for (const block of this.fn.blocks) {
      if (!this.entryDepths.has(block.id)) continue;
      const regionStart = this.asmFn.labelPos(`B${block.id}`);
      const regionEnd = this.asmFn.labelPos(`B${block.id}_end`);
      const addEntry = (handlerId: BlockId, kind: "catch" | "finally") => {
        const handlerReg = this.boundary.get(handlerId)?.[0];
        if (handlerReg === undefined) {
          throw new RegisterUnsupportedError(
            "exception-table",
            `handler block ${handlerId} has no entry register`,
          );
        }
        this.asm.addException({
          functionId: this.fnId,
          start: regionStart,
          end: regionEnd,
          handler: this.asmFn.labelPos(`B${handlerId}`),
          kind,
          handlerReg,
        });
      };
      if (block.handler !== undefined) {
        addEntry(block.handler, block.handlerKind ?? "catch");
        // 与栈式编译器一致：只有该块本身带 handler 时才登记 finally 清理入口。
        // 受保护区内的内联 finally 清理块会继承 finallyHandler，但它没有自己的
        // handler；若也登记，finally 体内抛错会重新进入本 try 的 rethrow 块，导致
        // finally 被执行两次。
        if (block.finallyHandler !== undefined) {
          addEntry(block.finallyHandler, "finally");
        }
      }
    }
    this.asm.addFunction(this.asmFn.finish(this.registerCount));
    void this.regs;
  }

  private emitBlock(block: FunctionIR["blocks"][number]): void {
    const fnAsm = this.asmFn;
    const boundary = this.boundary.get(block.id)!;
    fnAsm.bind(`B${block.id}`);
    const stack: number[] = [...boundary];
    const deferredFalseEdges: {
      label: string;
      target: BlockId;
      stack: number[];
    }[] = [];

    const push = (reg: number): void => {
      stack.push(reg);
    };
    const pop = (): number => {
      const reg = stack.pop();
      if (reg === undefined) {
        throw new RegisterUnsupportedError(
          "stack",
          `underflow in block ${block.id}`,
        );
      }
      return reg;
    };
    const peek = (): number => {
      const reg = stack[stack.length - 1];
      if (reg === undefined) {
        throw new RegisterUnsupportedError(
          "stack",
          `underflow in block ${block.id}`,
        );
      }
      return reg;
    };

    for (const ins of block.instructions) {
      switch (ins.op) {
        case "mark-tdz": {
          fnAsm.op(ROP.MARK_TDZ);
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "mark-const": {
          fnAsm.op(ROP.MARK_CONST);
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "init-binding": {
          const v = pop();
          fnAsm.op(ROP.INIT_BINDING);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(v);
          break;
        }
        case "push-const": {
          push(this.emitConst(ins.value));
          break;
        }
        case "push-undefined": {
          push(this.emitConst(undefined));
          break;
        }
        case "load-local": {
          push(this.emitLoadLocal(this.slot(ins.binding)));
          break;
        }
        case "store-local": {
          const v = pop();
          fnAsm.op(ROP.STORE_LOCAL);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(v);
          break;
        }
        case "store-const-local": {
          const tmp = this.emitConst(ins.value);
          fnAsm.op(ROP.STORE_LOCAL);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(tmp);
          break;
        }
        case "copy-local": {
          fnAsm.op(ROP.COPY_LOCAL);
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.slot(ins.source));
          break;
        }
        case "load-local2": {
          push(this.emitLoadLocal(this.slot(ins.first)));
          push(this.emitLoadLocal(this.slot(ins.second)));
          break;
        }
        case "add-locals":
        case "sub-locals":
        case "mul-locals":
        case "div-locals":
        case "mod-locals": {
          const a = this.emitLoadLocal(this.slot(ins.first));
          const b = this.emitLoadLocal(this.slot(ins.second));
          const rd = this.allocReg();
          this.emitBinary(LOCAL_BIN_OP[ins.op]!, rd, a, b);
          push(rd);
          break;
        }
        case "binary": {
          const b = pop();
          const a = pop();
          const rd = this.allocReg();
          this.emitBinary(ins.operator, rd, a, b);
          push(rd);
          break;
        }
        case "binary-const": {
          const a = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.BIN_CONST);
          fnAsm.u16(rd);
          fnAsm.u16(a);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.constIndex(ins.value));
          push(rd);
          break;
        }
        case "unary": {
          const a = pop();
          const op = UNARY_OPCODE[ins.operator];
          if (op === undefined)
            throw new RegisterUnsupportedError("unary", ins.operator);
          const rd = this.newRegWith(op, a);
          push(rd);
          break;
        }
        case "dup": {
          push(peek());
          break;
        }
        case "pop": {
          pop();
          break;
        }
        case "get-property-const": {
          const base = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP_CONST);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(this.constIndex(ins.key));
          push(rd);
          break;
        }
        case "get-property-local-const": {
          const base = this.emitLoadLocal(this.slot(ins.binding));
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP_CONST);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(this.constIndex(ins.key));
          push(rd);
          break;
        }
        case "get-property-local-const-store": {
          const base = this.emitLoadLocal(this.slot(ins.source));
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP_CONST);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.op(ROP.STORE_LOCAL);
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(rd);
          break;
        }
        case "get-property-local-dynamic": {
          const base = this.emitLoadLocal(this.slot(ins.target));
          const key = this.emitLoadLocal(this.slot(ins.key));
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(key);
          push(rd);
          break;
        }
        case "get-property-const-local": {
          const base = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP_CONST);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.op(ROP.STORE_LOCAL);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(rd);
          break;
        }
        case "get-property": {
          const key = pop();
          const base = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROP);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(key);
          push(rd);
          break;
        }
        case "set-property": {
          const value = pop();
          const key = pop();
          const base = pop();
          fnAsm.op(ROP.SET_PROP);
          fnAsm.u16(base);
          fnAsm.u16(key);
          fnAsm.u16(value);
          break;
        }
        case "new-object": {
          const rd = this.allocReg();
          fnAsm.op(ROP.NEW_OBJECT);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "make-array": {
          const count = ins.count;
          const values = stack.splice(stack.length - count, count);
          const start = this.allocRegBlock(count);
          for (let i = 0; i < count; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(start + i);
            fnAsm.u16(values[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_ARRAY);
          fnAsm.u16(rd);
          fnAsm.u16(start);
          fnAsm.u16(count);
          push(rd);
          break;
        }
        case "make-object": {
          const count = ins.count;
          const values = stack.splice(stack.length - count * 2, count * 2);
          const start = this.allocRegBlock(count * 2);
          for (let i = 0; i < count * 2; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(start + i);
            fnAsm.u16(values[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_OBJECT);
          fnAsm.u16(rd);
          fnAsm.u16(start);
          fnAsm.u16(count);
          push(rd);
          break;
        }
        case "define-data-property": {
          const value = pop();
          const key = pop();
          const obj = pop();
          fnAsm.op(ROP.DEFINE_DATA_PROPERTY);
          fnAsm.u16(obj);
          fnAsm.u16(key);
          fnAsm.u16(value);
          break;
        }
        case "array-push": {
          const value = pop();
          const arr = pop();
          fnAsm.op(ROP.ARRAY_PUSH);
          fnAsm.u16(arr);
          fnAsm.u16(value);
          break;
        }
        case "load-global": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_GLOBAL);
          fnAsm.u16(rd);
          fnAsm.u16(this.constIndex(ins.name));
          push(rd);
          break;
        }
        case "load-this": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_THIS);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "call": {
          const argc = ins.argc;
          const args = stack.splice(stack.length - argc, argc);
          const callee = pop();
          const thisArg = pop();
          const argStart = this.allocRegBlock(argc);
          for (let i = 0; i < argc; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(argStart + i);
            fnAsm.u16(args[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.CALL);
          fnAsm.u16(rd);
          fnAsm.u16(callee);
          fnAsm.u16(thisArg);
          fnAsm.u16(argStart);
          fnAsm.u16(argc);
          push(rd);
          break;
        }
        case "to-numeric": {
          const a = pop();
          push(this.newRegWith(ROP.TO_NUMERIC, a));
          break;
        }
        case "to-property-key": {
          const a = pop();
          push(this.newRegWith(ROP.TO_PROPERTY_KEY, a));
          break;
        }
        case "update-numeric": {
          const a = pop();
          push(
            this.newRegWith(
              ins.delta === 1 ? ROP.INC_NUMERIC : ROP.DEC_NUMERIC,
              a,
            ),
          );
          break;
        }
        case "inc-local": {
          fnAsm.op(ROP.UPDATE_LOCAL);
          fnAsm.u16(ins.delta === 1 ? 0 : 1);
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "accum-local": {
          fnAsm.op(ROP.ACCUM_LOCAL);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          break;
        }
        case "accum-const-local": {
          fnAsm.op(ROP.ACCUM_CONST_LOCAL);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(this.constIndex(ins.value));
          break;
        }
        case "accum-local-index-local": {
          fnAsm.op(ROP.ACCUM_LOCAL_INDEX_LOCAL);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.slot(ins.base));
          fnAsm.u16(this.slot(ins.index));
          break;
        }
        case "accum-local-prop-const": {
          fnAsm.op(ROP.ACCUM_LOCAL_PROP_CONST);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.slot(ins.base));
          fnAsm.u16(this.constIndex(ins.key));
          break;
        }
        case "accum-local-mul": {
          fnAsm.op(ROP.ACCUM_LOCAL_MUL);
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          break;
        }
        case "make-closure": {
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_CLOSURE);
          fnAsm.u16(rd);
          fnAsm.u16(ins.function);
          push(rd);
          break;
        }
        case "load-up": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_UP);
          fnAsm.u16(rd);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          push(rd);
          break;
        }
        case "store-up": {
          const v = pop();
          fnAsm.op(ROP.STORE_UP);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(v);
          break;
        }
        case "accum-up-local": {
          const target = this.allocReg();
          fnAsm.op(ROP.LOAD_UP);
          fnAsm.u16(target);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          const source = this.emitLoadLocal(this.slot(ins.source));
          const rd = this.allocReg();
          this.emitBinary(ins.operator, rd, target, source);
          fnAsm.op(ROP.STORE_UP);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(rd);
          break;
        }
        case "accum-up-up": {
          const target = this.allocReg();
          fnAsm.op(ROP.LOAD_UP);
          fnAsm.u16(target);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          const source = this.allocReg();
          fnAsm.op(ROP.LOAD_UP);
          fnAsm.u16(source);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.source));
          const rd = this.allocReg();
          this.emitBinary(ins.operator, rd, target, source);
          fnAsm.op(ROP.STORE_UP);
          fnAsm.u16(ins.depth);
          fnAsm.u16(this.slot(ins.binding));
          fnAsm.u16(rd);
          break;
        }
        case "get-iterator": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_ITERATOR);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "iterator-step": {
          const it = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.ITERATOR_STEP);
          fnAsm.u16(rd);
          fnAsm.u16(it);
          push(rd);
          break;
        }
        case "iterator-open": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.ITERATOR_OPEN);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "iterator-next": {
          const iter = this.emitLoadLocal(this.slot(ins.iterator));
          const next = this.emitLoadLocal(this.slot(ins.next));
          const rdVal = this.allocReg();
          const rdDone = this.allocReg();
          fnAsm.op(ROP.ITERATOR_NEXT);
          fnAsm.u16(rdVal);
          fnAsm.u16(rdDone);
          fnAsm.u16(iter);
          fnAsm.u16(next);
          push(rdVal);
          push(rdDone);
          break;
        }
        case "iterator-close": {
          const it = pop();
          fnAsm.op(ROP.ITERATOR_CLOSE);
          fnAsm.u16(it);
          break;
        }
        case "iterator-close-throw": {
          const it = pop();
          fnAsm.op(ROP.ITERATOR_CLOSE_THROW);
          fnAsm.u16(it);
          break;
        }
        case "define-field": {
          const value = pop();
          const key = pop();
          const obj = pop();
          fnAsm.op(ROP.DEFINE_FIELD);
          fnAsm.u16(obj);
          fnAsm.u16(key);
          fnAsm.u16(value);
          break;
        }
        case "make-method": {
          const home = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_METHOD);
          fnAsm.u16(rd);
          fnAsm.u16(ins.function);
          fnAsm.u16(home);
          push(rd);
          break;
        }
        case "get-proto": {
          const obj = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PROTO);
          fnAsm.u16(rd);
          fnAsm.u16(obj);
          push(rd);
          break;
        }
        case "make-class": {
          const proto = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_CLASS);
          fnAsm.u16(rd);
          fnAsm.u16(ins.ctor >= 0xffffffff ? 0xffff : ins.ctor);
          fnAsm.u16(proto);
          push(rd);
          break;
        }
        case "make-derived-class": {
          const superCtor = pop();
          const proto = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_DERIVED_CLASS);
          fnAsm.u16(rd);
          fnAsm.u16(ins.ctor >= 0xffffffff ? 0xffff : ins.ctor);
          fnAsm.u16(proto);
          fnAsm.u16(superCtor);
          push(rd);
          break;
        }
        case "check-constructor": {
          const src = pop();
          fnAsm.op(ROP.CHECK_CONSTRUCTOR);
          fnAsm.u16(src);
          break;
        }
        case "set-handle-brand": {
          const brand = pop();
          const fnReg = peek();
          fnAsm.op(ROP.SET_HANDLE_BRAND);
          fnAsm.u16(fnReg);
          fnAsm.u16(brand);
          break;
        }
        case "init-brand": {
          fnAsm.op(ROP.INIT_BRAND);
          break;
        }
        case "get-priv": {
          const obj = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PRIV);
          fnAsm.u16(rd);
          fnAsm.u16(ins.priv);
          fnAsm.u16(obj);
          push(rd);
          break;
        }
        case "set-priv": {
          const value = pop();
          const obj = pop();
          fnAsm.op(ROP.SET_PRIV);
          fnAsm.u16(ins.priv);
          fnAsm.u16(obj);
          fnAsm.u16(value);
          break;
        }
        case "init-priv": {
          const value = pop();
          const obj = pop();
          fnAsm.op(ROP.INIT_PRIV);
          fnAsm.u16(ins.priv);
          fnAsm.u16(obj);
          fnAsm.u16(value);
          break;
        }
        case "has-priv": {
          const obj = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.HAS_PRIVATE);
          fnAsm.u16(rd);
          fnAsm.u16(ins.priv);
          fnAsm.u16(obj);
          push(rd);
          break;
        }
        case "brand-check": {
          const receiver = pop();
          fnAsm.op(ROP.BRAND_CHECK);
          fnAsm.u16(ins.static === true ? 1 : 0);
          fnAsm.u16(receiver);
          break;
        }
        case "load-home": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_HOME);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "super-check-this": {
          fnAsm.op(ROP.SUPER_CHECK_THIS);
          break;
        }
        case "construct": {
          const argc = ins.argc;
          const args = stack.splice(stack.length - argc, argc);
          const callee = pop();
          const argStart = this.allocRegBlock(argc);
          for (let i = 0; i < argc; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(argStart + i);
            fnAsm.u16(args[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.CONSTRUCT);
          fnAsm.u16(rd);
          fnAsm.u16(callee);
          fnAsm.u16(argStart);
          fnAsm.u16(argc);
          push(rd);
          break;
        }
        case "super-call": {
          const argc = ins.argc;
          const args = stack.splice(stack.length - argc, argc);
          const callee = pop();
          const thisArg = pop();
          const argStart = this.allocRegBlock(argc);
          for (let i = 0; i < argc; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(argStart + i);
            fnAsm.u16(args[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.SUPER_CALL);
          fnAsm.u16(rd);
          fnAsm.u16(callee);
          fnAsm.u16(thisArg);
          fnAsm.u16(argStart);
          fnAsm.u16(argc);
          push(rd);
          break;
        }
        case "set-construct-result": {
          const v = pop();
          fnAsm.op(ROP.SET_CONSTRUCT_RESULT);
          fnAsm.u16(v);
          break;
        }
        case "new-array": {
          const rd = this.allocReg();
          fnAsm.op(ROP.NEW_ARRAY);
          fnAsm.u16(rd);
          fnAsm.u16(ins.length);
          push(rd);
          break;
        }
        case "copy-data-excluded": {
          const count = ins.count;
          const keys = stack.splice(stack.length - count, count);
          const src = pop();
          const keyStart = this.allocRegBlock(count);
          for (let i = 0; i < count; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(keyStart + i);
            fnAsm.u16(keys[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.COPY_DATA_EXCLUDED);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          fnAsm.u16(keyStart);
          fnAsm.u16(count);
          push(rd);
          break;
        }
        case "for-in-keys": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.FOR_IN_KEYS);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "set-function-name": {
          const fnReg = peek();
          fnAsm.op(ROP.SET_FUNCTION_NAME);
          fnAsm.u16(fnReg);
          fnAsm.u16(this.constIndex(ins.value));
          break;
        }
        case "load-arguments": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_ARGUMENTS);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "load-local-optional": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_LOCAL_OPTIONAL);
          fnAsm.u16(rd);
          fnAsm.u16(this.slot(ins.binding));
          push(rd);
          break;
        }
        case "refresh-binding": {
          fnAsm.op(ROP.REFRESH_BINDING);
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "using": {
          const res = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.USING);
          fnAsm.u16(rd);
          fnAsm.u16(res);
          fnAsm.u16(ins.isAsync ? 1 : 0);
          push(rd);
          break;
        }
        case "dispose": {
          const method = pop();
          const res = pop();
          fnAsm.op(ROP.DISPOSE);
          fnAsm.u16(res);
          fnAsm.u16(method);
          fnAsm.u16(ins.isAsync ? 1 : 0);
          break;
        }
        case "check-dispose-error": {
          fnAsm.op(ROP.CHECK_DISPOSE_ERROR);
          break;
        }
        case "prologue-end": {
          fnAsm.op(ROP.PROLOGUE_END);
          break;
        }
        case "await": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.AWAIT);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "yield": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.YIELD);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "yield-delegate": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.YIELD_DELEGATE);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "async-from-sync": {
          const src = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.ASYNC_FROM_SYNC);
          fnAsm.u16(rd);
          fnAsm.u16(src);
          push(rd);
          break;
        }
        case "declare-global-var": {
          fnAsm.op(ROP.DECLARE_GLOBAL_VAR);
          fnAsm.u16(this.constIndex(ins.name));
          break;
        }
        case "declare-global-lex": {
          fnAsm.op(ROP.DECLARE_GLOBAL_LEX);
          fnAsm.u16(this.constIndex(ins.name));
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "set-global-var": {
          const v = pop();
          fnAsm.op(ROP.SET_GLOBAL_VAR);
          fnAsm.u16(v);
          fnAsm.u16(this.constIndex(ins.name));
          break;
        }
        case "resolve-global": {
          const rd = this.allocReg();
          fnAsm.op(ROP.RESOLVE_GLOBAL);
          fnAsm.u16(rd);
          fnAsm.u16(this.constIndex(ins.name));
          push(rd);
          break;
        }
        case "set-global-ref": {
          const v = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.SET_GLOBAL_REF);
          fnAsm.u16(rd);
          fnAsm.u16(v);
          fnAsm.u16(this.constIndex(ins.name));
          push(rd);
          break;
        }
        case "typeof-global": {
          const nameReg = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.TYPEOF_GLOBAL);
          fnAsm.u16(rd);
          fnAsm.u16(nameReg);
          push(rd);
          break;
        }
        case "delete-global": {
          const rd = this.allocReg();
          fnAsm.op(ROP.DELETE_GLOBAL);
          fnAsm.u16(rd);
          fnAsm.u16(this.constIndex(ins.name));
          push(rd);
          break;
        }
        case "load-import-meta": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_IMPORT_META);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "dynamic-import": {
          const argc = ins.argc;
          const args = stack.splice(stack.length - argc, argc);
          const start = this.allocRegBlock(argc);
          for (let i = 0; i < argc; i++) {
            fnAsm.op(ROP.MOV);
            fnAsm.u16(start + i);
            fnAsm.u16(args[i]!);
          }
          const rd = this.allocReg();
          fnAsm.op(ROP.DYNAMIC_IMPORT);
          fnAsm.u16(rd);
          fnAsm.u16(start);
          fnAsm.u16(argc);
          push(rd);
          break;
        }
        case "delete": {
          const key = pop();
          const base = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.DELETE);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(key);
          push(rd);
          break;
        }
        case "prepare-ref-key": {
          const key = pop();
          const base = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.PREPARE_REF_KEY);
          fnAsm.u16(rd);
          fnAsm.u16(base);
          fnAsm.u16(key);
          push(rd);
          break;
        }
        case "load-new-target": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_NEW_TARGET);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "super-get": {
          const key = pop();
          const home = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.SUPER_GET);
          fnAsm.u16(rd);
          fnAsm.u16(home);
          fnAsm.u16(key);
          push(rd);
          break;
        }
        case "super-set": {
          const value = pop();
          const key = pop();
          const home = pop();
          fnAsm.op(ROP.SUPER_SET);
          fnAsm.u16(home);
          fnAsm.u16(key);
          fnAsm.u16(value);
          break;
        }
        case "make-accessor": {
          const home = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_ACCESSOR);
          fnAsm.u16(rd);
          fnAsm.u16(ins.function);
          fnAsm.u16(home);
          push(rd);
          break;
        }
        case "load-dynamic-home": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_DYNAMIC_HOME);
          fnAsm.u16(rd);
          push(rd);
          break;
        }
        case "get-priv-static": {
          const receiver = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.GET_PRIV_STATIC);
          fnAsm.u16(rd);
          fnAsm.u16(ins.priv);
          fnAsm.u16(receiver);
          push(rd);
          break;
        }
        case "set-priv-static": {
          const value = pop();
          fnAsm.op(ROP.SET_PRIV_STATIC);
          fnAsm.u16(ins.priv);
          fnAsm.u16(value);
          break;
        }
        case "init-priv-static": {
          const value = pop();
          const owner = pop();
          fnAsm.op(ROP.INIT_PRIV_STATIC);
          fnAsm.u16(ins.priv);
          fnAsm.u16(owner);
          fnAsm.u16(value);
          break;
        }
        case "init-fn-name": {
          fnAsm.op(ROP.INIT_FN_NAME);
          fnAsm.u16(this.slot(ins.binding));
          break;
        }
        case "load-template-cache": {
          const rd = this.allocReg();
          fnAsm.op(ROP.LOAD_TEMPLATE_CACHE);
          fnAsm.u16(rd);
          fnAsm.u16(this.constIndex(ins.site));
          push(rd);
          break;
        }
        case "store-template-cache": {
          const value = peek();
          fnAsm.op(ROP.STORE_TEMPLATE_CACHE);
          fnAsm.u16(value);
          fnAsm.u16(this.constIndex(ins.site));
          break;
        }
        case "make-template-object": {
          const raw = pop();
          const cooked = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.MAKE_TEMPLATE_OBJECT);
          fnAsm.u16(rd);
          fnAsm.u16(cooked);
          fnAsm.u16(raw);
          push(rd);
          break;
        }
        case "set-proto-literal": {
          const value = pop();
          const obj = pop();
          fnAsm.op(ROP.SET_PROTO_LITERAL);
          fnAsm.u16(obj);
          fnAsm.u16(value);
          break;
        }
        case "super-construct-spread": {
          const args = pop();
          const fn = pop();
          const rd = this.allocReg();
          fnAsm.op(ROP.SUPER_CONSTRUCT_SPREAD);
          fnAsm.u16(rd);
          fnAsm.u16(fn);
          fnAsm.u16(args);
          push(rd);
          break;
        }
        case "accum-prop-const-local":
        case "accum-prop-const-local-sub":
        case "accum-prop-const-local-mul":
        case "accum-prop-const-local-div":
        case "accum-prop-const-local-mod": {
          fnAsm.op(ROP.ACCUM_PROP_CONST);
          fnAsm.u16(binKind(PROP_ACCUM_OPERATOR[ins.op]!));
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.u16(this.constIndex(ins.value));
          break;
        }
        case "accum-prop-local-local":
        case "accum-prop-local-local-sub":
        case "accum-prop-local-local-mul":
        case "accum-prop-local-local-div":
        case "accum-prop-local-local-mod": {
          fnAsm.op(ROP.ACCUM_PROP_LOCAL);
          fnAsm.u16(binKind(PROP_ACCUM_OPERATOR[ins.op]!));
          fnAsm.u16(this.slot(ins.target));
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.u16(this.slot(ins.source));
          break;
        }
        case "rest": {
          const rd = this.allocReg();
          fnAsm.op(ROP.REST);
          fnAsm.u16(rd);
          fnAsm.u16(ins.start);
          push(rd);
          break;
        }
        case "cmp-branch": {
          const label = `CE${this.edgeLabelSeq++}`;
          fnAsm.op(ROP.CMP_BRANCH_LOCAL);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          fnAsm.target(label);
          deferredFalseEdges.push({
            label,
            target: ins.target,
            stack: [...stack],
          });
          break;
        }
        case "cmp-local-const": {
          const label = `CE${this.edgeLabelSeq++}`;
          fnAsm.op(ROP.CMP_LOCAL_CONST);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.constIndex(ins.value));
          fnAsm.target(label);
          deferredFalseEdges.push({
            label,
            target: ins.target,
            stack: [...stack],
          });
          break;
        }
        case "cmp-local-prop-const": {
          const label = `CE${this.edgeLabelSeq++}`;
          fnAsm.op(ROP.CMP_LOCAL_PROP_CONST);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.target(label);
          deferredFalseEdges.push({
            label,
            target: ins.target,
            stack: [...stack],
          });
          break;
        }
        case "inc-cmp-local-prop-const": {
          const label = `CE${this.edgeLabelSeq++}`;
          fnAsm.op(ROP.INC_CMP_LOCAL_PROP_CONST);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          fnAsm.u16(this.constIndex(ins.key));
          fnAsm.target(label);
          deferredFalseEdges.push({
            label,
            target: ins.target,
            stack: [...stack],
          });
          break;
        }
        case "inc-cmp-local": {
          const label = `CE${this.edgeLabelSeq++}`;
          fnAsm.op(ROP.INC_CMP_LOCAL);
          fnAsm.u16(binKind(ins.operator));
          fnAsm.u16(this.slot(ins.first));
          fnAsm.u16(this.slot(ins.second));
          fnAsm.target(label);
          deferredFalseEdges.push({
            label,
            target: ins.target,
            stack: [...stack],
          });
          break;
        }
        default:
          throw new RegisterUnsupportedError(
            (ins as IRInstruction).op,
            `block ${block.id}`,
          );
      }
    }

    const term = block.terminator;
    switch (term.op) {
      case "jump": {
        this.emitEdgeCopies(term.target, stack);
        fnAsm.op(ROP.JUMP);
        fnAsm.target(`B${term.target}`);
        break;
      }
      case "branch": {
        const cond = pop();
        const elseLabel = `E${this.edgeLabelSeq++}`;
        fnAsm.op(ROP.JUMP_IF_FALSE);
        fnAsm.u16(cond);
        fnAsm.target(elseLabel);
        this.emitEdgeCopies(term.then, stack);
        fnAsm.op(ROP.JUMP);
        fnAsm.target(`B${term.then}`);
        fnAsm.bind(elseLabel);
        this.emitEdgeCopies(term.else, stack);
        fnAsm.op(ROP.JUMP);
        fnAsm.target(`B${term.else}`);
        break;
      }
      case "return": {
        let v: number;
        if (stack.length === 0) {
          v = this.allocReg();
          fnAsm.op(ROP.LD_UNDEFINED);
          fnAsm.u16(v);
        } else {
          v = pop();
        }
        fnAsm.op(ROP.RETURN);
        fnAsm.u16(v);
        break;
      }
      case "throw": {
        const v = pop();
        fnAsm.op(ROP.THROW);
        fnAsm.u16(v);
        break;
      }
      case "unreachable": {
        fnAsm.op(ROP.HALT);
        break;
      }
    }
    for (const edge of deferredFalseEdges) {
      fnAsm.bind(edge.label);
      this.emitEdgeCopies(edge.target, edge.stack);
      fnAsm.op(ROP.JUMP);
      fnAsm.target(`B${edge.target}`);
    }
    fnAsm.bind(`B${block.id}_end`);
  }
}

/** 把多个函数 IR 降级为同一个寄存器模块（函数下标即闭包引用的 id）。 */
export function compileRegisterIRs(
  irs: readonly FunctionIR[],
  slotMap?: Map<BindingId, number>,
): RegModule {
  const sharedSlotMap = slotMap ?? buildModuleSlotMap(irs);
  const asm = new RegAssembler();
  for (let fnId = 0; fnId < irs.length; fnId++) {
    const ir = irs[fnId]!;
    assertSupported(ir);
    const entryDepths = computeEntryDepths(ir);
    const slotCount = ir.params.length + ir.locals.length;
    const flags =
      (ir.async ? 1 : 0) |
      (ir.strict ? 2 : 0) |
      (ir.generator ? 4 : 0) |
      (ir.arrow ? 8 : 0) |
      (ir.derived ? 16 : 0) |
      (ir.nfe ? 32 : 0) |
      (ir.mappedArguments ? 64 : 0) |
      (ir.hasNestedFunction ? 128 : 0);
    const asmFn = asm.beginFunction(
      ir.name,
      ir.params.length,
      ir.length,
      slotCount,
      flags,
    );
    const emitter = new FunctionEmitter(
      ir,
      fnId,
      asm,
      asmFn,
      sharedSlotMap,
      entryDepths,
    );
    emitter.emit();
  }
  return asm.build();
}

function buildModuleSlotMap(
  irs: readonly FunctionIR[],
): Map<BindingId, number> {
  const slotMap = new Map<BindingId, number>();
  for (const ir of irs) {
    [...ir.params, ...ir.locals].forEach((binding, index) => {
      if (!slotMap.has(binding)) slotMap.set(binding, index);
    });
  }
  return slotMap;
}

/** 把单个函数 IR 降级为寄存器模块。 */
export function compileRegisterIR(ir: FunctionIR): RegModule {
  return compileRegisterIRs([ir]);
}
