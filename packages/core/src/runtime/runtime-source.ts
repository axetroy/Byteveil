/* eslint-disable */
// @ts-nocheck
/**
 * 唯一自包含 VM 运行时。
 *
 * 以真实函数编写（而非模板字符串），tsc 类型检查时整体跳过（@ts-nocheck），
 * 构建产物通过 Function.prototype.toString() 物化为可嵌入的源码字符串。
 * 因此正则等高转义代码无需再双重转义。
 */
function byteveilRuntimeFactory() {
  var ByteveilRuntime = (function () {
    var MAGIC = [66, 86, 66, 67];
    var FORMAT_VERSION = 4;
    var NO_NAME = 4294967295;

    function Reader(bytes, start, end) {
      this.bytes = bytes;
      this.start = start;
      this.end = end;
      this.pos = start;
      this.view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
    }
    Reader.prototype.remaining = function () {
      return this.end - this.pos;
    };
    Reader.prototype.ensure = function (n) {
      if (n < 0 || this.pos + n > this.end) {
        throw new Error("bytecode truncated");
      }
    };
    Reader.prototype.u8 = function () {
      this.ensure(1);
      return this.view.getUint8(this.pos++);
    };
    Reader.prototype.u32 = function () {
      this.ensure(4);
      var v = this.view.getUint32(this.pos, true);
      this.pos += 4;
      return v;
    };
    Reader.prototype.f64 = function () {
      this.ensure(8);
      var v = this.view.getFloat64(this.pos, true);
      this.pos += 8;
      return v;
    };
    Reader.prototype.raw = function (n) {
      this.ensure(n);
      var out = this.bytes.subarray(this.pos, this.pos + n);
      this.pos += n;
      return out;
    };
    Reader.prototype.str = function () {
      var n = this.u32();
      this.ensure(n * 2);
      var out = "";
      for (var i = 0; i < n; i++) {
        out += String.fromCharCode(
          this.bytes[this.pos] | (this.bytes[this.pos + 1] << 8),
        );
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
      if (t === 6) {
        var reSrc = r.str();
        var reFlags = r.str();
        return new RegExp(reSrc, reFlags);
      }
      if (t === 7) {
        return BigInt(r.str());
      }
      throw new Error("unknown constant tag: " + t);
    }

    function decode(bytes) {
      var r = new Reader(bytes, 0, bytes.length);
      var magic = r.raw(4);
      for (var i = 0; i < 4; i++) {
        if (magic[i] !== MAGIC[i]) {
          throw new Error("magic mismatch");
        }
      }
      var version = r.u32();
      if (version !== FORMAT_VERSION) {
        throw new Error("unsupported bytecode version: " + version);
      }
      var featureFlags = r.u32();
      var cc = r.u32();
      var constants = [];
      for (var c = 0; c < cc; c++) {
        constants.push(readConstant(r));
      }
      var fc = r.u32();
      var functions = [];
      for (var f = 0; f < fc; f++) {
        functions.push({
          nameIndex: r.u32(),
          paramCount: r.u32(),
          length: r.u32(),
          localCount: r.u32(),
          codeOffset: r.u32(),
          codeLength: r.u32(),
          flags: r.u32(),
          bodyOffset: r.u32(),
        });
      }
      var ec = r.u32();
      var exceptions = [];
      for (var e = 0; e < ec; e++) {
        exceptions.push({
          functionId: r.u32(),
          start: r.u32(),
          end: r.u32(),
          handler: r.u32(),
        });
      }
      var code = r.raw(r.remaining());
      return {
        version: version,
        featureFlags: featureFlags,
        constants: constants,
        functions: functions,
        exceptions: exceptions,
        code: code,
      };
    }

    function decodeBase64(b64) {
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return decode(bytes);
    }

    function pop(stack) {
      if (stack.length === 0) {
        throw new Error("Byteveil VM: operand stack underflow");
      }
      return stack.pop();
    }
    // 内部复制实参：不能用 Array.from —— 它会读取元素的 Symbol.iterator，
    // 用户覆盖 Array.prototype[Symbol.iterator] 时会把 VM 自身拖入递归。
    function copyArgs(source) {
      var out = [];
      if (source != null) {
        var n = source.length >>> 0;
        for (var i = 0; i < n; i++) {
          out.push(source[i]);
        }
      }
      return out;
    }
    // 按 ToPropertyKey 转换：Symbol 保留，其余交给宿主 defineProperty 做
    // ToPrimitive(hint string) 与字符串化，完整保留规范抛错语义。
    function toPropertyKey(value) {
      if (typeof value === "symbol") {
        return value;
      }
      return Reflect.ownKeys(Object.defineProperty({}, value, { value: 0 }))[0];
    }
    function isHandle(v) {
      return (
        v != null &&
        (typeof v === "function" || typeof v === "object") &&
        v.__byteveilVM === true
      );
    }
    // 私有品牌映射：对象（实例 / 类句柄）→ 品牌列表。
    var brands = new WeakMap();
    function hasBrand(target, brand) {
      if (
        target === null ||
        (typeof target !== "object" && typeof target !== "function")
      ) {
        return false;
      }
      if (brand === undefined) {
        return true;
      }
      var list = brands.get(target);
      return !!list && list.indexOf(brand) !== -1;
    }
    function addBrand(target, brand) {
      if (
        target === null ||
        brand === undefined ||
        (typeof target !== "object" && typeof target !== "function")
      ) {
        return;
      }
      var list = brands.get(target);
      if (!list) {
        brands.set(target, [brand]);
      } else if (list.indexOf(brand) === -1) {
        list.push(brand);
      } else {
        throw new TypeError(
          "Byteveil VM: private method or accessor already installed",
        );
      }
    }
    function isClassHandle(v) {
      return (
        (typeof v === "function" || typeof v === "object") &&
        v !== null &&
        v.__byteveilClass === true
      );
    }
    var STRICT_RESERVED_RE =
      /\b(?:implements|interface|let|package|private|protected|public|static|yield)\b/;
    var STRICT_EVAL_ARGS_RE = /\b(?:eval|arguments)\s*=/;
    function checkStrictEval(code) {
      if (typeof code !== "string") {
        return;
      }
      if (STRICT_RESERVED_RE.test(code) || STRICT_EVAL_ARGS_RE.test(code)) {
        throw new SyntaxError("Invalid or unexpected token");
      }
    }
    function buildClass(rt, proto, ctor, superCtor, ctorEnv, brand) {
      var C = function () {
        // 类构造器禁止作为普通函数调用（不带 new），与原生 class 行为一致。
        if (new.target === undefined) {
          throw new TypeError(
            "Class constructor cannot be invoked without 'new'",
          );
        }
        // 以 new.target 构造实例：派生类 super() 时保持原型链与 new.target 传播。
        var newTarget = new.target || C;
        if (ctor !== NO_NAME) {
          var instance = this instanceof C ? this : Object.create(proto);
          var result = rt.callSync(
            ctor,
            ctorEnv,
            instance,
            copyArgs(arguments),
            Object.getPrototypeOf(proto),
            newTarget,
            brand,
          );
          return (typeof result === "object" && result !== null) ||
            typeof result === "function"
            ? result
            : instance;
        }
        if (superCtor !== undefined) {
          var result = Reflect.construct(
            superCtor,
            copyArgs(arguments),
            newTarget,
          );
          addBrand(result, brand);
          return result;
        }
        var instance = this instanceof C ? this : Object.create(proto);
        addBrand(instance, brand);
        return instance;
      };
      Object.defineProperty(C, "prototype", { value: proto, writable: false });
      // 当原型上没有自有 constructor 属性，或只有预置的 undefined 占位时才设置
      // proto.constructor = C。这匹配原生行为，且属性顺序保持 constructor 在首位。
      var ctorDesc = Object.getOwnPropertyDescriptor(proto, "constructor");
      if (ctorDesc === undefined || ctorDesc.value === undefined) {
        Object.defineProperty(proto, "constructor", {
          value: C,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      }
      Object.defineProperty(C, "__byteveilClass", { value: true });
      Object.defineProperty(C, "ctor", { value: ctor });
      Object.defineProperty(C, "ctorEnv", { value: ctorEnv });
      if (superCtor !== undefined && superCtor !== null) {
        Object.setPrototypeOf(C, superCtor);
      }
      Object.defineProperty(C, "superCtor", { value: superCtor });
      // 静态私有方法品牌：类句柄以自身为品牌。
      addBrand(C, C);
      return C;
    }
    function callHost(fn, thisArg, args) {
      if (typeof fn !== "function") {
        throw new TypeError(
          "Byteveil VM: attempt to call a non-function value",
        );
      }
      return Reflect.apply(fn, thisArg, args);
    }
    function resolveCell(frame, depth, index) {
      var env = frame.environment;
      for (var d = 0; d < depth; d++) {
        env = env ? env.parent : undefined;
        if (!env) {
          throw new Error(
            "Byteveil VM: environment depth out of range: " + depth,
          );
        }
      }
      var cell = env.cells[index];
      if (!cell) {
        throw new Error("Byteveil VM: cell index out of range: " + index);
      }
      return cell;
    }
    function findHandler(module, functionId, ip) {
      for (var i = 0; i < module.exceptions.length; i++) {
        var e = module.exceptions[i];
        if (e.functionId === functionId && ip >= e.start && ip < e.end) {
          return e;
        }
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

    function makeGeneratorObject(rt, fid, env, thisArg, args, brand) {
      var fnEntry = rt.module.functions[fid];
      var bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
      var gen;
      if (bodyOffset > 0) {
        var frames = [];
        pushFrame(
          frames,
          rt.module,
          fid,
          thisArg,
          args,
          env,
          undefined,
          undefined,
          undefined,
          undefined,
          brand,
        );
        frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
        var prologueGen = run(
          rt,
          fid,
          args,
          thisArg,
          env,
          undefined,
          undefined,
          undefined,
          undefined,
          frames,
          brand,
        );
        prologueGen.next();
        frames[0].pauseAt = undefined;
        gen = run(
          rt,
          fid,
          args,
          thisArg,
          env,
          undefined,
          undefined,
          undefined,
          undefined,
          frames,
          brand,
        );
      } else {
        gen = run(
          rt,
          fid,
          args,
          thisArg,
          env,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          brand,
        );
      }
      var done = false;
      function step(type, value) {
        if (done) {
          return { value: undefined, done: true };
        }
        var res;
        if (type === "throw") {
          res = gen.throw(value);
        } else if (type === "return") {
          res = gen.return(value);
        } else {
          res = gen.next(value);
        }
        if (res.done) {
          done = true;
          return { value: res.value, done: true };
        }
        if (res.value && res.value.type === "yield") {
          return { value: res.value.value, done: false };
        }
        return { value: res.value, done: false };
      }
      // 异步生成器：返回 async 迭代器（next/return/throw 返回 Promise，自身为
      // Symbol.asyncIterator）。支持内层 await：驱动时遇 await 标记则等待 settle 后恢复。
      if (isAsync(rt.module, fid)) {
        async function asyncStep(type, value) {
          if (done) {
            return { value: undefined, done: true };
          }
          var res;
          if (type === "throw") {
            res = gen.throw(value);
          } else if (type === "return") {
            res = gen.return(value);
          } else {
            res = gen.next(value);
          }
          while (!res.done && !(res.value && res.value.type === "yield")) {
            var resolved = await res.value;
            res = gen.next(resolved);
          }
          if (res.done) {
            done = true;
            return { value: res.value, done: true };
          }
          return { value: res.value.value, done: false };
        }
        var ait = {
          next: function (v) {
            return asyncStep("next", v);
          },
          return: function (v) {
            return asyncStep("return", v);
          },
          throw: function (v) {
            return asyncStep("throw", v);
          },
        };
        ait[Symbol.asyncIterator] = function () {
          return ait;
        };
        ait[Symbol.iterator] = function () {
          return ait;
        };
        return ait;
      }
      var it = {
        next: function (v) {
          return step("next", v);
        },
        return: function (v) {
          return step("return", v);
        },
        throw: function (v) {
          return step("throw", v);
        },
      };
      it[Symbol.iterator] = function () {
        return it;
      };
      return it;
    }

    function pushFrame(
      frames,
      module,
      fid,
      thisArg,
      argv,
      captured,
      home,
      newTarget,
      startOverride,
      endOverride,
      brand,
    ) {
      var fn = module.functions[fid];
      if (!fn) {
        throw new Error("Byteveil VM: invalid function index " + fid);
      }
      var cells = new Array(fn.localCount);
      for (var i = 0; i < fn.localCount; i++) {
        cells[i] = { value: undefined, initialized: false };
      }
      for (var j = 0; j < fn.paramCount; j++) {
        cells[j].value = argv[j];
        cells[j].initialized = true;
      }
      var actualHome =
        typeof home === "function" && home.__byteveilDynamicHome === true
          ? home(thisArg)
          : home;
      frames.push({
        reader: new Reader(
          module.code,
          fn.codeOffset + (startOverride || 0),
          fn.codeOffset + (endOverride || fn.codeLength),
        ),
        environment: { parent: captured, cells: cells },
        stack: [],
        thisValue: thisArg,
        args: argv,
        constructResult: undefined,
        functionId: fid,
        homeObject: actualHome,
        newTarget: newTarget,
        isArrow: (fn.flags & 8) !== 0,
        derived: (fn.flags & 16) !== 0,
        strict: (fn.flags & 2) !== 0,
        brand: brand !== undefined ? brand : captured,
      });
    }

    function* run(
      rt,
      functionId,
      args,
      thisValue,
      captured,
      home,
      newTarget,
      startOverride,
      endOverride,
      existingFrames,
      brand,
    ) {
      var module = rt.module;
      var frames = existingFrames || [];
      if (!existingFrames) {
        pushFrame(
          frames,
          module,
          functionId,
          thisValue,
          args,
          captured,
          home,
          newTarget,
          startOverride,
          endOverride,
          brand,
        );
      }
      while (frames.length > 0) {
        var frame = frames[frames.length - 1];
        var r = frame.reader;
        // 生成器 prologue 暂停：reader 恰好到达 pauseAt（body 起点）时暂停。
        // 必须用精确相等而非 >=：解构参数会在 body 起点之后追加异常清理/
        // 续接块，用 >= 会在尚未执行完 prologue 时就提前暂停。
        if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {
          return;
        }
        if (r.remaining() === 0) {
          frames.pop();
          var ev =
            frame.constructResult !== undefined
              ? frame.constructResult
              : undefined;
          if (frames.length > 0) {
            frames[frames.length - 1].stack.push(ev);
          } else {
            return ev;
          }
          continue;
        }
        var op = r.u8();
        try {
          switch (op) {
            case 0:
              break;
            case 1: {
              var idx = r.u32();
              if (idx >= module.constants.length) {
                throw new Error("constant index out of range");
              }
              frame.stack.push(module.constants[idx]);
              break;
            }
            case 2:
              frame.stack.push(undefined);
              break;
            case 3: {
              var s3 = r.u32();
              var c3 = resolveCell(frame, 0, s3);
              if (!c3.initialized) {
                throw new ReferenceError(
                  "Byteveil VM: cannot access binding before initialization",
                );
              }
              frame.stack.push(c3.value);
              break;
            }
            case 4: {
              var s4 = r.u32();
              var c4 = resolveCell(frame, 0, s4);
              c4.value = pop(frame.stack);
              c4.initialized = true;
              break;
            }
            case 5: {
              var ni = r.u32();
              var gname = module.constants[ni];
              if (typeof gname !== "string") {
                throw new Error("invalid global name index");
              }
              if (
                rt.nameToFunc &&
                Object.prototype.hasOwnProperty.call(rt.nameToFunc, gname)
              ) {
                frame.stack.push(rt.makeFunction(rt.nameToFunc[gname]));
              } else {
                if (!(gname in rt.globals)) {
                  throw new ReferenceError(gname + " is not defined");
                }
                frame.stack.push(Reflect.get(rt.globals, gname));
              }
              break;
            }
            case 77: {
              var tn = pop(frame.stack);
              if (
                rt.nameToFunc &&
                Object.prototype.hasOwnProperty.call(rt.nameToFunc, tn)
              ) {
                frame.stack.push("function");
              } else {
                frame.stack.push(
                  tn in rt.globals
                    ? typeof Reflect.get(rt.globals, tn)
                    : "undefined",
                );
              }
              break;
            }
            case 78: {
              var k78 = pop(frame.stack);
              var h78 = pop(frame.stack);
              if (h78 === null || h78 === undefined) {
                throw new TypeError(
                  "Byteveil VM: cannot read super property of null",
                );
              }
              frame.stack.push(Reflect.get(Object(h78), k78, frame.thisValue));
              break;
            }
            case 79: {
              var fn79 = r.u32();
              var h79 = pop(frame.stack);
              if (h79 === rt.__byteveilDynamicHome) {
                h79 = function (thisArg) {
                  return Object.getPrototypeOf(thisArg);
                };
                h79.__byteveilDynamicHome = true;
              }
              frame.stack.push(rt.makeFunction(fn79, frame.environment, h79));
              break;
            }
            case 80: {
              frame.stack.push(rt.__byteveilDynamicHome);
              break;
            }
            case 81: {
              var v81 = pop(frame.stack);
              var m81 = Reflect.get(Object(v81), Symbol.iterator);
              frame.stack.push(Reflect.apply(m81, v81, []));
              break;
            }
            case 82: {
              var it82 = pop(frame.stack);
              var nm82 = Reflect.get(Object(it82), "next");
              frame.stack.push(Reflect.apply(nm82, it82, []));
              break;
            }
            case 83: {
              var it83 = pop(frame.stack);
              var rm83 = Reflect.get(Object(it83), "return");
              if (rm83 === undefined || rm83 === null) {
                break;
              }
              if (typeof rm83 !== "function") {
                throw new TypeError(
                  "Byteveil VM: iterator return method is not callable",
                );
              }
              var rr83 = Reflect.apply(rm83, it83, []);
              if (
                rr83 === null ||
                (typeof rr83 !== "object" && typeof rr83 !== "function")
              ) {
                throw new TypeError(
                  "Byteveil VM: iterator return method did not return an object",
                );
              }
              break;
            }
            case 87: {
              var it87 = pop(frame.stack);
              try {
                var rm87 = Reflect.get(Object(it87), "return");
                if (
                  rm87 !== undefined &&
                  rm87 !== null &&
                  typeof rm87 === "function"
                ) {
                  Reflect.apply(rm87, it87, []);
                }
              } catch (e87) {}
              break;
            }
            case 88:
              frame.stack.push(toPropertyKey(pop(frame.stack)));
              break;
            case 89: {
              var v89 = pop(frame.stack);
              var k89 = pop(frame.stack);
              var o89 = pop(frame.stack);
              Object.defineProperty(Object(o89), k89, {
                value: v89,
                writable: true,
                enumerable: true,
                configurable: true,
              });
              break;
            }
            case 90: {
              var b91 = pop(frame.stack);
              var h91 = frame.stack[frame.stack.length - 1];
              h91.brand = b91;
              break;
            }
            case 91: {
              addBrand(frame.thisValue, frame.brand);
              break;
            }
            case 92: {
              var st93 = r.u32() === 1;
              var r93 = pop(frame.stack);
              var bd93 = frame.brand;
              if (bd93 !== undefined) {
                var ex93 =
                  typeof bd93 === "function"
                    ? st93
                      ? bd93
                      : bd93.prototype
                    : st93
                      ? bd93.constructor
                      : bd93;
                if (!hasBrand(r93, ex93)) {
                  throw new TypeError(
                    "Byteveil VM: cannot access private member on non-instance",
                  );
                }
              }
              break;
            }
            case 84: {
              var cr84 = pop(frame.stack);
              frame.constructResult = cr84;
              if (frame.derived && frame.brand !== undefined) {
                addBrand(cr84, frame.brand);
              }
              break;
            }
            case 85: {
              var csargs = pop(frame.stack);
              var csfn = pop(frame.stack);
              frame.stack.push(
                Reflect.construct(csfn, csargs, frame.newTarget || csfn),
              );
              break;
            }
            case 6: {
              var k6 = pop(frame.stack);
              var o6 = pop(frame.stack);
              if (o6 === null || o6 === undefined) {
                throw new TypeError("cannot read property of " + o6);
              }
              frame.stack.push(Reflect.get(Object(o6), k6));
              break;
            }
            case 7: {
              var v7 = pop(frame.stack);
              var k7 = pop(frame.stack);
              var o7 = pop(frame.stack);
              if (o7 === null || o7 === undefined) {
                throw new TypeError("cannot set property of " + o7);
              }
              if (!Reflect.set(Object(o7), k7, v7) && frame.strict) {
                throw new TypeError(
                  "Cannot assign to read only property " +
                    String(k7) +
                    " of " +
                    typeof o7,
                );
              }
              break;
            }
            case 8:
              frame.stack.push(frame.stack[frame.stack.length - 1]);
              break;
            case 9:
              pop(frame.stack);
              break;
            case 10: {
              var r10 = pop(frame.stack);
              var l10 = pop(frame.stack);
              frame.stack.push(l10 + r10);
              break;
            }
            case 11: {
              var r11 = pop(frame.stack);
              var l11 = pop(frame.stack);
              frame.stack.push(l11 - r11);
              break;
            }
            case 12: {
              var r12 = pop(frame.stack);
              var l12 = pop(frame.stack);
              frame.stack.push(l12 * r12);
              break;
            }
            case 13: {
              var r13 = pop(frame.stack);
              var l13 = pop(frame.stack);
              frame.stack.push(l13 / r13);
              break;
            }
            case 14: {
              var r14 = pop(frame.stack);
              var l14 = pop(frame.stack);
              frame.stack.push(l14 === r14);
              break;
            }
            case 15: {
              var r15 = pop(frame.stack);
              var l15 = pop(frame.stack);
              frame.stack.push(l15 < r15);
              break;
            }
            case 16:
              frame.stack.push(!pop(frame.stack));
              break;
            case 17:
              frame.stack.push(-pop(frame.stack));
              break;
            case 18: {
              var t18 = r.u32();
              r.pos = t18;
              break;
            }
            case 19: {
              var t19 = r.u32();
              if (!pop(frame.stack)) {
                r.pos = t19;
              }
              break;
            }
            case 20: {
              var argc = r.u32();
              var argv = frame.stack.splice(frame.stack.length - argc, argc);
              var callee = pop(frame.stack);
              var thisArg = pop(frame.stack);
              if (isHandle(callee)) {
                if (isGenerator(module, callee.functionId)) {
                  frame.stack.push(
                    makeGeneratorObject(
                      rt,
                      callee.functionId,
                      callee.environment,
                      thisArg,
                      argv,
                      callee.brand,
                    ),
                  );
                } else if (isAsync(module, callee.functionId)) {
                  frame.stack.push(
                    rt.spawn(
                      callee.functionId,
                      argv,
                      thisArg,
                      callee.environment,
                      callee.home,
                      undefined,
                      callee.brand,
                    ),
                  );
                } else {
                  var fnMeta = module.functions[callee.functionId];
                  var isStrict = fnMeta ? (fnMeta.flags & 2) !== 0 : false;
                  var t20 =
                    isStrict &&
                    (thisArg === globalThis || thisArg === rt.globals)
                      ? undefined
                      : !isStrict && thisArg === undefined
                        ? rt.globals
                        : thisArg;
                  pushFrame(
                    frames,
                    module,
                    callee.functionId,
                    t20,
                    argv,
                    callee.environment,
                    callee.home,
                    undefined,
                    undefined,
                    undefined,
                    callee.brand,
                  );
                }
              } else {
                var fnMeta20 = module.functions[frame.functionId];
                var isStrict20 = fnMeta20 ? (fnMeta20.flags & 2) !== 0 : false;
                if (
                  isStrict20 &&
                  callee === rt.globals.eval &&
                  typeof argv[0] === "string"
                ) {
                  checkStrictEval(argv[0]);
                }
                frame.stack.push(callHost(callee, thisArg, argv));
              }
              break;
            }
            case 21: {
              var rv;
              if (frame.derived) {
                var exp =
                  frame.stack.length > 0 ? frame.stack.pop() : undefined;
                if (exp === undefined) {
                  if (frame.constructResult === undefined) {
                    throw new ReferenceError(
                      "Byteveil VM: must call super() before returning from a derived constructor",
                    );
                  }
                  rv = frame.constructResult;
                } else if (
                  exp === null ||
                  (typeof exp !== "object" && typeof exp !== "function")
                ) {
                  throw new TypeError(
                    "Byteveil VM: derived constructor may only return an object or undefined",
                  );
                } else {
                  rv = exp;
                }
              } else {
                rv =
                  frame.constructResult !== undefined
                    ? frame.constructResult
                    : frame.stack.pop();
              }
              frames.pop();
              if (frames.length > 0) {
                frames[frames.length - 1].stack.push(rv);
              } else {
                return rv;
              }
              break;
            }
            case 22:
              throw pop(frame.stack);
            case 23:
              return undefined;
            case 24: {
              var r24 = pop(frame.stack);
              var l24 = pop(frame.stack);
              frame.stack.push(l24 % r24);
              break;
            }
            case 59: {
              var r59 = pop(frame.stack);
              var l59 = pop(frame.stack);
              frame.stack.push(l59 ** r59);
              break;
            }
            case 25: {
              var r25 = pop(frame.stack);
              var l25 = pop(frame.stack);
              frame.stack.push(l25 !== r25);
              break;
            }
            case 26: {
              var r26 = pop(frame.stack);
              var l26 = pop(frame.stack);
              frame.stack.push(l26 == r26);
              break;
            }
            case 27: {
              var r27 = pop(frame.stack);
              var l27 = pop(frame.stack);
              frame.stack.push(l27 != r27);
              break;
            }
            case 28: {
              var r28 = pop(frame.stack);
              var l28 = pop(frame.stack);
              frame.stack.push(l28 > r28);
              break;
            }
            case 29: {
              var r29 = pop(frame.stack);
              var l29 = pop(frame.stack);
              frame.stack.push(l29 <= r29);
              break;
            }
            case 30: {
              var r30 = pop(frame.stack);
              var l30 = pop(frame.stack);
              frame.stack.push(l30 >= r30);
              break;
            }
            case 31:
              frame.stack.push(frame.thisValue);
              break;
            case 32:
              frame.stack.push({});
              break;
            case 33: {
              var alen = r.u32();
              frame.stack.push(new Array(alen));
              break;
            }
            case 34:
              frame.stack.push(typeof pop(frame.stack));
              break;
            case 35:
              pop(frame.stack);
              frame.stack.push(undefined);
              break;
            case 36: {
              var d36 = r.u32();
              var s36 = r.u32();
              var c36 = resolveCell(frame, d36, s36);
              if (!c36.initialized) {
                throw new ReferenceError(
                  "Byteveil VM: cannot access binding before initialization",
                );
              }
              frame.stack.push(c36.value);
              break;
            }
            case 37: {
              var d37 = r.u32();
              var s37 = r.u32();
              var c37 = resolveCell(frame, d37, s37);
              c37.value = pop(frame.stack);
              c37.initialized = true;
              break;
            }
            case 38: {
              var f38 = r.u32();
              var isArrow38 = (module.functions[f38].flags & 8) !== 0;
              frame.stack.push(
                rt.makeFunction(
                  f38,
                  frame.environment,
                  isArrow38 ? frame.homeObject : undefined,
                  frame.brand,
                ),
              );
              break;
            }
            case 39: {
              var rs = r.u32();
              frame.stack.push(frame.args.slice(rs));
              break;
            }
            case 40: {
              var mc = r.u32();
              var proto = pop(frame.stack);
              frame.stack.push(
                buildClass(rt, proto, mc, undefined, frame.environment, proto),
              );
              break;
            }
            case 41: {
              var cc = r.u32();
              var cargs = frame.stack.splice(frame.stack.length - cc, cc);
              var ccallee = pop(frame.stack);
              if (isClassHandle(ccallee)) {
                var inst = Object.create(ccallee.prototype);
                var home = Object.getPrototypeOf(ccallee.prototype);
                if (ccallee.ctor !== NO_NAME) {
                  if (isAsync(module, ccallee.ctor)) {
                    frame.stack.push(
                      rt.spawn(
                        ccallee.ctor,
                        cargs,
                        inst,
                        ccallee.ctorEnv,
                        home,
                        ccallee,
                        undefined,
                        ccallee.prototype,
                      ),
                    );
                  } else {
                    pushFrame(
                      frames,
                      module,
                      ccallee.ctor,
                      inst,
                      cargs,
                      ccallee.ctorEnv,
                      home,
                      ccallee,
                      undefined,
                      undefined,
                      ccallee.prototype,
                    );
                    frames[frames.length - 1].constructResult =
                      (module.functions[ccallee.ctor].flags & 16) !== 0
                        ? undefined
                        : inst;
                  }
                } else if (ccallee.superCtor !== undefined) {
                  var sp = ccallee.superCtor;
                  if (isClassHandle(sp) && sp.ctor !== NO_NAME) {
                    var sphome = Object.getPrototypeOf(sp.prototype);
                    var sres = rt.callSync(
                      sp.ctor,
                      sp.ctorEnv,
                      inst,
                      cargs,
                      sphome,
                      ccallee,
                      sp.prototype,
                    );
                    var sresObj =
                      (typeof sres === "object" && sres !== null) ||
                      typeof sres === "function"
                        ? sres
                        : inst;
                    addBrand(sresObj, ccallee.prototype);
                    frame.stack.push(sresObj);
                  } else {
                    var sres = Reflect.construct(sp, cargs, ccallee);
                    addBrand(sres, ccallee.prototype);
                    frame.stack.push(sres);
                  }
                } else {
                  addBrand(inst, ccallee.prototype);
                  frame.stack.push(inst);
                }
              } else if (typeof ccallee === "function") {
                frame.stack.push(Reflect.construct(ccallee, cargs));
              } else {
                throw new TypeError(
                  "Byteveil VM: construct target is not constructible",
                );
              }
              break;
            }
            case 42: {
              var av = pop(frame.stack);
              var ar = yield av;
              frame.stack.push(ar);
              break;
            }
            case 72:
              frame.stack.push(frame.newTarget);
              break;
            case 75:
              frame.stack.push(rt.importMeta);
              break;
            case 76: {
              var a76 = r.u32();
              var v76 = frame.stack.splice(frame.stack.length - a76, a76);
              frame.stack.push(rt.importFn(v76[0], v76[1]));
              break;
            }
            case 73: {
              var scargc = r.u32();
              var scargv = frame.stack.splice(
                frame.stack.length - scargc,
                scargc,
              );
              var sccallee = pop(frame.stack);
              var scthis = pop(frame.stack);
              if (isClassHandle(sccallee) && sccallee.ctor !== NO_NAME) {
                var schome = Object.getPrototypeOf(sccallee.prototype);
                var scmeta = module.functions[sccallee.ctor];
                pushFrame(
                  frames,
                  module,
                  sccallee.ctor,
                  scthis,
                  scargv,
                  sccallee.ctorEnv,
                  schome,
                  frame.newTarget,
                  undefined,
                  undefined,
                  sccallee.prototype,
                );
                frames[frames.length - 1].constructResult =
                  (scmeta.flags & 16) !== 0 ? undefined : scthis;
              } else if (typeof sccallee === "function") {
                var scres = Reflect.construct(
                  sccallee,
                  scargv,
                  frame.newTarget || sccallee,
                );
                frame.thisValue = scres;
                frame.constructResult = scres;
                frame.stack.push(scres);
              } else {
                frame.stack.push(callHost(sccallee, scthis, scargv));
              }
              break;
            }
            case 60:
              frame.stack.push(+pop(frame.stack));
              break;
            case 61: {
              var yv = pop(frame.stack);
              var ys = yield { type: "yield", value: yv };
              frame.stack.push(ys);
              break;
            }
            case 74: {
              var ydi = pop(frame.stack);
              var ydm = Reflect.get(Object(ydi), Symbol.iterator);
              if (typeof ydm !== "function") {
                throw new TypeError("Byteveil VM: value is not iterable");
              }
              var ydit = Reflect.apply(ydm, ydi, []);
              if (
                ydit === null ||
                (typeof ydit !== "object" && typeof ydit !== "function")
              ) {
                throw new TypeError("Byteveil VM: iterator is not an object");
              }
              var ydn = Reflect.get(Object(ydit), "next");
              if (typeof ydn !== "function") {
                throw new TypeError("Byteveil VM: iterator has no next method");
              }
              var yds = undefined;
              for (;;) {
                var ydr = Reflect.apply(ydn, ydit, [yds]);
                if (ydr.done) {
                  frame.stack.push(ydr.value);
                  break;
                }
                yds = yield { type: "yield", value: ydr.value };
              }
              break;
            }
            case 62:
              frame.stack.push(frame.homeObject);
              break;
            case 63: {
              var f63 = r.u32();
              var home63 = pop(frame.stack);
              if (home63 === rt.__byteveilDynamicHome) {
                home63 = function (thisArg) {
                  return Object.getPrototypeOf(thisArg);
                };
                home63.__byteveilDynamicHome = true;
              }
              frame.stack.push(rt.makeMethod(f63, frame.environment, home63));
              break;
            }
            case 64: {
              var o64 = pop(frame.stack);
              frame.stack.push(Object.getPrototypeOf(Object(o64)));
              break;
            }
            case 65: {
              var c65 = r.u32();
              var sc65 = pop(frame.stack);
              var pr65 = pop(frame.stack);
              frame.stack.push(
                buildClass(rt, pr65, c65, sc65, frame.environment, pr65),
              );
              break;
            }
            case 66: {
              var p66 = r.u32();
              var rec66 = pop(frame.stack);
              var sl66 = rt.privMap(p66).get(rec66);
              if (sl66 === undefined || !(p66 in sl66)) {
                throw new TypeError(
                  "Byteveil VM: cannot read private field without an instance from the declaring class",
                );
              }
              var val66 = sl66[p66];
              if (frame.brand !== undefined) {
                var ex66 =
                  typeof frame.brand === "function"
                    ? frame.brand.prototype
                    : frame.brand;
                if (!hasBrand(rec66, ex66)) {
                  throw new TypeError(
                    "Byteveil VM: cannot read private field without an instance from the declaring class",
                  );
                }
              }
              if (
                val66 &&
                typeof val66 === "object" &&
                "get" in val66 &&
                typeof val66.get === "function"
              ) {
                frame.stack.push(val66.get.call(rec66));
              } else {
                frame.stack.push(val66);
              }
              break;
            }
            case 67: {
              var p67 = r.u32();
              var v67 = pop(frame.stack);
              var rec67 = pop(frame.stack);
              var m67 = rt.privMap(p67);
              var sl67 = m67.get(rec67);
              if (sl67 === undefined || !(p67 in sl67)) {
                throw new TypeError(
                  "Byteveil VM: cannot set private field without an instance from the declaring class",
                );
              }
              if (frame.brand !== undefined) {
                var ex67 =
                  typeof frame.brand === "function"
                    ? frame.brand.prototype
                    : frame.brand;
                if (!hasBrand(rec67, ex67)) {
                  throw new TypeError(
                    "Byteveil VM: cannot set private field without an instance from the declaring class",
                  );
                }
              }
              var cur67 = sl67[p67];
              if (
                cur67 &&
                typeof cur67 === "object" &&
                "set" in cur67 &&
                typeof cur67.set === "function"
              ) {
                cur67.set.call(rec67, v67);
              } else {
                sl67[p67] = v67;
              }
              break;
            }
            case 68: {
              var p68 = r.u32();
              frame.stack.push(rt.privStatic[p68]);
              break;
            }
            case 69: {
              var p69 = r.u32();
              rt.privStatic[p69] = pop(frame.stack);
              break;
            }
            case 86: {
              var p86 = r.u32();
              var v86 = pop(frame.stack);
              var rec86 = pop(frame.stack);
              var m86 = rt.privMap(p86);
              var sl86 = m86.get(rec86);
              if (sl86 === undefined) {
                sl86 = {};
                m86.set(rec86, sl86);
              }
              sl86[p86] = v86;
              break;
            }
            case 43: {
              var i43 = r.u32();
              var l43 = pop(frame.stack);
              frame.stack.push(l43 + module.constants[i43]);
              break;
            }
            case 44: {
              var i44 = r.u32();
              var l44 = pop(frame.stack);
              frame.stack.push(l44 - module.constants[i44]);
              break;
            }
            case 45: {
              var i45 = r.u32();
              var l45 = pop(frame.stack);
              frame.stack.push(l45 * module.constants[i45]);
              break;
            }
            case 46: {
              var i46 = r.u32();
              var l46 = pop(frame.stack);
              frame.stack.push(l46 / module.constants[i46]);
              break;
            }
            case 47: {
              var i47 = r.u32();
              var l47 = pop(frame.stack);
              frame.stack.push(l47 % module.constants[i47]);
              break;
            }
            case 48: {
              var r48 = pop(frame.stack);
              var l48 = pop(frame.stack);
              frame.stack.push(l48 & r48);
              break;
            }
            case 49: {
              var r49 = pop(frame.stack);
              var l49 = pop(frame.stack);
              frame.stack.push(l49 | r49);
              break;
            }
            case 50: {
              var r50 = pop(frame.stack);
              var l50 = pop(frame.stack);
              frame.stack.push(l50 ^ r50);
              break;
            }
            case 51: {
              var r51 = pop(frame.stack);
              var l51 = pop(frame.stack);
              frame.stack.push(l51 << r51);
              break;
            }
            case 52: {
              var r52 = pop(frame.stack);
              var l52 = pop(frame.stack);
              frame.stack.push(l52 >> r52);
              break;
            }
            case 53: {
              var r53 = pop(frame.stack);
              var l53 = pop(frame.stack);
              frame.stack.push(l53 >>> r53);
              break;
            }
            case 54:
              frame.stack.push(~pop(frame.stack));
              break;
            case 55: {
              var r55 = pop(frame.stack);
              var l55 = pop(frame.stack);
              frame.stack.push(l55 instanceof r55);
              break;
            }
            case 56: {
              var r56 = pop(frame.stack);
              var l56 = pop(frame.stack);
              frame.stack.push(l56 in r56);
              break;
            }
            case 57: {
              var k57 = pop(frame.stack);
              var o57 = pop(frame.stack);
              frame.stack.push(Reflect.deleteProperty(o57, k57));
              break;
            }
            case 70: {
              var isAsync70 = r.u32() === 1;
              var res70 = pop(frame.stack);
              if (res70 === null || res70 === undefined) {
                frame.stack.push(null);
                break;
              }
              var dispKey70 = isAsync70 ? Symbol.asyncDispose : Symbol.dispose;
              var disp70 = res70[dispKey70];
              if (!isHandle(disp70) && typeof disp70 !== "function") {
                throw new TypeError(
                  "Byteveil VM: resource has no " +
                    (isAsync70 ? "Symbol.asyncDispose" : "Symbol.dispose") +
                    " method",
                );
              }
              frame.stack.push(disp70);
              break;
            }
            case 71: {
              var isAsync71 = r.u32() === 1;
              var disp71 = pop(frame.stack);
              var rec71 = pop(frame.stack);
              var dres71;
              if (isHandle(disp71)) {
                dres71 = rt.callSync(
                  disp71.functionId,
                  disp71.environment,
                  rec71,
                  [],
                );
              } else if (typeof disp71 === "function") {
                dres71 = disp71.call(rec71);
              } else {
                break;
              }
              if (isAsync71) {
                yield dres71;
              }
              break;
            }
            case 58: {
              var ai = frames.length - 1;
              while (ai > 0 && frames[ai].isArrow) {
                ai--;
              }
              var af = frames[ai];
              if (!af.argumentsObject) af.argumentsObject = copyArgs(af.args);
              frame.stack.push(af.argumentsObject);
              break;
            }
            default:
              throw new Error("invalid opcode: " + op);
          }
        } catch (err) {
          var handled = false;
          while (frames.length > 0) {
            var fr = frames[frames.length - 1];
            var entry = findHandler(module, fr.functionId, fr.reader.pos - 1);
            if (entry) {
              fr.stack.push(err);
              fr.reader.pos = entry.handler;
              handled = true;
              break;
            }
            frames.pop();
          }
          if (!handled) {
            throw err;
          }
          continue;
        }
      }
      return undefined;
    }

    function Runtime(module, globals, importMeta, importFn) {
      this.module = module;
      this.globals =
        globals || (typeof globalThis !== "undefined" ? globalThis : {});
      this.importMeta = importMeta || {};
      this.importFn =
        importFn ||
        function () {
          throw new Error("Byteveil VM: dynamic import is not configured");
        };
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
          if (typeof nm === "string" && !(nm in this.nameToFunc)) {
            this.nameToFunc[nm] = i;
          }
        }
      }
    }
    Runtime.prototype.privMap = function (pid) {
      var m = this.privMaps[pid];
      if (!m) {
        m = new WeakMap();
        this.privMaps[pid] = m;
      }
      return m;
    };
    Runtime.prototype.spawn = function (
      fid,
      argv,
      thisArg,
      captured,
      home,
      newTarget,
      brand,
    ) {
      var self = this;
      var resolve, reject;
      var promise = new Promise(function (res, rej) {
        resolve = res;
        reject = rej;
      });
      var fnEntry = this.module.functions[fid];
      var bodyOffset = fnEntry ? fnEntry.bodyOffset : 0;
      var gen;
      if (bodyOffset > 0) {
        var frames = [];
        pushFrame(
          frames,
          this.module,
          fid,
          thisArg,
          argv,
          captured,
          home,
          newTarget,
          undefined,
          undefined,
          brand,
        );
        frames[0].pauseAt = fnEntry.codeOffset + bodyOffset;
        var prologueGen = run(
          this,
          fid,
          argv,
          thisArg,
          captured,
          home,
          newTarget,
          undefined,
          undefined,
          frames,
          brand,
        );
        prologueGen.next();
        frames[0].pauseAt = undefined;
        gen = run(
          this,
          fid,
          argv,
          thisArg,
          captured,
          home,
          newTarget,
          undefined,
          undefined,
          frames,
          brand,
        );
      } else {
        gen = run(
          this,
          fid,
          argv,
          thisArg,
          captured,
          home,
          newTarget,
          undefined,
          undefined,
          undefined,
          brand,
        );
      }
      this.tasks.push({
        gen: gen,
        done: false,
        waiting: false,
        hasResume: false,
        resumeIsError: false,
        resumeValue: undefined,
        resumeError: undefined,
        resolve: resolve,
        reject: reject,
      });
      return promise;
    };
    Runtime.prototype.makeMethod = function (fid, env, home, brand) {
      // 方法句柄复用真实函数包装：保证 typeof / length / name 与原生一致，
      // 同时保留 home 供 super 解析；内部调用仍按 metadata 走帧。
      var fn = this.makeFunction(fid, env, home, brand);
      fn.__byteveilMethod = true;
      return fn;
    };
    Runtime.prototype.makeFunction = function (fid, env, home, brand) {
      var rt = this;
      var meta = this.module.functions[fid];
      var strict = meta ? (meta.flags & 2) !== 0 : false;
      // 严格函数句柄本身也由严格包装器创建（函数体内 use strict）：这样
      // caller / arguments 走 Function.prototype 的毒化访问器，既没有自有属性，
      // 直接访问时也能抛 TypeError。非严格函数保留 sloppy 包装器以归一 this。
      var fn;
      if (strict) {
        fn = function () {
          "use strict";
          return rt.callSync(
            fid,
            env,
            this,
            arguments,
            home,
            new.target,
            fn.brand !== undefined ? fn.brand : brand,
          );
        };
      } else {
        fn = function () {
          var t = this;
          if (t === undefined) {
            t = rt.globals;
          }
          return rt.callSync(
            fid,
            env,
            t,
            arguments,
            home,
            new.target,
            fn.brand !== undefined ? fn.brand : brand,
          );
        };
      }
      var nm =
        meta && meta.nameIndex !== NO_NAME
          ? String(this.module.constants[meta.nameIndex])
          : "";
      Object.defineProperty(fn, "length", {
        value: meta ? meta.length : 0,
        configurable: true,
      });
      Object.defineProperty(fn, "name", { value: nm, configurable: true });
      fn.__byteveilVM = true;
      fn.functionId = fid;
      fn.environment = env;
      fn.__functionId = fid;
      fn.__environment = env;
      // 保存 home 供内部 CALL 传播到子帧，否则类方法中的 super 解析会拿到 undefined。
      fn.home = home;
      fn.brand = brand;
      return fn;
    };
    Runtime.prototype.callSync = function (
      fid,
      env,
      thisArg,
      args,
      home,
      newTarget,
      brand,
    ) {
      var meta = this.module.functions[fid];
      var strict = meta ? (meta.flags & 2) !== 0 : false;
      if (strict && (thisArg === globalThis || thisArg === this.globals)) {
        thisArg = undefined;
      } else if (!strict && thisArg === undefined) {
        thisArg = this.globals;
      }
      if (isGenerator(this.module, fid)) {
        return makeGeneratorObject(
          this,
          fid,
          env,
          thisArg,
          copyArgs(args),
          brand,
        );
      }
      if (isAsync(this.module, fid)) {
        return this.spawn(
          fid,
          copyArgs(args),
          thisArg,
          env,
          home,
          newTarget,
          brand,
        );
      }
      var gen = run(
        this,
        fid,
        copyArgs(args),
        thisArg,
        env,
        home,
        newTarget,
        undefined,
        undefined,
        undefined,
        brand,
      );
      var step = gen.next();
      while (!step.done) {
        step = gen.next();
      }
      return step.value;
    };
    Runtime.prototype.drive = async function () {
      for (;;) {
        for (var i = 0; i < this.tasks.length; i++) {
          // 用 let 捕获每个任务：Promise 回调必须绑定到自己的 task，
          // 否则多个挂起任务会互相覆写状态（嵌套 async 会死锁）。
          let task = this.tasks[i];
          if (task.done || task.waiting) {
            continue;
          }
          var step;
          try {
            if (task.hasResume) {
              task.hasResume = false;
              step = task.resumeIsError
                ? task.gen.throw(task.resumeError)
                : task.gen.next(task.resumeValue);
            } else {
              step = task.gen.next();
            }
          } catch (err) {
            task.done = true;
            task.reject(err);
            continue;
          }
          if (step.done) {
            task.done = true;
            task.resolve(step.value);
            continue;
          }
          task.waiting = true;
          Promise.resolve(step.value).then(
            function (value) {
              task.waiting = false;
              task.resumeIsError = false;
              task.resumeValue = value;
              task.hasResume = true;
            },
            function (err) {
              task.waiting = false;
              task.resumeIsError = true;
              task.resumeError = err;
              task.hasResume = true;
            },
          );
        }
        var allDone = true;
        for (var k = 0; k < this.tasks.length; k++) {
          if (!this.tasks[k].done) {
            allDone = false;
            break;
          }
        }
        if (allDone) {
          return;
        }
        await new Promise(function (r) {
          setTimeout(r, 0);
        });
      }
    };

    return {
      create: function (input, globals, importMeta, importFn) {
        // 输入既可以是 Uint8Array（推荐，编程式 / 插件），也可以是 base64 字符串（兼容）。
        var m = typeof input === "string" ? decodeBase64(input) : decode(input);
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
            while (!step.done) {
              throw new Error(
                "Byteveil VM: synchronous function suspended unexpectedly",
              );
            }
            return step.value;
          },
        };
      },
    };
  })();
  return ByteveilRuntime;
}

/** 物化后的运行时源码：定义为 var ByteveilRuntime = (...)。 */
export const RUNTIME_SOURCE = `var ByteveilRuntime = (${byteveilRuntimeFactory.toString()})();`;
