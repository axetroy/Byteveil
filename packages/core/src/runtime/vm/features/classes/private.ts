/**
 * 私有成员运行时：一次类求值的作用域（ClassScope）、私有字段槽与品牌校验。
 *
 * 规范把私有名（Private Name）当作**每次类求值**新建的 record：同一个类体求值
 * 两次（工厂里 `return class { #x }`、循环里反复建类……）得到的两个 `#x` 互不
 * 相同，`c1.f.call(c2)` 必须抛 TypeError。只用源码位置（privId）做身份时，两次
 * 求值会互相「认亲」：c2 上恰好存在同一 privId 的槽，于是错误地放行。
 *
 * 这里用 ClassScope 表示「一次类求值」，把身份判定收敛到一处：
 * - 品牌对象（实例侧原型 / 静态侧类句柄）经 WeakMap 映射到 ClassScope；
 * - ClassScope.parent 指向词法外层类的作用域 —— 正好等于私有名的可见范围，
 *   嵌套类访问外层类私有名因此仍然成立；
 * - 字段槽记下安装它的 ClassScope，读写时要求它在访问点的 scope 链上。
 *
 * 于是两次求值天然不共享身份，同一次求值内的嵌套访问不受影响。
 *
 * 尚未纳入本模块的两处历史近似（行为保持不变，见各自的注释）：
 * - 静态私有字段仍是「每个 privId 一个全局槽」，不区分类求值；
 * - 私有方法 / 访问器走 mangled 属性键 + 品牌列表（`helpers.ts` 的 brands）。
 */

import { hasBrand } from "../../helpers.js";
import type {
  ClassScope,
  PrivateSlot,
  RuntimeApi,
  VMFrame,
  Value,
} from "../../types.js";

/** 品牌对象（原型 / 类句柄）→ 它所属的类求值作用域。 */
const scopes = new WeakMap<object, ClassScope>();

/**
 * 为一次类求值建作用域，并把品牌对象登记到它上面。
 *
 * `parentBrand` 是类定义所在帧的品牌：类体在哪个类的词法范围内求值，它的私有名
 * 就能看到那一层的私有名（品牌随闭包按词法传递，正是需要的关系）。
 */
export function createClassScope(
  parentBrand: Value,
  ...brands: object[]
): ClassScope {
  const scope: ClassScope = { parent: scopeOf(parentBrand) };
  // 下标遍历：这一段在用户代码执行中运行，rest 数组也可能没有
  // Array.prototype[Symbol.iterator]（用例会把它删掉），for...of 会抛宿主错误。
  for (let i = 0; i < brands.length; i++) scopes.set(brands[i]!, scope);
  return scope;
}

/** 把品牌对象登记到已建好的作用域（类句柄在类构造完成后才存在）。 */
export function registerClassScope(brand: object, scope: ClassScope): void {
  scopes.set(brand, scope);
}

/** 品牌对象所属的类求值作用域；非类品牌（未登记、非对象）返回 undefined。 */
export function scopeOf(brand: Value): ClassScope | undefined {
  if (brand === undefined || brand === null) return undefined;
  if (typeof brand !== "object" && typeof brand !== "function")
    return undefined;
  return scopes.get(brand as object);
}

/**
 * 按指令操作数里的静态深度判断槽归属作用域是否可见。
 *
 * 编译期已算出访问点词法类链到声明类的深度，运行时从当前作用域沿 parent 走
 * 该深度即可直达目标作用域（常见 depth=0 零遍历），再与槽的归属作用域直接比较。
 * `owner` 为 undefined 表示槽没有登记作用域（宿主反射路径造出来的品牌等），
 * 按接入前的行为放行，避免把「未登记的类」误判成非法访问。
 */
function privateSlotVisible(
  frame: VMFrame,
  depth: number,
  owner: ClassScope | undefined,
): boolean {
  if (owner === undefined) return true;
  let scope = scopeOf(frame.brand);
  for (let i = 0; i < depth; i++) {
    if (scope === undefined) return false;
    scope = scope.parent;
  }
  return scope === owner;
}

/** 读取实例私有字段（PrivateFieldGet）。 */
export function readPrivateField(
  rt: RuntimeApi,
  frame: VMFrame,
  pid: number,
  depth: number,
  receiver: Value,
): Value {
  const slot = rt.privMap(pid).get(receiver as object)?.[pid];
  if (slot === undefined || !privateSlotVisible(frame, depth, slot.scope)) {
    throw new TypeError(
      "Byteveil VM: cannot read private field without an instance from the declaring class",
    );
  }
  return slot.value;
}

/** 写入实例私有字段（PrivateFieldSet）。 */
export function writePrivateField(
  rt: RuntimeApi,
  frame: VMFrame,
  pid: number,
  depth: number,
  receiver: Value,
  value: Value,
): void {
  const slot = rt.privMap(pid).get(receiver as object)?.[pid];
  if (slot === undefined || !privateSlotVisible(frame, depth, slot.scope)) {
    throw new TypeError(
      "Byteveil VM: cannot set private field without an instance from the declaring class",
    );
  }
  slot.value = value;
}

/**
 * 安装实例私有字段槽。字段只由声明类的构造路径安装一次（初始化表达式 / 定义），
 * 重复安装意味着同一个槽被两个类求值争用，与规范一样抛 TypeError。
 */
export function initPrivateField(
  rt: RuntimeApi,
  frame: VMFrame,
  pid: number,
  receiver: Value,
  value: Value,
): void {
  // PrivateFieldAdd：私有字段要挂到对象自身的私有槽表，不可扩展对象不能新增槽。
  // 不能在写入槽之后再检查，否则失败路径也会留下副作用。
  if (!Object.isExtensible(receiver as object)) {
    throw new TypeError(
      "Byteveil VM: cannot add private field to a non-extensible object",
    );
  }
  const map = rt.privMap(pid);
  const rec = map.get(receiver as object);
  if (rec !== undefined && rec[pid] !== undefined) {
    throw new TypeError("Byteveil VM: cannot initialize private field twice");
  }
  const slot: PrivateSlot = { scope: scopeOf(frame.brand), value };
  if (rec === undefined) map.set(receiver as object, { [pid]: slot });
  else rec[pid] = slot;
}

/** `#x in obj`：对象是否为该私有名（字段槽或私有方法品牌）持有者。 */
export function hasPrivateField(
  rt: RuntimeApi,
  frame: VMFrame,
  pid: number,
  depth: number,
  obj: Value,
): boolean {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
    throw new TypeError(
      "Byteveil VM: cannot use 'in' operator to search for private name in non-object",
    );
  }
  const slot = rt.privMap(pid).get(obj as object)?.[pid];
  if (slot !== undefined && privateSlotVisible(frame, depth, slot.scope))
    return true;
  // 私有方法 / 访问器不占字段槽，退化为品牌判定：品牌对象按类求值区分，天然
  // 不会把别次求值的实例算作持有者。
  if (frame.brand === undefined) return false;
  return hasBrand(
    obj,
    typeof frame.brand === "function" ? frame.brand.prototype : frame.brand,
  );
}

/**
 * 校验私有方法 / 访问器的接收者品牌。
 *
 * 静态侧的期望品牌是类句柄，实例侧是原型 —— 两者都由类求值现场创建，因此品牌
 * 列表本身已经携带「哪一次求值」的信息。
 */
export function checkPrivateBrand(
  brand: Value,
  receiver: Value,
  isStatic: boolean,
): void {
  if (brand === undefined) return;
  const expected =
    typeof brand === "function"
      ? isStatic
        ? brand
        : brand.prototype
      : isStatic
        ? brand.constructor
        : brand;
  if (!hasBrand(receiver, expected)) {
    throw new TypeError(
      "Byteveil VM: cannot access private member on non-instance",
    );
  }
}
