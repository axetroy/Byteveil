/**
 * VM Runtime 生成器（M4：async/await 版固定模板）。
 *
 * 生成自包含 JS 运行时（解码器 + 生成器式解释器 + 任务调度器），与 TS 版语义
 * 一致。async 函数调用返回 Promise，await 处挂起由调度器恢复。仅依赖标准 Web/JS
 * 能力（atob / TextDecoder / DataView / Reflect / globalThis / setTimeout / Promise）。
 */

import type { OpcodeMap } from "../bytecode/opcode-map.js";

const RUNTIME_SOURCE = `var ByteveilRuntime = (function () {
  var MAGIC = [66, 86, 66, 67];
  var FORMAT_VERSION = 3;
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
    if (n < 0 || this.pos + n > this.end) { throw new Error("bytecode truncated"); }
  };
  Reader.prototype.u8 = function () { this.ensure(1); return this.view.getUint8(this.pos++); };
  Reader.prototype.u32 = function () { this.ensure(4); var v = this.view.getUint32(this.pos, true); this.pos += 4; return v; };
  Reader.prototype.f64 = function () { this.ensure(8); var v = this.view.getFloat64(this.pos, true); this.pos += 8; return v; };
  Reader.prototype.raw = function (n) { this.ensure(n); var out = this.bytes.subarray(this.pos, this.pos + n); this.pos += n; return out; };
  Reader.prototype.str = function () {
    var n = this.u32();
    this.ensure(n * 2);
    var out = "";
    for (var i = 0; i < n; i++) {
      out += String.fromCharCode(this.bytes[this.pos] | (this.bytes[this.pos + 1] << 8));
      this.pos += 2;
    }
    return out;
  };

  function readConstant(r) {
    var t = r.u8();
    if (t === 0) return undefined;
    if (t === 1) return null;
    if (t === 2) return true;
    if (t === 3) return false;
    if (t === 4) return r.f64();
    if (t === 5) return r.str();
    if (t === 6) { var reSrc = r.str(); var reFlags = r.str(); return new RegExp(reSrc, reFlags); }
    if (t === 7) { return BigInt(r.str()); }
    throw new Error("unknown constant tag: " + t);
  }

  function decode(bytes) {
    var r = new Reader(bytes, 0, bytes.length);
    var magic = r.raw(4);
    for (var i = 0; i < 4; i++) { if (magic[i] !== MAGIC[i]) { throw new Error("magic mismatch"); } }
    var version = r.u32();
    if (version !== FORMAT_VERSION) { throw new Error("unsupported bytecode version: " + version); }
    var featureFlags = r.u32();
    var cc = r.u32();
    var constants = [];
    for (var c = 0; c < cc; c++) { constants.push(readConstant(r)); }
    var fc = r.u32();
    var functions = [];
    for (var f = 0; f < fc; f++) {
      functions.push({
        nameIndex: r.u32(), paramCount: r.u32(), localCount: r.u32(),
        codeOffset: r.u32(), codeLength: r.u32(), flags: r.u32(), bodyOffset: r.u32()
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

  function pop(stack) { if (stack.length === 0) { throw new Error("Byteveil VM: operand stack underflow"); } return stack.pop(); }
  function isHandle(v) { return v != null && (typeof v === "function" || typeof v === "object") && v.__byteveilVM === true; }
  function isClassHandle(v) { return (typeof v === "function" || typeof v === "object") && v !== null && v.__byteveilClass === true; }
  var STRICT_RESERVED_RE = /\\b(?:implements|interface|let|package|private|protected|public|static|yield)\\b/;
  var STRICT_EVAL_ARGS_RE = /\\b(?:eval|arguments)\\s*=/;
  function checkStrictEval(code) { if (typeof code !== "string") { return; } if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) { throw new SyntaxError("Invalid or unexpected token"); } }
  function buildClass(rt, proto, ctor, superCtor, ctorEnv) {
    var C = function () {
      var instance = this instanceof C ? this : Object.create(proto);
      if (ctor !== NO_NAME) { rt.callSync(ctor, ctorEnv, instance, Array.from(arguments)); }
      else if (superCtor !== undefined) { Reflect.apply(superCtor, instance, Array.from(arguments)); }
      return instance;
    };
    Object.defineProperty(C, "prototype", { value: proto, writable: false });
    // 只有当原型上没有自有 constructor 属性时，才设置 proto.constructor = C。
    // 这匹配原生行为：类体中通过计算属性名定义的 "constructor" 方法会覆盖默认 constructor。
    if (!Object.prototype.hasOwnProperty.call(proto, "constructor")) {
      Object.defineProperty(proto, "constructor", { value: C, writable: true, configurable: true, enumerable: false });
    }
    Object.defineProperty(C, "__byteveilClass", { value: true });
    Object.defineProperty(C, "ctor", { value: ctor });
    Object.defineProperty(C, "ctorEnv", { value: ctorEnv });
    if (superCtor !== undefined) { Object.setPrototypeOf(C, superCtor); }
    Object.defineProperty(C, "superCtor", { value: superCtor });
    return C;
  }
  function callHost(fn, thisArg, args) {
    if (typeof fn !== "function") { throw new TypeError("Byteveil VM: attempt to call a non-function value"); }
    return Reflect.apply(fn, thisArg, args);
  }
  function resolveCell(frame, depth, index) {
    var env = frame.environment;
    for (var d = 0; d < depth; d++) {
      env = env ? env.parent : undefined;
      if (!env) { throw new Error("Byteveil VM: environment depth out of range: " + depth); }
    }
    var cell = env.cells[index];
    if (!cell) { throw new Error("Byteveil VM: cell index out of range: " + index); }
    return cell;
  }
  function findHandler(module, functionId, ip) {
    for (var i = 0; i < module.exceptions.length; i++) {
      var e = module.exceptions[i];
      if (e.functionId === functionId && ip >= e.start && ip < e.end) { return e; }
    }
    return undefined;
  }
  function isAsync(module, fid) {
    var fn = module.functions[fid];
    return !!fn && (fn.flags & 1) !== 0;
  }

  function isGenerator(module, fid) {
    var fn = module.functions[fid];
    return !!fn && (fn.flags & 4) !== 0;
  }

  function makeGeneratorObject(rt, fid, env, thisArg, args) {
    var fnEntry = rt.module.functions[fid];
    var bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
    var gen;
    if (bodyOffset > 0) {
      var frames = [];
      pushFrame(frames, rt.module, fid, thisArg, args, env);
      frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
      var prologueGen = run(rt, fid, args, thisArg, env, undefined, undefined, undefined, undefined, frames);
      prologueGen.next();
      frames[0].pauseAt = undefined;
      gen = run(rt, fid, args, thisArg, env, undefined, undefined, undefined, undefined, frames);
    } else {
      gen = run(rt, fid, args, thisArg, env);
    }
    var done = false;
    function step(type, value) {
      if (done) { return { value: undefined, done: true }; }
      var res;
      if (type === "throw") { res = gen.throw(value); }
      else if (type === "return") { res = gen.return(value); }
      else { res = gen.next(value); }
      if (res.done) { done = true; return { value: res.value, done: true }; }
      if (res.value && res.value.type === "yield") {
        return { value: res.value.value, done: false };
      }
      return { value: res.value, done: false };
    }
    // 异步生成器：返回 async 迭代器（next/return/throw 返回 Promise，自身为
    // Symbol.asyncIterator）。支持内层 await：驱动时遇 await 标记则等待 settle 后恢复。
    if (isAsync(rt.module, fid)) {
      async function asyncStep(type, value) {
        if (done) { return { value: undefined, done: true }; }
        var res;
        if (type === "throw") { res = gen.throw(value); }
        else if (type === "return") { res = gen.return(value); }
        else { res = gen.next(value); }
        while (!res.done && !(res.value && res.value.type === "yield")) {
          var resolved = await res.value;
          res = gen.next(resolved);
        }
        if (res.done) { done = true; return { value: res.value, done: true }; }
        return { value: res.value.value, done: false };
      }
      var ait = {
        next: function (v) { return asyncStep("next", v); },
        "return": function (v) { return asyncStep("return", v); },
        "throw": function (v) { return asyncStep("throw", v); },
      };
      ait[Symbol.asyncIterator] = function () { return ait; };
      ait[Symbol.iterator] = function () { return ait; };
      return ait;
    }
    var it = {
      next: function (v) { return step("next", v); },
      "return": function (v) { return step("return", v); },
      "throw": function (v) { return step("throw", v); },
    };
    it[Symbol.iterator] = function () { return it; };
    return it;
  }

  function pushFrame(frames, module, fid, thisArg, argv, captured, home, newTarget, startOverride, endOverride) {
    var fn = module.functions[fid];
    if (!fn) { throw new Error("Byteveil VM: invalid function index " + fid); }
    var cells = new Array(fn.localCount);
    for (var i = 0; i < fn.localCount; i++) { cells[i] = { value: undefined, initialized: false }; }
    for (var j = 0; j < fn.paramCount; j++) { cells[j].value = argv[j]; cells[j].initialized = true; }
    var actualHome = typeof home === "function" ? home(thisArg) : home;
    frames.push({ reader: new Reader(module.code, fn.codeOffset + (startOverride || 0), fn.codeOffset + (endOverride || fn.codeLength)), environment: { parent: captured, cells: cells }, stack: [], thisValue: thisArg, args: argv, constructResult: undefined, functionId: fid, homeObject: actualHome, newTarget: newTarget, isArrow: (fn.flags & 8) !== 0 });
  }

  function* run(rt, functionId, args, thisValue, captured, home, newTarget, startOverride, endOverride, existingFrames) {
    var module = rt.module;
    var frames = existingFrames || [];
    if (!existingFrames) { pushFrame(frames, module, functionId, thisValue, args, captured, home, newTarget, startOverride, endOverride); }
    while (frames.length > 0) {
      var frame = frames[frames.length - 1];
      var r = frame.reader;
      // 生成器 prologue 暂停：reader 到达 pauseAt 时暂停（不弹帧）。
      if (frame.pauseAt !== undefined && r.pos >= frame.pauseAt) { return; }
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
        case 1: { var idx = r.u32(); if (idx >= module.constants.length) { throw new Error("constant index out of range"); } frame.stack.push(module.constants[idx]); break; }
        case 2: frame.stack.push(undefined); break;
        case 3: { var s3 = r.u32(); var c3 = resolveCell(frame, 0, s3); if (!c3.initialized) { throw new ReferenceError("Byteveil VM: cannot access binding before initialization"); } frame.stack.push(c3.value); break; }
        case 4: { var s4 = r.u32(); var c4 = resolveCell(frame, 0, s4); c4.value = pop(frame.stack); c4.initialized = true; break; }
        case 5: { var ni = r.u32(); var gname = module.constants[ni]; if (typeof gname !== "string") { throw new Error("invalid global name index"); } if (rt.nameToFunc && Object.prototype.hasOwnProperty.call(rt.nameToFunc, gname)) { frame.stack.push(rt.makeFunction(rt.nameToFunc[gname])); } else { if (!(gname in rt.globals)) { throw new ReferenceError(gname + " is not defined"); } frame.stack.push(Reflect.get(rt.globals, gname)); } break; }
        case 77: { var tn = pop(frame.stack); if (rt.nameToFunc && Object.prototype.hasOwnProperty.call(rt.nameToFunc, tn)) { frame.stack.push("function"); } else { frame.stack.push((tn in rt.globals) ? typeof Reflect.get(rt.globals, tn) : "undefined"); } break; }
        case 78: { var k78 = pop(frame.stack); var h78 = pop(frame.stack); frame.stack.push(Reflect.get(Object(h78), k78, frame.thisValue)); break; }
        case 79: { var fn79 = r.u32(); var h79 = pop(frame.stack); if (h79 === rt.__byteveilDynamicHome) { h79 = function (thisArg) { return Object.getPrototypeOf(thisArg); }; } frame.stack.push(rt.makeFunction(fn79, frame.environment, h79)); break; }
        case 80: { frame.stack.push(rt.__byteveilDynamicHome); break; }
        case 81: { var v81 = pop(frame.stack); var m81 = Reflect.get(Object(v81), Symbol.iterator); frame.stack.push(Reflect.apply(m81, v81, [])); break; }
        case 82: { var it82 = pop(frame.stack); var nm82 = Reflect.get(Object(it82), "next"); frame.stack.push(Reflect.apply(nm82, it82, [])); break; }
        case 83: { var it83 = pop(frame.stack); var rm83 = Reflect.get(Object(it83), "return"); if (typeof rm83 === "function") { Reflect.apply(rm83, it83, []); } break; }
        case 6: { var k6 = pop(frame.stack); var o6 = pop(frame.stack); frame.stack.push(Reflect.get(Object(o6), k6)); break; }
        case 7: { var v7 = pop(frame.stack); var k7 = pop(frame.stack); var o7 = pop(frame.stack); if (o7 === null || o7 === undefined) { throw new TypeError("cannot set property '" + String(k7) + "' of " + o7); } Reflect.set(Object(o7), k7, v7); break; }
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
        case 20: { var argc = r.u32(); var argv = frame.stack.splice(frame.stack.length - argc, argc); var callee = pop(frame.stack); var thisArg = pop(frame.stack); if (isHandle(callee)) { if (isGenerator(module, callee.functionId)) { frame.stack.push(makeGeneratorObject(rt, callee.functionId, callee.environment, thisArg, argv)); } else if (isAsync(module, callee.functionId)) { frame.stack.push(rt.spawn(callee.functionId, argv, thisArg, callee.environment, callee.home)); } else { var fnMeta = module.functions[callee.functionId]; var isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false; var t20 = isStrict && (thisArg === globalThis || thisArg === rt.globals) ? undefined : (!isStrict && thisArg === undefined ? rt.globals : thisArg); pushFrame(frames, module, callee.functionId, t20, argv, callee.environment, callee.home); } } else { var fnMeta20 = module.functions[frame.functionId]; var isStrict20 = fnMeta20 ? (fnMeta20.flags & 2) !== 0 : false; if (isStrict20 && callee === rt.globals.eval && typeof argv[0] === "string") { checkStrictEval(argv[0]); } frame.stack.push(callHost(callee, thisArg, argv)); } break; }
        case 21: { var rv = frame.constructResult !== undefined ? frame.constructResult : frame.stack.pop(); frames.pop(); if (frames.length > 0) { frames[frames.length - 1].stack.push(rv); } else { return rv; } break; }
        case 22: throw pop(frame.stack);
        case 23: return undefined;
        case 24: { var r24 = pop(frame.stack); var l24 = pop(frame.stack); frame.stack.push(l24 % r24); break; }
        case 59: { var r59 = pop(frame.stack); var l59 = pop(frame.stack); frame.stack.push(l59 ** r59); break; }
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
        case 36: { var d36 = r.u32(); var s36 = r.u32(); var c36 = resolveCell(frame, d36, s36); if (!c36.initialized) { throw new ReferenceError("Byteveil VM: cannot access binding before initialization"); } frame.stack.push(c36.value); break; }
        case 37: { var d37 = r.u32(); var s37 = r.u32(); var c37 = resolveCell(frame, d37, s37); c37.value = pop(frame.stack); c37.initialized = true; break; }
        case 38: { var f38 = r.u32(); frame.stack.push(rt.makeFunction(f38, frame.environment)); break; }
        case 39: { var rs = r.u32(); frame.stack.push(frame.args.slice(rs)); break; }
        case 40: { var mc = r.u32(); var proto = pop(frame.stack); frame.stack.push(buildClass(rt, proto, mc, undefined, frame.environment)); break; }
        case 41: { var cc = r.u32(); var cargs = frame.stack.splice(frame.stack.length - cc, cc); var ccallee = pop(frame.stack); if (isClassHandle(ccallee)) { var inst = Object.create(ccallee.prototype); var home = Object.getPrototypeOf(ccallee.prototype); if (ccallee.ctor !== NO_NAME) { if (isAsync(module, ccallee.ctor)) { frame.stack.push(rt.spawn(ccallee.ctor, cargs, inst, ccallee.ctorEnv, home, ccallee)); } else { pushFrame(frames, module, ccallee.ctor, inst, cargs, ccallee.ctorEnv, home, ccallee); frames[frames.length - 1].constructResult = inst; } } else if (ccallee.superCtor !== undefined) { var sp = ccallee.superCtor; if (isClassHandle(sp) && sp.ctor !== NO_NAME) { var sphome = Object.getPrototypeOf(sp.prototype); rt.callSync(sp.ctor, sp.ctorEnv, inst, cargs, sphome, ccallee); } else { Reflect.apply(sp, inst, cargs); } frame.stack.push(inst); } else { frame.stack.push(inst); } } else if (typeof ccallee === "function") { frame.stack.push(Reflect.construct(ccallee, cargs)); } else { throw new TypeError("Byteveil VM: construct target is not constructible"); } break; }        case 42: { var av = pop(frame.stack); var ar = yield av; frame.stack.push(ar); break; }
        case 72: frame.stack.push(frame.newTarget); break;
        case 75: frame.stack.push(rt.importMeta); break;
        case 76: { var a76 = r.u32(); var v76 = frame.stack.splice(frame.stack.length - a76, a76); frame.stack.push(rt.importFn(v76[0], v76[1])); break; }
        case 73: { var scargc = r.u32(); var scargv = frame.stack.splice(frame.stack.length - scargc, scargc); var sccallee = pop(frame.stack); var scthis = pop(frame.stack); if (isClassHandle(sccallee) && sccallee.ctor !== NO_NAME) { var schome = Object.getPrototypeOf(sccallee.prototype); frame.stack.push(rt.callSync(sccallee.ctor, sccallee.ctorEnv, scthis, scargv, schome, frame.newTarget)); } else { frame.stack.push(callHost(sccallee, scthis, scargv)); } break; }
        case 60: frame.stack.push(+(pop(frame.stack))); break;
        case 61: { var yv = pop(frame.stack); var ys = yield { type: "yield", value: yv }; frame.stack.push(ys); break; }
        case 74: { var ydi = pop(frame.stack); var ydm = Reflect.get(Object(ydi), Symbol.iterator); if (typeof ydm !== "function") { throw new TypeError("Byteveil VM: value is not iterable"); } var ydit = Reflect.apply(ydm, ydi, []); if (ydit === null || (typeof ydit !== "object" && typeof ydit !== "function")) { throw new TypeError("Byteveil VM: iterator is not an object"); } var ydn = Reflect.get(Object(ydit), "next"); if (typeof ydn !== "function") { throw new TypeError("Byteveil VM: iterator has no next method"); } var yds = undefined; for (;;) { var ydr = Reflect.apply(ydn, ydit, [yds]); if (ydr.done) { frame.stack.push(ydr.value); break; } yds = yield { type: "yield", value: ydr.value }; } break; }
        case 62: frame.stack.push(frame.homeObject); break;
        case 63: { var f63 = r.u32(); var home63 = pop(frame.stack); if (home63 === rt.__byteveilDynamicHome) { home63 = function (thisArg) { return Object.getPrototypeOf(thisArg); }; } frame.stack.push(rt.makeMethod(f63, frame.environment, home63)); break; }
        case 64: { var o64 = pop(frame.stack); frame.stack.push(Object.getPrototypeOf(Object(o64))); break; }
        case 65: { var c65 = r.u32(); var sc65 = pop(frame.stack); var pr65 = pop(frame.stack); frame.stack.push(buildClass(rt, pr65, c65, sc65, frame.environment)); break; }
        case 66: { var p66 = r.u32(); var rec66 = pop(frame.stack); var sl66 = rt.privMap(p66).get(rec66); if (sl66 === undefined) { throw new TypeError("Byteveil VM: cannot read private field without an instance from the declaring class"); } var val66 = sl66[p66]; if (val66 && typeof val66 === "object" && "get" in val66 && typeof val66.get === "function") { frame.stack.push(val66.get.call(rec66)); } else { frame.stack.push(val66); } break; }
        case 67: { var p67 = r.u32(); var v67 = pop(frame.stack); var rec67 = pop(frame.stack); var m67 = rt.privMap(p67); var sl67 = m67.get(rec67); if (sl67 === undefined) { sl67 = {}; m67.set(rec67, sl67); } var cur67 = sl67[p67]; if (cur67 && typeof cur67 === "object" && "set" in cur67 && typeof cur67.set === "function") { cur67.set.call(rec67, v67); } else { sl67[p67] = v67; } break; }
        case 68: { var p68 = r.u32(); frame.stack.push(rt.privStatic[p68]); break; }
        case 69: { var p69 = r.u32(); rt.privStatic[p69] = pop(frame.stack); break; }
        case 43: { var i43 = r.u32(); var l43 = pop(frame.stack); frame.stack.push(l43 + module.constants[i43]); break; }
        case 44: { var i44 = r.u32(); var l44 = pop(frame.stack); frame.stack.push(l44 - module.constants[i44]); break; }
        case 45: { var i45 = r.u32(); var l45 = pop(frame.stack); frame.stack.push(l45 * module.constants[i45]); break; }
        case 46: { var i46 = r.u32(); var l46 = pop(frame.stack); frame.stack.push(l46 / module.constants[i46]); break; }
        case 47: { var i47 = r.u32(); var l47 = pop(frame.stack); frame.stack.push(l47 % module.constants[i47]); break; }
        case 48: { var r48 = pop(frame.stack); var l48 = pop(frame.stack); frame.stack.push(l48 & r48); break; }
        case 49: { var r49 = pop(frame.stack); var l49 = pop(frame.stack); frame.stack.push(l49 | r49); break; }
        case 50: { var r50 = pop(frame.stack); var l50 = pop(frame.stack); frame.stack.push(l50 ^ r50); break; }
        case 51: { var r51 = pop(frame.stack); var l51 = pop(frame.stack); frame.stack.push(l51 << r51); break; }
        case 52: { var r52 = pop(frame.stack); var l52 = pop(frame.stack); frame.stack.push(l52 >> r52); break; }
        case 53: { var r53 = pop(frame.stack); var l53 = pop(frame.stack); frame.stack.push(l53 >>> r53); break; }
        case 54: frame.stack.push(~pop(frame.stack)); break;
        case 55: { var r55 = pop(frame.stack); var l55 = pop(frame.stack); frame.stack.push(l55 instanceof r55); break; }
        case 56: { var r56 = pop(frame.stack); var l56 = pop(frame.stack); frame.stack.push(l56 in r56); break; }
        case 57: { var k57 = pop(frame.stack); var o57 = pop(frame.stack); frame.stack.push(Reflect.deleteProperty(o57, k57)); break; }
        case 70: { var isAsync70 = r.u32() === 1; var res70 = pop(frame.stack); if (res70 === null || res70 === undefined) { frame.stack.push(null); break; } var dispKey70 = isAsync70 ? Symbol.asyncDispose : Symbol.dispose; var disp70 = res70[dispKey70]; if (!isHandle(disp70) && typeof disp70 !== "function") { throw new TypeError("Byteveil VM: resource has no " + (isAsync70 ? "Symbol.asyncDispose" : "Symbol.dispose") + " method"); } frame.stack.push(disp70); break; }
        case 71: { var isAsync71 = r.u32() === 1; var disp71 = pop(frame.stack); var rec71 = pop(frame.stack); var dres71; if (isHandle(disp71)) { dres71 = rt.callSync(disp71.functionId, disp71.environment, rec71, []); } else if (typeof disp71 === "function") { dres71 = disp71.call(rec71); } else { break; } if (isAsync71) { yield dres71; } break; }
        case 58: { var ai = frames.length - 1; while (ai > 0 && frames[ai].isArrow) { ai--; } var af = frames[ai]; if (!af.argumentsObject) af.argumentsObject = Array.from(af.args); frame.stack.push(af.argumentsObject); break; }
        default: throw new Error("invalid opcode: " + op);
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

  function Runtime(module, globals, importMeta, importFn) {
    this.module = module;
    this.globals = globals || (typeof globalThis !== "undefined" ? globalThis : {});
    this.importMeta = importMeta || {};
    this.importFn = importFn || function () { throw new Error("Byteveil VM: dynamic import is not configured"); };
    this.tasks = [];
    this.nameToFunc = {};
    this.privMaps = [];
    this.privStatic = [];
    // 用于对象字面量访问器中 super 的动态 home 解析。
    this.__byteveilDynamicHome = Symbol("byteveil.dynamic.home");
    for (var i = 0; i < module.functions.length; i++) {
      var fn = module.functions[i];
      if (fn.nameIndex !== NO_NAME) {
        var nm = module.constants[fn.nameIndex];
        if (typeof nm === "string" && !(nm in this.nameToFunc)) { this.nameToFunc[nm] = i; }
      }
    }
  }
  Runtime.prototype.privMap = function (pid) {
    var m = this.privMaps[pid];
    if (!m) { m = new WeakMap(); this.privMaps[pid] = m; }
    return m;
  };
  Runtime.prototype.spawn = function (fid, argv, thisArg, captured, home, newTarget) {
    var self = this;
    var resolve, reject;
    var promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
    var fnEntry = this.module.functions[fid];
    var bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
    var gen;
    if (bodyOffset > 0) {
      var frames = [];
      pushFrame(frames, this.module, fid, thisArg, argv, captured, home, newTarget);
      frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
      var prologueGen = run(this, fid, argv, thisArg, captured, home, newTarget, undefined, undefined, frames);
      prologueGen.next();
      frames[0].pauseAt = undefined;
      gen = run(this, fid, argv, thisArg, captured, home, newTarget, undefined, undefined, frames);
    } else {
      gen = run(this, fid, argv, thisArg, captured, home, newTarget);
    }
    this.tasks.push({ gen: gen, done: false, waiting: false, hasResume: false, resumeIsError: false, resumeValue: undefined, resumeError: undefined, resolve: resolve, reject: reject });
    return promise;
  };
  Runtime.prototype.makeMethod = function (fid, env, home) {
    var handle = { __byteveilVM: true, functionId: fid, environment: env, home: home, __byteveilMethod: true };
    return handle;
  };
  Runtime.prototype.makeFunction = function (fid, env, home) {
    var rt = this;
    var meta = this.module.functions[fid];
    var strict = meta ? (meta.flags & 2) !== 0 : false;
    var fn = function () { var t = this; if (!strict && t === undefined) { t = rt.globals; } return rt.callSync(fid, env, t, arguments, home, new.target); };
    var nm = meta && meta.nameIndex !== NO_NAME ? String(this.module.constants[meta.nameIndex]) : "";
    Object.defineProperty(fn, "length", { value: meta ? meta.paramCount : 0, configurable: true });
    Object.defineProperty(fn, "name", { value: nm, configurable: true });
    if (strict) {
      var poison = function () { throw new TypeError("'arguments' / 'caller' are not accessible"); };
      Object.defineProperty(fn, "arguments", { get: poison, configurable: true });
      Object.defineProperty(fn, "caller", { get: poison, configurable: true });
    }
    fn.__byteveilVM = true; fn.functionId = fid; fn.environment = env;
    fn.__functionId = fid; fn.__environment = env;
    return fn;
  };
  Runtime.prototype.callSync = function (fid, env, thisArg, args, home, newTarget) {
    var meta = this.module.functions[fid];
    var strict = meta ? (meta.flags & 2) !== 0 : false;
    if (strict && (thisArg === globalThis || thisArg === this.globals)) { thisArg = undefined; }
    else if (!strict && thisArg === undefined) { thisArg = this.globals; }
    if (isAsync(this.module, fid)) { return this.spawn(fid, Array.from(args), thisArg, env, home, newTarget); }
    var gen = run(this, fid, Array.from(args), thisArg, env, home, newTarget);
    var step = gen.next();
    while (!step.done) { step = gen.next(); }
    return step.value;
  };
  Runtime.prototype.drive = async function () {
    for (;;) {
      for (var i = 0; i < this.tasks.length; i++) {
        var task = this.tasks[i];
        if (task.done || task.waiting) { continue; }
        var step;
        try {
          if (task.hasResume) {
            task.hasResume = false;
            step = task.resumeIsError ? task.gen.throw(task.resumeError) : task.gen.next(task.resumeValue);
          } else {
            step = task.gen.next();
          }
        } catch (err) { task.done = true; task.reject(err); continue; }
        if (step.done) { task.done = true; task.resolve(step.value); continue; }
        task.waiting = true;
        Promise.resolve(step.value).then(function (value) {
          task.waiting = false; task.resumeIsError = false; task.resumeValue = value; task.hasResume = true;
        }, function (err) {
          task.waiting = false; task.resumeIsError = true; task.resumeError = err; task.hasResume = true;
        });
      }
      var allDone = true;
      for (var k = 0; k < this.tasks.length; k++) { if (!this.tasks[k].done) { allDone = false; break; } }
      if (allDone) { return; }
      await new Promise(function (r) { setTimeout(r, 0); });
    }
  };

  return {
    create: function (b64, globals, importMeta, importFn) {
      var m = decodeBase64(b64);
      var rt = new Runtime(m, globals, importMeta, importFn);
      return {
        call: function (fid, argv, thisArg) {
          var args = argv || [];
          if (isGenerator(m, fid)) {
            return makeGeneratorObject(rt, fid, undefined, thisArg, args);
          }
          if (isAsync(m, fid)) {
            var p = rt.spawn(fid, args, thisArg);
            rt.drive();
            return p;
          }
          var gen = run(rt, fid, args, thisArg);
          var step = gen.next();
          while (!step.done) { throw new Error("Byteveil VM: synchronous function suspended unexpectedly"); }
          return step.value;
        }
      };
    }
  };
})();`;

/** 把模板中的逻辑 `case N:` 替换为物理编号（启用 Opcode 随机化）。 */
function applyOpcodeMap(source: string, map: OpcodeMap): string {
  return source.replace(/case (\d+):/g, (match, n: string) => {
    const physical = map.logicalToPhysical[Number(n)];
    return physical === undefined ? match : `case ${physical}:`;
  });
}

/** 用 `case N: break;` 替换未使用的 case 块（Runtime Feature 裁剪）。 */
function trimRuntimeCases(source: string, used: Set<number>): string {
  const marker = "switch (op) {";
  const start = source.indexOf(marker);
  if (start < 0) return source;
  const regionStart = start + marker.length;

  // 花括号配对，定位 switch 的结束。
  let depth = 1;
  let i = regionStart;
  for (; i < source.length && depth > 0; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  const regionEnd = i - 1; // 指向 switch 的闭合 }
  const region = source.slice(regionStart, regionEnd);

  const caseRe = /case (\d+):/g;
  const cases: { n: number; start: number; label: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = caseRe.exec(region))) {
    cases.push({ n: Number(m[1]), start: m.index, label: m[0] });
  }
  const defaultIdx = region.indexOf("default:");

  let out = "";
  for (let k = 0; k < cases.length; k++) {
    const c = cases[k]!;
    const segEnd =
      k + 1 < cases.length
        ? cases[k + 1]!.start
        : defaultIdx >= 0
          ? defaultIdx
          : region.length;
    const segment = region.slice(c.start, segEnd);
    out += used.has(c.n) ? segment : `${c.label} break; `;
  }
  if (defaultIdx >= 0) out += region.slice(defaultIdx);

  return source.slice(0, regionStart) + out + source.slice(regionEnd);
}

/** 生成“运行时 + 实例”源码，实例绑定到给定字节码（base64）与可选配置。 */
export function generateRuntime(
  base64: string,
  globalsInit = "",
  map?: OpcodeMap,
  usedOpcodes?: Set<number>,
): string {
  let source = RUNTIME_SOURCE;
  if (usedOpcodes) source = trimRuntimeCases(source, usedOpcodes);
  if (map) source = applyOpcodeMap(source, map);
  return `${source}\n${globalsInit}\nvar __byteveil = ByteveilRuntime.create(${JSON.stringify(base64)}, typeof __bv_globals !== "undefined" ? __bv_globals : undefined, typeof __bv_import_meta !== "undefined" ? __bv_import_meta : undefined, typeof __bv_import_fn !== "undefined" ? __bv_import_fn : undefined);\n`;
}
