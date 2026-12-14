/**
 * 环境记录（M4：闭包版）。
 *
 * 每个函数调用拥有一个环境记录，其**元素槽位**对应本函数的参数与局部变量。
 * 闭包捕获定义处的环境记录；被捕获的绑定通过共享 Cell 读写，从而正确表达
 * 共享可变状态。
 *
 * 环境记录本身就是槽位数组（`EnvironmentRecord extends BareArray<Cell>`），
 * 词法外层存在**末尾多出来的那一格元素**里，不占命名属性：每帧只有**一次**
 * 分配，而「对象 + 内部 cells 数组」是两次。`REFRESH_BINDING` 换整个数组
 * 对象即可，帧上也不必为「up-scope 起点」多加字段。代价是读取绑定写成
 * `env[i]`（原先 `env.cells[i]`）——属于纯机械改动。结论见 DESIGN §11.2.13。
 */

import { BareArray } from "./bare-array.js";

export interface Cell {
  value: unknown;
  initialized: boolean;
  /** 不可变绑定（如类名内部绑定）：再次写入抛 TypeError。 */
  constant?: boolean;
  /** let/const/class 绑定：初始化前读写都抛 ReferenceError（TDZ）。 */
  tdz?: boolean;
  /** 命名函数表达式名称绑定：赋值严格抛 TypeError，非严格静默忽略。 */
  fnNameBinding?: boolean;
}

/**
 * 环境记录：元素即绑定槽位（`0 … localCount-1`），**末尾多留一格**存词法
 * 外层（`env[localCount]`，用 {@link envParent} 读）。
 *
 * 为什么不把 `parent` 写成命名属性：数组实例挂命名属性要单独分配一份
 * PropertyArray，3e6 次分配的微基准里，命名属性版 29.0 ms、纯数组版 22.6 ms
 * （正好吃掉「少一次对象分配」省下的那 2 ns/帧）。放进元素则复用已有的元素
 * 存储，构造与访问都不额外付钱；槽位下标仍是编译期常量，读取路径不变。
 */
export class EnvironmentRecord extends BareArray<Cell> {
  constructor(parent: EnvironmentRecord | undefined, localCount: number) {
    super(localCount + 1);
    // 末尾槽位存外层环境：元素类型是 Cell，这里按同一数组存放（读回时在
    // envParent 里还原），环境记录不会逃逸到用户代码，不会被观察到。
    (this as Cell[])[localCount] = parent as unknown as Cell;
  }
}

/** 读词法外层环境（末尾那一格）。 */
export function envParent(
  env: EnvironmentRecord,
): EnvironmentRecord | undefined {
  return env[env.length - 1] as unknown as EnvironmentRecord | undefined;
}
