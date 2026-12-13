/**
 * 作用域分析器（M4：闭包版）。
 *
 * 为单个函数构建作用域链与绑定表，并为每个函数分配独立的“环境单元”槽位
 * （参数从 0 开始）。标识符引用解析为 {binding, depth}：depth 表示从当前函数
 * 到绑定所属函数跨越的函数边界数（0 表示本函数）。depth>0 的绑定会被标记为
 * captured，运行时通过共享 Cell 读写。支持嵌套函数（形成分析树）。
 *
 * 具体遍历按 AST 类别分在 scope/ 下的各层，本文件只负责入口与对外视图。
 */

import { type FunctionLikeNode } from "../frontend/parser/ast-types.js";
import { fnNameBindingIds } from "./binding.js";
import { assertNoDynamicCode } from "./dynamic-code.js";
import type { AnalyzedFunction } from "./scope/types.js";
import { StatementScope } from "./scope/statements.js";

export type {
  AnalyzedFunction,
  ClassInfo,
  ParamPattern,
  ResolvedRef,
  Scope,
  ScopeKind,
  StaticInit,
} from "./scope/types.js";

export class ScopeAnalyzer extends StatementScope {
  /** 分析入口函数，返回根分析结果；全部函数可通过 .functions 获取。 */
  analyze(
    fn: FunctionLikeNode,
    strictContext = false,
    globalCode = false,
  ): AnalyzedFunction {
    // 动态代码整体不支持：在任何分析前拒绝，避免编译出语义错误的代码。
    assertNoDynamicCode(fn);
    // 绑定编号在每次分析中从 0 重新分配；清空上一轮的 NFE 集合，避免优化器
    // 把复用编号的普通绑定误判为 NFE 名称绑定。
    fnNameBindingIds.clear();
    return this.analyzeFunction(
      fn,
      undefined,
      undefined,
      undefined,
      strictContext,
      globalCode,
    );
  }

  /** 所有已分析函数（索引即 functionId，根在 0）。 */
  get allFunctions(): readonly AnalyzedFunction[] {
    return this.functions;
  }
}
