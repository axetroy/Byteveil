# 待支持特性清单（ES5，VM 模式）

> 来源：`node tests/test262/runner.mjs --root test262 --mode vm --es5`。
> 口径：`coverage = pass / total`，`total = 收集数 - out`（out 为版本/特性过滤排除）。

## 汇总

| 指标 | 数量 |
| --- | ---: |
| collected（收集） | 54100 |
| out（范围外，不计） | 32495 |
| **total（分母）** | **21605** |
| pass | 8006 |
| mismatch | 1639 |
| unsupported | 119 |
| skip | 457 |
| ignored | 11384 |
| **coverage** | **37.06%** |

> 注意：`ignored` 计入分母。要提升覆盖率必须**收回忽略**或修好用例，不能靠新增忽略。

## A. 编译期不支持（119）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 29 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/accessor/getter-duplicates.js` |
| 11 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 10 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDirectInvoke.js` |
| 9 | `M4 不支持的表达式类型: Super` | `test/language/expressions/arrow-function/lexical-super-call-from-within-constructor.js` |
| 9 | `M4 不支持的语句类型: WithStatement` | `test/language/statements/with/S12.10_A1.5_T3.js` |
| 8 | `M4 暂不支持 getter / setter` | `test/language/computed-property-names/object/accessor/setter-duplicates.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/callexpression-in-compound-assignment.js` |
| 7 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 5 | `IR 构建错误：循环变量缺少绑定` | `test/language/statements/for-in/head-lhs-member.js` |
| 5 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/fields/init-order.js` |
| 4 | `M4 不支持的表达式类型: YieldExpression` | `test/staging/sm/generators/runtime.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-obj-iterator-method.js` |
| 3 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-tdz.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（1639）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 86 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 57 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/from/Iterator.from-descriptor.js` |
| 48 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-skip-dft-param.js` |
| 43 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/blink/name.js` |
| 39 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-452498-079.js` |
| 28 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 28 | `test/staging/sm/Function` | `test/staging/sm/Function/arguments-caller-callee.js` |
| 25 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/compound-assignment-operator-calls-putvalue-lref--v--11.js` |
| 25 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 25 | `test/staging/sm/class` | `test/staging/sm/class/bytecodePatternMatching.js` |
| 25 | `test/staging/sm/extensions` | `test/staging/sm/extensions/array-length-protochange.js` |
| 24 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 22 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/arrow/concisebody-lookahead-assignmentexpression-1.js` |
| 21 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5_7-3-1.js` |
| 21 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 20 | `test/annexB/language/global-code` | `test/annexB/language/global-code/block-decl-global-existing-fn-no-init.js` |
| 18 | `test/language/expressions/class` | `test/language/expressions/class/method/dflt-params-trailing-comma.js` |
| 18 | `test/language/statements/for-in` | `test/language/statements/for-in/head-const-bound-names-fordecl-tdz.js` |
| 17 | `test/language/expressions/tagged-template` | `test/language/expressions/tagged-template/cache-differing-expressions.js` |
| 17 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-one-argument.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-closure-get-before-initialization.js` |
| 16 | `test/language/statements/function` | `test/language/statements/function/13.0-17-s.js` |
| 16 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-number-syntax.js` |
| 15 | `test/staging/sm/expressions` | `test/staging/sm/expressions/constant-folded-labeled-statement.js` |
| 13 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/constructor/prop-desc.js` |
| 13 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
| 13 | `test/staging/sm/lexical-environment` | `test/staging/sm/lexical-environment/block-scoped-functions-annex-b-parameter.js` |
| 13 | `test/staging/sm/String` | `test/staging/sm/String/codePointAt.js` |
| 13 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/conversions.js` |
| 12 | `test/language/statements/with` | `test/language/statements/with/S12.10_A4_T5.js` |
| 12 | `test/staging/sm/strict` | `test/staging/sm/strict/10.4.2.js` |
| 11 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/length.js` |
| 11 | `test/language/expressions/assignment` | `test/language/expressions/assignment/11.13.1-1-6-s.js` |
| 11 | `test/language/statements/for-of` | `test/language/statements/for-of/arguments-unmapped-mutation.js` |
| 11 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/lastIndex-search.js` |
| 10 | `test/staging/sm/async-functions` | `test/staging/sm/async-functions/await-in-arrow-parameters.js` |
| 9 | `test/language/expressions/unary-plus` | `test/language/expressions/unary-plus/S9.3_A2_T2.js` |
| 9 | `test/staging/sm/global` | `test/staging/sm/global/parseFloat-01.js` |
| 8 | `test/built-ins/NativeErrors/RangeError` | `test/built-ins/NativeErrors/RangeError/prop-desc.js` |
| 8 | `test/language/expressions/postfix-decrement` | `test/language/expressions/postfix-decrement/S11.3.2_A2.1_T2.js` |
| 8 | `test/language/expressions/postfix-increment` | `test/language/expressions/postfix-increment/S11.3.1_A4_T1.js` |
| 8 | `test/language/statements/while` | `test/language/statements/while/S12.6.2_A10.js` |
| 8 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.4-02.js` |
| 7 | `test/annexB/built-ins/Date` | `test/annexB/built-ins/Date/prototype/getYear/B.2.4.js` |
| 7 | `test/built-ins/ArrayBuffer/prototype` | `test/built-ins/ArrayBuffer/prototype/slice/descriptor.js` |
| 7 | `test/built-ins/NativeErrors/TypeError` | `test/built-ins/NativeErrors/TypeError/prototype/constructor.js` |
| 7 | `test/built-ins/NativeErrors/URIError` | `test/built-ins/NativeErrors/URIError/prototype/message.js` |
| 7 | `test/built-ins/Promise/all` | `test/built-ins/Promise/all/prop-desc.js` |
| 7 | `test/intl402/PluralRules/prototype` | `test/intl402/PluralRules/prototype/constructor/prop-desc.js` |
| 7 | `test/language/expressions/array` | `test/language/expressions/array/11.1.4_5-6-1.js` |
| 7 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 7 | `test/language/literals/numeric` | `test/language/literals/numeric/S7.8.3_A4.1_T1.js` |
| 7 | `test/language/statements/do-while` | `test/language/statements/do-while/S12.6.1_A2.js` |
| 7 | `test/language/statements/variable` | `test/language/statements/variable/12.2.1-10-s.js` |
| 6 | `test/built-ins/Error/prototype` | `test/built-ins/Error/prototype/message/prop-desc.js` |
| 6 | `test/built-ins/Math/pow` | `test/built-ins/Math/pow/applying-the-exp-operator_A10.js` |
| 6 | `test/built-ins/Promise/prototype` | `test/built-ins/Promise/prototype/catch/prop-desc.js` |
| 6 | `test/language/block-scope/leave` | `test/language/block-scope/leave/outermost-binding-updated-in-catch-block-nested-block-let-declaration-unseen-outside-of-block.js` |
| 6 | `test/language/block-scope/shadowing` | `test/language/block-scope/shadowing/const-declaration-shadowing-catch-parameter.js` |
| 6 | `test/language/expressions/prefix-decrement` | `test/language/expressions/prefix-decrement/S11.4.5_A3_T3.js` |

## C. 已忽略（11384，计入分母）

| 数量 | 目录 | 示例 |
|---:|---|---|
| 3411 | `test/built-ins/Object` | `test/built-ins/Object/assign/assign-descriptor.js` |
| 3083 | `test/built-ins/Array` | `test/built-ins/Array/15.4.5-1.js` |
| 1074 | `test/built-ins/String` | `test/built-ins/String/prototype/at/index-argument-tointeger.js` |
| 500 | `test/built-ins/Date` | `test/built-ins/Date/prototype/constructor/prop-desc.js` |
| 498 | `test/built-ins/DataView` | `test/built-ins/DataView/prototype/buffer/detached-buffer.js` |
| 487 | `test/built-ins/RegExp` | `test/built-ins/RegExp/prototype/15.10.6.js` |
| 469 | `test/annexB/language` | `test/annexB/language/eval-code/direct/block-decl-nostrict.js` |
| 357 | `test/built-ins/Set` | `test/built-ins/Set/prototype/add/add.js` |
| 311 | `test/built-ins/Function` | `test/built-ins/Function/15.3.5.4_2-51gs.js` |
| 208 | `test/language/eval-code` | `test/language/eval-code/direct/arrow-fn-a-following-parameter-is-named-arguments-arrow-func-declare-arguments-assign-incl-def-param-arrow-arguments.js` |
| 168 | `test/built-ins/Number` | `test/built-ins/Number/prototype/15.7.3.1-2.js` |
| 163 | `test/language/statements` | `test/language/statements/class/definition/prototype-wiring.js` |
| 159 | `test/staging/sm` | `test/staging/sm/Array/fill.js` |
| 156 | `test/built-ins/Map` | `test/built-ins/Map/prototype/clear/clear-map.js` |
| 117 | `test/built-ins/WeakMap` | `test/built-ins/WeakMap/prototype/constructor.js` |
| 79 | `test/language/expressions` | `test/language/expressions/arrow-function/arrow/capturing-closure-variables-2.js` |
| 66 | `test/built-ins/WeakSet` | `test/built-ins/WeakSet/prototype/add/add.js` |
| 26 | `test/built-ins/Boolean` | `test/built-ins/Boolean/prototype/constructor/S15.6.4.1_A1.js` |
| 8 | `test/built-ins/eval` | `test/built-ins/eval/length-enumerable.js` |
| 8 | `test/language/function-code` | `test/language/function-code/10.4.3-1-54-s.js` |
| 6 | `test/language/computed-property-names` | `test/language/computed-property-names/object/accessor/getter-super.js` |
| 5 | `test/language/identifier-resolution` | `test/language/identifier-resolution/S10.2.2_A1_T5.js` |
| 4 | `test/built-ins/ArrayBuffer` | `test/built-ins/ArrayBuffer/allocation-limit.js` |
| 4 | `tools/lint/test` | `tools/lint/test/fixtures/test/frontmatter_invalid_yaml.js` |
| 3 | `test/built-ins/JSON` | `test/built-ins/JSON/stringify/replacer-array-duplicates.js` |
| 3 | `test/language/reserved-words` | `test/language/reserved-words/ident-name-global-property-accessor.js` |
| 2 | `test/intl402/Collator` | `test/intl402/Collator/constructor-options-throwing-getters.js` |
| 2 | `test/intl402/NumberFormat` | `test/intl402/NumberFormat/fraction-digit-options-read-once.js` |
| 2 | `test/intl402/PluralRules` | `test/intl402/PluralRules/can-be-subclassed.js` |
| 1 | `test/built-ins/ArrayIteratorPrototype` | `test/built-ins/ArrayIteratorPrototype/next/next-reads-index-before-length.js` |
| 1 | `test/built-ins/Promise` | `test/built-ins/Promise/prototype/then/context-check-on-entry.js` |
| 1 | `test/intl402/DateTimeFormat` | `test/intl402/DateTimeFormat/constructor-options-throwing-getters.js` |
| 1 | `test/language/block-scope` | `test/language/block-scope/syntax/for-in/mixed-values-in-iteration.js` |
| 1 | `test/language/rest-parameters` | `test/language/rest-parameters/with-new-target.js` |
