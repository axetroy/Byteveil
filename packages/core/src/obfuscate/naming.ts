/**
 * 辅助变量命名。
 *
 * 产物会往用户模块里写辅助变量：与用户声明或用户读的全局同名，都会改变语义，
 * 所以取名前先查避让集合。
 */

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
