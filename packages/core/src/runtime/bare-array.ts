/**
 * 「裸数组」：原型链被立即截断的 Array 子类。
 *
 * 帧的操作数栈、环境记录的槽位数组、帧栈都是每帧 / 每次调用新建的内部数组，
 * 它们必须同时满足两个条件：
 *
 * 1. **下标写入不能被用户拦截**。数组字面量 / 空洞数组的 `[[Set]]` 会沿原型链
 *    查找，若测试在 `Array.prototype` 上装了只读的数字属性（如 Test262 的
 *    `expressions/array/11.1.4_4-5-1.js`），`s[i] = v` 会命中它并抛 TypeError。
 * 2. **元素必须保持快速模式**。早先的实现用 `Object.setPrototypeOf([], null)`
 *    截断原型链，V8 会把元素规范化成**字典模式**，此后每次下标读写都走哈希表：
 *    实测单次写入 2 ns → 17 ns（`recursive-fib` 985 → 322 ms）。
 *
 * 用 Array 子类把「原型链截断」放在**原型对象**上，实例元素就保持快速模式，
 * 同时原型链上没有任何数字属性，也没有任何一个数组方法（调用点只用下标与
 * `length`，与原先的零原型数组一致）。
 */

/** 原型链立即截断的 Array 子类。 */
export class BareArray<T> extends Array<T> {}
Object.setPrototypeOf(BareArray.prototype, null);
/** 裸数组实例的原型：用于 O(1) 判断一个数组是否仍处于内部构建阶段。 */
export const BARE_ARRAY_PROTO: object = BareArray.prototype;
// 派生数组一律落成普通数组：`Array.prototype.slice.call(bare)` 会按
// ArraySpeciesCreate 用 `constructor[@@species]` 建结果，若不指定就会返回
// 一个没有数组方法的裸数组（`toIterableArgs(...).slice()` 会炸）。
Object.defineProperty(BareArray, Symbol.species, {
  value: Array,
  configurable: true,
});

/** 建一个「裸数组」；传 n 时与 `new Array(n)` 同义（HOLEY，长度 n）。 */
export function createBareArray<T>(n?: number): T[] {
  return (n === undefined
    ? new BareArray<T>()
    : new BareArray<T>(n)) as unknown as T[];
}
