/**
 * 辅助变量命名。
 *
 * 产物会往用户模块里写辅助变量：与用户声明或用户读的全局同名，都会改变语义，
 * 所以取名前先查避让集合。
 */

/**
 * 确定性伪随机标识符；只依赖 seed 与序号，同输入产物可复现。
 *
 * 混淆模式下模块绑定改名与生成的内部名字共用这套命名，保证两者在视觉形态上
 * 一致（短小可打印 ASCII，而不是 `__bv_*` 提示名或 Unicode 转义串）。
 */
export function opaqueIdentifier(seed: number, index: number): string {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (index + 1), 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  // 最后一次异或会回到有符号 32 位，必须再转无符号，否则 toString(36) 会带负号。
  h = (h ^ (h >>> 16)) >>> 0;
  return `_$${h.toString(36)}`;
}

/**
 * 取一个不与源码顶层标识符冲突的辅助变量名。
 *
 * 产物会往模块作用域写入辅助变量；与用户声明同名会让整份产物在解析阶段就报
 * `Identifier has already been declared`，比任何语义问题都严重。
 */
export function reserveName(base: string, used: Set<string>): string {
  let name = base;
  let index = 1;
  while (used.has(name)) {
    name = `${base}${index}`;
    index += 1;
  }
  used.add(name);
  return name;
}
