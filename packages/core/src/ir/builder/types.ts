/**
 * IR builder 内部共享的类型。
 *
 * 这些结构体只在 builder/ 下的各层之间传递，不进入 IR，也不对外导出。
 */

import type { BindingId } from "../../analysis/binding.js";

/** 单个 using 资源：资源值槽、释放方法槽与是否异步释放。 */
export interface UsingResource {
  readonly resource: BindingId;
  readonly method: BindingId;
  readonly isAsync: boolean;
}

/** 数组解构中提前求值的成员引用目标（lref），valueTemp 用于稍后写入。 */
export interface PreparedMemberRef {
  readonly objTemp: BindingId;
  readonly keyTemp: BindingId;
  readonly valueTemp: BindingId;
}
