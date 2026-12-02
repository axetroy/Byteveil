# 待支持特性清单（ES5，VM 模式）

当前 ES5：pass 8346 / mismatch 2007 / unsupported 110 / ignored 43176 / coverage **79.77%**。

已忽略：`with`、getter/setter、`super`、类字段、`YieldExpression`、污染内置原型的用例。

## A. 编译期不支持（110）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 21 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-generator.js` |
| 12 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 10 | `M4 不支持的表达式类型: Super` | `test/language/expressions/arrow-function/lexical-super-call-from-within-constructor.js` |
| 10 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 9 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDirectInvoke.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/cover-callexpression-and-asyncarrowhead.js` |
| 7 | `M4 不支持的语句类型: WithStatement` | `test/language/statements/with/S12.10_A1.6_T3.js` |
| 6 | `M4 不支持的表达式类型: YieldExpression` | `test/staging/sm/generators/delegating-yield-11.js` |
| 5 | `IR 构建错误：循环变量缺少绑定` | `test/language/statements/for-in/head-lhs-member.js` |
| 5 | `M4 暂不支持 getter / setter` | `test/staging/sm/Reflect/defineProperty.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-obj-iterator-method.js` |
| 3 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-super-elem.js` |
| 3 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/fields/init-order.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（2007）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 128 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 90 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 57 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/constructor-throw-without-new.js` |
| 49 | `test/annexB/language/function-code` | `test/annexB/language/function-code/if-decl-else-decl-b-func-existing-fn-no-init.js` |
| 44 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/anchor/name.js` |
| 41 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/15.10.5-01.js` |
| 36 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-306794.js` |
| 32 | `test/staging/sm/Function` | `test/staging/sm/Function/arguments-property-attributes.js` |
| 31 | `test/staging/sm/extensions` | `test/staging/sm/extensions/bug472534.js` |
| 28 | `test/annexB/language/global-code` | `test/annexB/language/global-code/if-decl-else-decl-b-global-skip-early-err.js` |
| 28 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 27 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-following-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 27 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 25 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/compound-assignment-operator-calls-putvalue-lref--v--11.js` |
| 25 | `test/staging/sm/class` | `test/staging/sm/class/bytecodePatternMatching.js` |
| 24 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 22 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/arrow/concisebody-lookahead-assignmentexpression-1.js` |
| 22 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5_7-3-1.js` |
| 21 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 20 | `test/staging/sm/JSON` | `test/staging/sm/JSON/cyclic-stringify.js` |
| 20 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.6-define-over-method.js` |
| 19 | `test/language/expressions/class` | `test/language/expressions/class/method/dflt-params-trailing-comma.js` |
| 19 | `test/language/statements/function` | `test/language/statements/function/13.0-17-s.js` |
| 18 | `test/language/statements/for-in` | `test/language/statements/for-in/head-const-bound-names-fordecl-tdz.js` |
| 17 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-one-argument.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-closure-get-before-initialization.js` |
| 15 | `test/language/expressions/tagged-template` | `test/language/expressions/tagged-template/cache-different-functions-same-site.js` |
| 14 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/constructor/prop-desc.js` |
| 14 | `test/staging/sm/expressions` | `test/staging/sm/expressions/object-literal-accessor-arguments.js` |
| 12 | `test/built-ins/Promise/all` | `test/built-ins/Promise/all/capability-executor-not-callable.js` |
| 12 | `test/language/expressions/assignment` | `test/language/expressions/assignment/8.12.5-3-b_1.js` |
| 12 | `test/staging/sm/Number` | `test/staging/sm/Number/15.7.3.7-EPSILON.js` |
| 12 | `test/staging/sm/strict` | `test/staging/sm/strict/10.4.2.js` |
| 11 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/length.js` |
| 11 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
| 11 | `test/language/statements/for-of` | `test/language/statements/for-of/arguments-mapped-aliasing.js` |
| 11 | `test/staging/sm/lexical-environment` | `test/staging/sm/lexical-environment/block-scoped-functions-annex-b-generators.js` |
| 11 | `test/staging/sm/Math` | `test/staging/sm/Math/20.2.2.ToNumber.js` |
| 11 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/conversions.js` |
| 10 | `test/language/expressions/unary-plus` | `test/language/expressions/unary-plus/S11.4.6_A2.1_T2.js` |
| 10 | `test/staging/sm/async-functions` | `test/staging/sm/async-functions/async-property-name-error.js` |
| 9 | `test/staging/sm/global` | `test/staging/sm/global/eval-in-strict-eval-in-normal-function.js` |
| 9 | `test/staging/sm/Proxy` | `test/staging/sm/Proxy/ownkeys-allowed-types.js` |
| 9 | `test/staging/sm/String` | `test/staging/sm/String/match-throws-nonwritable-lastIndex-global.js` |
| 8 | `test/built-ins/Error/prototype` | `test/built-ins/Error/prototype/S15.11.3.1_A1_T1.js` |
| 8 | `test/built-ins/NativeErrors/RangeError` | `test/built-ins/NativeErrors/RangeError/prop-desc.js` |
| 8 | `test/language/expressions/postfix-increment` | `test/language/expressions/postfix-increment/S11.3.1_A3_T4.js` |
| 8 | `test/language/literals/numeric` | `test/language/literals/numeric/S7.8.3_A4.1_T4.js` |
| 8 | `test/language/statements/variable` | `test/language/statements/variable/12.2.1-10-s.js` |
| 8 | `test/staging/sm/misc` | `test/staging/sm/misc/enumerate-undefined.js` |
| 8 | `test/staging/sm/TypedArray` | `test/staging/sm/TypedArray/constructor-byteoffsets-bounds.js` |
| 7 | `test/annexB/built-ins/Date` | `test/annexB/built-ins/Date/prototype/getYear/B.2.4.js` |
| 7 | `test/built-ins/ArrayBuffer/prototype` | `test/built-ins/ArrayBuffer/prototype/byteLength/name.js` |
| 7 | `test/built-ins/NativeErrors/TypeError` | `test/built-ins/NativeErrors/TypeError/prototype/constructor.js` |
| 7 | `test/built-ins/NativeErrors/URIError` | `test/built-ins/NativeErrors/URIError/prototype/message.js` |
| 7 | `test/intl402/PluralRules/prototype` | `test/intl402/PluralRules/prototype/resolvedOptions/name.js` |
| 7 | `test/language/block-scope/leave` | `test/language/block-scope/leave/finally-block-let-declaration-only-shadows-outer-parameter-value-2.js` |
| 7 | `test/language/block-scope/shadowing` | `test/language/block-scope/shadowing/catch-parameter-shadowing-catch-parameter.js` |
| 7 | `test/language/eval-code/indirect` | `test/language/eval-code/indirect/always-non-strict.js` |
| 7 | `test/language/expressions/array` | `test/language/expressions/array/11.1.4_5-6-1.js` |
