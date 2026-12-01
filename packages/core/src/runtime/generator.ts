/**
 * VM Runtime 生成器（M4：闭包版固定模板）。
 *
 * 生成自包含 JS 运行时（解码器 + 解释器），与 TS 版解释器语义一致。变量访问基于
 * 环境单元（Cell）：本函数 LOAD_LOCAL/STORE_LOCAL，祖先函数 LOAD_UP/STORE_UP；
 * 嵌套函数 MAKE_CLOSURE 捕获当前环境。仅依赖标准 Web/JS 能力，浏览器与 Node 通用。
 */

const RUNTIME_SOURCE = `var ByteveilRuntime = (function () {
  var MAGIC = [66, 86, 66, 67];
  var FORMAT_VERSION = 2;
  var NO_NAME = 4294967295;

  function Reader(bytes, start, end) {
    this.bytes = bytes;
    this.start = start;
    this.end = end;
    this.pos = start;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  Reader.prototype.remaining = function () { return this.end - this.pos; };
  Reader.prototype.ensure = function (n) {
    if (n < 0 || this.pos + n > this.end) { throw new Error("字节码截断"); }
  };
  Reader.prototype.u8 = function () { this.ensure(1); return this.view.getUint8(this.pos++); };
  Reader.prototype.u32 = function () { this.ensure(4); var v = this.view.getUint32(this.pos, true); this.pos += 4; return v; };
  Reader.prototype.f64 = function () { this.ensure(8); var v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; };
  Reader.prototype.raw = function (n) { this.ensure(n); var out = this.bytes.subarray(this.pos, this.pos + n); this.pos += n; return out; };
  Reader.prototype.str = function () { var len = this.u32(); return new TextDecoder().decode(this.raw(len)); };

  function readConstant(r) {
    var t = r.u8();
    if (t === 0) return undefined;
    if (t === 1) return null;
    if (t === 2) return true;
    if (t === 3) return false;
    if (t === 4) return r.f64();
    if (t === 5) return r.str();
    throw new Error("未知常量标签: " + t);
  }

  function decode(bytes) {
    var r = new Reader(bytes, 0, bytes.length);
    var magic = r.raw(4);
    for (var i = 0; i < 4; i++) { if (magic[i] !== MAGIC[i]) { throw new Error("魔数不匹配"); } }
    var version = r.u32();
    if (version !== FORMAT_VERSION) { throw new Error("不支持的字节码版本: " + version); }
    var featureFlags = r.u32();
    var cc = r.u32();
    var constants = [];
    for (var c = 0; c < cc; c++) { constants.push(readConstant(r)); }
    var fc = r.u32();
    var functions = [];
    for (var f = 0; f < fc; f++) {
      functions.push({
        nameIndex: r.u32(), paramCount: r.u32(), localCount: r.u32(),
        codeOffset: r.u32(), codeLength: r.u32(), flags: r.u32()
      });
    }
    var ec = r.u32();
    var exceptions = [];
    for (var e = 0; e < ec; e++) {
      exceptions.push({ functionId: r.u32(), start: r.u32(), end: r.u32(), handler: r.u32() });
    }
    var code = r.raw(r.remaining());
    return { version: version, featureFlags: featureFlags, constants: constants, functions: functions, exceptions: exceptions, code: code };
  }

  function decodeBase64(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
    return decode(bytes);
  }

  function pop(stack) { if (stack.length === 0) { throw new Error("Byteveil VM: 操作数栈下溢"); } return stack.pop(); }
  function isHandle(v) { return typeof v === "object" && v !== null && v.__byteveilVM === true; }
  function isClassHandle(v) { return typeof v === "object" && v !== null && v.__byteveilClass === true; }
  var NO_NAME = 4294967295;
  function callHost(fn, thisArg, args) {
    if (typeof fn !== "function") { throw new TypeError("Byteveil VM: 尝试调用非函数值"); }
    return Reflect.apply(fn, thisArg, args);
  }
  function resolveCell(frame, depth, index) {
    var env = frame.environment;
    for (var d = 0; d < depth; d++) {
      env = env ? env.parent : undefined;
      if (!env) { throw new Error("Byteveil VM: 环境深度越界 " + depth); }
    }
    var cell = env.cells[index];
    if (!cell) { throw new Error("Byteveil VM: 单元索引越界 " + index); }
    return cell;
  }
  function findHandler(module, functionId, ip) {
    for (var i = 0; i < module.exceptions.length; i++) {
      var e = module.exceptions[i];
      if (e.functionId === functionId && ip >= e.start && ip < e.end) { return e; }
    }
    return undefined;
  }

  function execute(module, functionId, args, thisValue, globalObject, nameToFunc) {
    globalObject = globalObject || (typeof globalThis !== "undefined" ? globalThis : {});
    var frames = [];
    function pushFrame(fid, thisArg, argv, captured) {
      var fn = module.functions[fid];
      if (!fn) { throw new Error("Byteveil VM: 无效的函数索引 " + fid); }
      var cells = new Array(fn.localCount);
      for (var i = 0; i < fn.localCount; i++) { cells[i] = { value: undefined, initialized: false }; }
      var n = Math.min(argv.length, fn.paramCount);
      for (var j = 0; j < n; j++) { cells[j].value = argv[j]; cells[j].initialized = true; }
      frames.push({ functionId: fid, reader: new Reader(module.code, fn.codeOffset, fn.codeOffset + fn.codeLength), environment: { parent: captured, cells: cells }, stack: [], thisValue: thisArg, args: argv });
    }
    pushFrame(functionId, thisValue, args || [], undefined);

    while (frames.length > 0) {
      var frame = frames[frames.length - 1];
      var r = frame.reader;
      if (r.remaining() === 0) {
        frames.pop();
        var ev = frame.constructResult !== undefined ? frame.constructResult : undefined;
        if (frames.length > 0) { frames[frames.length - 1].stack.push(ev); } else { return ev; }
        continue;
      }
      var op = r.u8();
      try {
      switch (op) {
        case 0: break;
        case 1: { var idx = r.u32(); if (idx >= module.constants.length) { throw new Error("常量索引越界"); } frame.stack.push(module.constants[idx]); break; }
        case 2: frame.stack.push(undefined); break;
        case 3: { var s3 = r.u32(); frame.stack.push(resolveCell(frame, 0, s3).value); break; }
        case 4: { var s4 = r.u32(); var c4 = resolveCell(frame, 0, s4); c4.value = pop(frame.stack); c4.initialized = true; break; }
        case 5: { var ni = r.u32(); var gname = module.constants[ni]; if (typeof gname !== "string") { throw new Error("非法的全局名索引"); } if (nameToFunc && Object.prototype.hasOwnProperty.call(nameToFunc, gname)) { frame.stack.push({ __byteveilVM: true, functionId: nameToFunc[gname] }); } else { frame.stack.push(Reflect.get(globalObject, gname)); } break; }
        case 6: { var k6 = pop(frame.stack); var o6 = pop(frame.stack); frame.stack.push(Reflect.get(o6, k6)); break; }
        case 7: { var v7 = pop(frame.stack); var k7 = pop(frame.stack); var o7 = pop(frame.stack); Reflect.set(o7, k7, v7); break; }
        case 8: frame.stack.push(frame.stack[frame.stack.length - 1]); break;
        case 9: pop(frame.stack); break;
        case 10: { var r10 = pop(frame.stack); var l10 = pop(frame.stack); frame.stack.push(l10 + r10); break; }
        case 11: { var r11 = pop(frame.stack); var l11 = pop(frame.stack); frame.stack.push(l11 - r11); break; }
        case 12: { var r12 = pop(frame.stack); var l12 = pop(frame.stack); frame.stack.push(l12 * r12); break; }
        case 13: { var r13 = pop(frame.stack); var l13 = pop(frame.stack); frame.stack.push(l13 / r13); break; }
        case 14: { var r14 = pop(frame.stack); var l14 = pop(frame.stack); frame.stack.push(l14 === r14); break; }
        case 15: { var r15 = pop(frame.stack); var l15 = pop(frame.stack); frame.stack.push(l15 < r15); break; }
        case 16: frame.stack.push(!pop(frame.stack)); break;
        case 17: frame.stack.push(-pop(frame.stack)); break;
        case 18: { var t18 = r.u32(); r.pos = t18; break; }
        case 19: { var t19 = r.u32(); if (!pop(frame.stack)) { r.pos = t19; } break; }
        case 20: { var argc = r.u32(); var argv = frame.stack.splice(frame.stack.length - argc, argc); var callee = pop(frame.stack); var thisArg = pop(frame.stack); if (isHandle(callee)) { pushFrame(callee.functionId, thisArg, argv, callee.environment); } else { frame.stack.push(callHost(callee, thisArg, argv)); } break; }
        case 21: { var rv = frame.constructResult !== undefined ? frame.constructResult : frame.stack.pop(); frames.pop(); if (frames.length > 0) { frames[frames.length - 1].stack.push(rv); } else { return rv; } break; }
        case 22: throw pop(frame.stack);
        case 23: return undefined;
        case 24: { var r24 = pop(frame.stack); var l24 = pop(frame.stack); frame.stack.push(l24 % r24); break; }
        case 25: { var r25 = pop(frame.stack); var l25 = pop(frame.stack); frame.stack.push(l25 !== r25); break; }
        case 26: { var r26 = pop(frame.stack); var l26 = pop(frame.stack); frame.stack.push(l26 == r26); break; }
        case 27: { var r27 = pop(frame.stack); var l27 = pop(frame.stack); frame.stack.push(l27 != r27); break; }
        case 28: { var r28 = pop(frame.stack); var l28 = pop(frame.stack); frame.stack.push(l28 > r28); break; }
        case 29: { var r29 = pop(frame.stack); var l29 = pop(frame.stack); frame.stack.push(l29 <= r29); break; }
        case 30: { var r30 = pop(frame.stack); var l30 = pop(frame.stack); frame.stack.push(l30 >= r30); break; }
        case 31: frame.stack.push(frame.thisValue); break;
        case 32: frame.stack.push({}); break;
        case 33: { var alen = r.u32(); frame.stack.push(new Array(alen)); break; }
        case 34: frame.stack.push(typeof pop(frame.stack)); break;
        case 35: pop(frame.stack); frame.stack.push(undefined); break;
        case 36: { var d36 = r.u32(); var s36 = r.u32(); frame.stack.push(resolveCell(frame, d36, s36).value); break; }
        case 37: { var d37 = r.u32(); var s37 = r.u32(); var c37 = resolveCell(frame, d37, s37); c37.value = pop(frame.stack); c37.initialized = true; break; }
        case 38: { var f38 = r.u32(); frame.stack.push({ __byteveilVM: true, functionId: f38, environment: frame.environment }); break; }
        case 39: { var rs = r.u32(); frame.stack.push(frame.args.slice(rs)); break; }
        case 40: { var mc = r.u32(); var proto = pop(frame.stack); frame.stack.push({ __byteveilClass: true, prototype: proto, ctor: mc }); break; }
        case 41: { var cc = r.u32(); var cargs = frame.stack.splice(frame.stack.length - cc, cc); var ccallee = pop(frame.stack); if (isClassHandle(ccallee)) { var inst = Object.create(ccallee.prototype); if (ccallee.ctor !== NO_NAME) { pushFrame(ccallee.ctor, inst, cargs); frames[frames.length - 1].constructResult = inst; } else { frame.stack.push(inst); } } else if (typeof ccallee === "function") { frame.stack.push(Reflect.construct(ccallee, cargs)); } else { throw new TypeError("Byteveil VM: 构造目标不可构造"); } break; }
        default: throw new Error("非法 Opcode: " + op);
      }
      } catch (err) {
        var handled = false;
        while (frames.length > 0) {
          var fr = frames[frames.length - 1];
          var entry = findHandler(module, fr.functionId, fr.reader.pos - 1);
          if (entry) { fr.stack.push(err); fr.reader.pos = entry.handler; handled = true; break; }
          frames.pop();
        }
        if (!handled) { throw err; }
        continue;
      }
    }
    return undefined;
  }

  return {
    create: function (b64, globals) {
      var m = decodeBase64(b64);
      var nameToFunc = {};
      for (var i = 0; i < m.functions.length; i++) {
        var fn = m.functions[i];
        if (fn.nameIndex !== NO_NAME) {
          var nm = m.constants[fn.nameIndex];
          if (typeof nm === "string") { nameToFunc[nm] = i; }
        }
      }
      return { call: function (fid, args, thisArg) { return execute(m, fid, args, thisArg, globals, nameToFunc); } };
    }
  };
})();`;

/** 生成“运行时 + 实例”源码，实例绑定到给定字节码（base64）与可选全局对象初始化代码。 */
export function generateRuntime(base64: string, globalsInit = ""): string {
  return `${RUNTIME_SOURCE}\n${globalsInit}\nvar __byteveil = ByteveilRuntime.create(${JSON.stringify(base64)}, typeof __bv_globals !== "undefined" ? __bv_globals : undefined);\n`;
}
