/**
 * `arguments` 对象构造：供寄存器解释器创建严格 / 非严格 arguments 对象。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Value = any;

/** 映射参数只要求可读写的单元格形状。 */
interface ArgumentCell {
  value: Value;
}

/** 把 array-like 转成可迭代的真数组（仅在 arguments 等需要时调用）。 */
export function toIterableArgs(args: ArrayLike<unknown>): Value[] {
  return Array.prototype.slice.call(args) as Value[];
}

/** 数组索引形式的属性键（"0"、"1"…），其它键返回 undefined。 */
function toArrayIndex(prop: PropertyKey): number | undefined {
  if (typeof prop !== "string") return undefined;
  const n = Number(prop);
  if (!Number.isInteger(n) || n < 0 || n >= 4294967295) return undefined;
  if (String(n) !== prop) return undefined;
  return n;
}

/** 原生 arguments 对象工厂：借宿主函数创建真正的 arguments exotic 对象。 */
type ArgumentsFactory = (...args: Value[]) => Value;
const createSloppyArguments = new Function(
  "return arguments;",
) as ArgumentsFactory;
const createStrictArguments = new Function(
  '"use strict"; return arguments;',
) as ArgumentsFactory;

/** 非严格 arguments 的 callee 占位：真正的 caller 检测由宿主扩展决定。 */
function argumentsCalleePlaceholder(): void {}
// 运行时代码是 ES module，函数默认带严格模式的 caller 毒化访问器；
// Test262 允许实现不支持 caller 时返回 undefined，这里用自有属性覆盖。
Object.defineProperty(argumentsCalleePlaceholder, "caller", {
  value: undefined,
  writable: false,
  enumerable: false,
  configurable: true,
});

/**
 * 创建符合规范的 arguments 对象。不能用数组代替：arguments 的原型是
 * Object.prototype，索引属性必须用 DefineOwnProperty 安装，否则会触发
 * Object.prototype 上的同名 setter；strict 下 callee 还是抛错的访问器。
 */
export function makeArgumentsObject(
  args: ArrayLike<unknown>,
  strict: boolean,
  mappedCells?: ArgumentCell[],
  callee?: Value,
): Value {
  const hasMapping =
    !strict && Array.isArray(mappedCells) && mappedCells.length > 0;

  // args 来自调用方：小参数个数是真数组，更多时是裸数组，两者都只按
  // 下标与 length 读。只有需要真正的 arguments exotic 对象时才转成可迭代数组，
  // 普通对象分支只按下标读。
  let object: Value;
  if (hasMapping) {
    // 使用真正的非严格 arguments exotic 对象作为基底，保留 slice/迭代/toString
    // 等数组语义；映射索引随后通过 Proxy 转发到 VM 单元格。
    object = createSloppyArguments(...toIterableArgs(args));
  } else if (strict) {
    object = createStrictArguments(...toIterableArgs(args));
  } else {
    object = {} as Record<PropertyKey, unknown>;
    for (let i = 0; i < args.length; i++) {
      Object.defineProperty(object, String(i), {
        value: args[i],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    Object.defineProperty(object, "length", {
      value: args.length,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(object, Symbol.iterator, {
      value: Array.prototype[Symbol.iterator],
      writable: true,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(object, Symbol.toStringTag, {
      value: "Arguments",
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  if (
    (strict || hasMapping) &&
    !Object.prototype.hasOwnProperty.call(object, Symbol.toStringTag)
  ) {
    Object.defineProperty(object, Symbol.toStringTag, {
      value: "Arguments",
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  if (strict && !Object.prototype.hasOwnProperty.call(object, "callee")) {
    Object.defineProperty(object, "callee", {
      get() {
        throw new TypeError(
          "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions or the arguments objects for calls to them",
        );
      },
      set() {
        throw new TypeError(
          "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions or the arguments objects for calls to them",
        );
      },
      enumerable: false,
      configurable: false,
    });
  } else if (!strict) {
    const calleeValue = callee ?? argumentsCalleePlaceholder;
    // 仅当函数实际暴露 arguments.callee 时才为它安装 caller/arguments 自有
    // 属性，避免污染箭头函数 / 生成器 / 方法等函数对象。
    if (
      calleeValue !== null &&
      (typeof calleeValue === "object" || typeof calleeValue === "function")
    ) {
      for (const key of ["caller", "arguments"] as const) {
        if (!Object.prototype.hasOwnProperty.call(calleeValue, key)) {
          Object.defineProperty(calleeValue, key, {
            value: undefined,
            writable: false,
            enumerable: false,
            configurable: true,
          });
        }
      }
    }
    try {
      Object.defineProperty(object, "callee", {
        value: calleeValue,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    } catch {
      object.callee = calleeValue;
    }
  }

  if (!mappedCells || mappedCells.length === 0) return object;

  // 映射参数：索引属性与形参单元格双向联动，直到属性被定义为 accessor /
  // 不可写，或被删除。Proxy 目标对象保留真实的属性描述符，读取时用单元格
  // 的当前值覆盖，从而在不改写每个 STORE_LOCAL 的前提下保持同步。
  const mapping = new Map<number, ArgumentCell>();
  for (let i = 0; i < mappedCells.length; i++) mapping.set(i, mappedCells[i]!);
  return new Proxy(object, {
    get(target, prop, receiver) {
      const idx = toArrayIndex(prop);
      if (idx !== undefined) {
        const cell = mapping.get(idx);
        if (cell) return cell.value;
      }
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value) {
      const idx = toArrayIndex(prop);
      if (idx !== undefined) {
        const cell = mapping.get(idx);
        if (cell) {
          cell.value = value;
          return Reflect.set(target, prop, value);
        }
      }
      return Reflect.set(target, prop, value);
    },
    defineProperty(target, prop, desc) {
      const idx = toArrayIndex(prop);
      const cell = idx !== undefined ? mapping.get(idx) : undefined;
      // 映射属性改为不可写但未提供 value 时，规范要求把映射中的当前值
      // 写入目标属性，而不是沿用可能已过期的存储值。
      let effective = desc;
      if (cell && !("value" in desc) && desc.writable === false) {
        effective = { ...desc, value: cell.value };
      }
      if (!Reflect.defineProperty(target, prop, effective)) return false;
      if (cell && idx !== undefined) {
        if ("value" in effective) cell.value = effective.value;
        const final = Reflect.getOwnPropertyDescriptor(target, prop);
        if (
          !final ||
          "get" in final ||
          "set" in final ||
          final.writable === false
        ) {
          mapping.delete(idx);
        }
      }
      return true;
    },
    deleteProperty(target, prop) {
      const deleted = Reflect.deleteProperty(target, prop);
      const idx = toArrayIndex(prop);
      // 删除失败时映射保持不变。
      if (deleted && idx !== undefined) mapping.delete(idx);
      return deleted;
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc) return undefined;
      const idx = toArrayIndex(prop);
      if (idx !== undefined && "value" in desc) {
        const cell = mapping.get(idx);
        if (cell) return { ...desc, value: cell.value };
      }
      return desc;
    },
    has(target, prop) {
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
    getPrototypeOf(target) {
      return Reflect.getPrototypeOf(target);
    },
    setPrototypeOf(target, proto) {
      return Reflect.setPrototypeOf(target, proto);
    },
    isExtensible(target) {
      return Reflect.isExtensible(target);
    },
    preventExtensions(target) {
      return Reflect.preventExtensions(target);
    },
  });
}
