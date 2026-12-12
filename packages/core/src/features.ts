/**
 * Runtime 可选特性的机器可读契约。
 *
 * 这是“哪些语法需要哪个特性处理器”的唯一真源：特性检测、插件按需组合、
 * CLI 诊断与文档都从这里派生，避免多处硬编码列表互相漂移。
 */

import type { BytecodeModule } from "./backend/bytecode/container.js";
import { OP } from "./backend/bytecode/isa.js";
import { collectUsedOpcodes } from "./backend/bytecode/transform.js";

/** 特性开关集合（按特性名索引）。 */
export type RuntimeFeatureSet = Record<RuntimeFeatureKey, boolean>;

/** 特性名。 */
export type RuntimeFeatureKey = "classes" | "iterators" | "methods";

/** 一个可选运行时特性的完整描述。 */
export interface RuntimeFeatureDef {
  readonly key: RuntimeFeatureKey;
  /** 人类可读说明（供诊断 / 文档使用）。 */
  readonly description: string;
  /** 仅在需要该特性时才会发射的 Opcode。 */
  readonly opcodes: readonly number[];
  /** 处理器模块的导出名与相对子路径（相对 `byteveil/runtime/`）。 */
  readonly handlerExport: string;
  readonly modulePath: string;
}

/** 全部可选特性（顺序即插件组合时的导入顺序）。 */
export const RUNTIME_FEATURES: readonly RuntimeFeatureDef[] = [
  {
    key: "classes",
    description: "class 定义、继承与私有成员",
    opcodes: [
      OP.MAKE_CLASS,
      OP.MAKE_DERIVED_CLASS,
      OP.GET_PRIV,
      OP.SET_PRIV,
      OP.GET_PRIV_STATIC,
      OP.SET_PRIV_STATIC,
      OP.INIT_PRIV_STATIC,
      OP.INIT_PRIV,
      OP.SET_HANDLE_BRAND,
      OP.INIT_BRAND,
      OP.BRAND_CHECK,
      OP.HAS_PRIV,
      OP.CHECK_CONSTRUCTOR,
    ],
    handlerExport: "classFeatureHandlers",
    modulePath: "features/class",
  },
  {
    key: "iterators",
    description: "迭代协议（展开 / 解构 / for-of）",
    opcodes: [
      OP.GET_ITERATOR,
      OP.ITERATOR_STEP,
      OP.ITERATOR_CLOSE,
      OP.ITERATOR_CLOSE_THROW,
      OP.ASYNC_FROM_SYNC,
    ],
    handlerExport: "iteratorFeatureHandlers",
    modulePath: "features/iterator",
  },
  {
    key: "methods",
    description: "class 方法 / 访问器 / 字段与 super 属性写入",
    opcodes: [
      OP.LOAD_HOME,
      OP.MAKE_METHOD,
      OP.GET_PROTO,
      OP.SUPER_GET,
      OP.SUPER_SET,
      OP.SUPER_CHECK_THIS,
      OP.MAKE_ACCESSOR,
      OP.DEFINE_FIELD,
      OP.SET_PROTO_LITERAL,
    ],
    handlerExport: "methodsFeatureHandlers",
    modulePath: "features/methods",
  },
];

/** 所有特性均关闭。 */
export function emptyRuntimeFeatures(): RuntimeFeatureSet {
  return { classes: false, iterators: false, methods: false };
}

/** 按实际使用的 Opcode 推断所需运行时特性。 */
export function collectRuntimeFeatures(
  module: BytecodeModule,
): RuntimeFeatureSet {
  const used = collectUsedOpcodes(module);
  const features = emptyRuntimeFeatures();
  for (const feature of RUNTIME_FEATURES) {
    features[feature.key] = feature.opcodes.some((op) => used.has(op));
  }
  return features;
}
