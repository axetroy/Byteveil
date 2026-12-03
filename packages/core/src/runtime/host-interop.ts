/**
 * 宿主互操作层。
 *
 * VM 不重新实现 DOM / Console / Node API 等宿主能力，而是按规则读写宿主对象。
 * 优先使用 Reflect 以保留 JavaScript 的接收者与属性语义（例如 `obj.method()`
 * 中的 this 必须是 obj）。
 */

/** 从宿主全局对象读取标识符。 */
export function getGlobal(globalObject: object, name: string): unknown {
  return Reflect.get(globalObject, name);
}

/** 读取属性，保留宿主对象的 getter 语义（对原始值自动装箱）。 */
export function getProperty(object: unknown, key: unknown): unknown {
  if (object === null || object === undefined) {
    throw new TypeError(
      `Byteveil VM: cannot read property of ${String(object)}`,
    );
  }
  return Reflect.get(Object(object), key as PropertyKey);
}

/** 设置属性，返回是否成功（与 Reflect.set 一致，对原始值自动装箱）。 */
export function setProperty(
  object: unknown,
  key: unknown,
  value: unknown,
): boolean {
  if (object === null || object === undefined) {
    throw new TypeError(
      `Byteveil VM: cannot set property of ${String(object)}`,
    );
  }
  return Reflect.set(Object(object), key as PropertyKey, value);
}

/** 以指定 thisArg 调用宿主函数。 */
export function callHost(
  fn: unknown,
  thisArg: unknown,
  args: unknown[],
): unknown {
  if (typeof fn !== "function") {
    throw new TypeError("Byteveil VM: attempt to call a non-function value");
  }
  return Reflect.apply(fn, thisArg, args);
}
