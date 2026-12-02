# 待支持特性清单（ES5，VM 模式）

> 来源：`runner.mjs --mode vm --es5`（wrap-main + 完整沙箱 + 忽略列表）。

当前 ES5：pass 7520 / mismatch 2833 / unsupported 110 /
ignored 43176 / coverage **71.87%**。

已忽略（不实现）：`with`、getter/setter、`super`、类字段、`YieldExpression`、污染内置原型的用例。

## A. 编译期不支持（110）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 21 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-generator.js` |
| 12 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 10 | `M4 不支持的表达式类型: Super` | `test/language/expressions/arrow-function/lexical-super-call-from-within-constructor.js` |
| 10 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 9 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDirectInvoke.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/callexpression.js` |
| 7 | `M4 不支持的语句类型: WithStatement` | `test/language/statements/with/S12.10_A1.6_T3.js` |
| 6 | `M4 不支持的表达式类型: YieldExpression` | `test/staging/sm/generators/delegating-yield-11.js` |
| 5 | `IR 构建错误：循环变量缺少绑定` | `test/language/statements/for-in/head-lhs-member.js` |
| 5 | `M4 暂不支持 getter / setter` | `test/staging/sm/Iterator/prototype/lazy-methods-iterator-not-closed-on-value-throws.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-to-obj.js` |
| 3 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-super-elem.js` |
| 3 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/fields/init-order.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（2833）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 128 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 89 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 81 | `test/language/statements/function` | `test/language/statements/function/13.0-13-s.js` |
| 71 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-existing-var-update.js` |
| 58 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/big/B.2.3.3.js` |
| 57 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/15.10.5-01.js` |
| 50 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/from/Iterator.from-length.js` |
| 49 | `test/annexB/language/global-code` | `test/annexB/language/global-code/if-decl-else-decl-a-global-existing-fn-update.js` |
| 45 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/11.13.2-10-s.js` |
| 45 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 45 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-306794.js` |
| 37 | `test/built-ins/JSON/parse` | `test/built-ins/JSON/parse/15.12.1.1-0-6.js` |
| 35 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/dflt-params-trailing-comma.js` |
| 33 | `test/staging/sm/Function` | `test/staging/sm/Function/arguments-extra-property.js` |
| 31 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-following-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 31 | `test/staging/sm/extensions` | `test/staging/sm/extensions/array-pop-proxy.js` |
| 29 | `test/staging/sm/String` | `test/staging/sm/String/defaultvalue.js` |
| 28 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 28 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.4-03.js` |
| 27 | `test/staging/sm/TypedArray` | `test/staging/sm/TypedArray/constructor_bad-args.js` |
| 26 | `test/staging/sm/class` | `test/staging/sm/class/bytecodePatternMatching.js` |
| 25 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/date-constructor-not-called.js` |
| 25 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 24 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5-0-1.js` |
| 23 | `test/language/expressions/class` | `test/language/expressions/class/method/dflt-params-trailing-comma.js` |
| 23 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-octal-syntax-error.js` |
| 22 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 22 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-3-2.js` |
| 21 | `test/language/statements/let` | `test/language/statements/let/block-local-use-before-initialization-in-declaration-statement.js` |
| 20 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/constructor/prop-desc.js` |
| 20 | `test/language/statements/for-in` | `test/language/statements/for-in/12.6.4-2.js` |
| 19 | `test/built-ins/Promise/all` | `test/built-ins/Promise/all/invoke-resolve-get-once-multiple-calls.js` |
| 18 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/conversions.js` |
| 17 | `test/language/expressions/assignment` | `test/language/expressions/assignment/8.12.5-3-b_1.js` |
| 17 | `test/language/expressions/tagged-template` | `test/language/expressions/tagged-template/cache-different-functions-same-site.js` |
| 17 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-one-argument.js` |
| 17 | `test/staging/sm/expressions` | `test/staging/sm/expressions/constant-folded-labeled-statement.js` |
| 16 | `test/built-ins/JSON/stringify` | `test/built-ins/JSON/stringify/replacer-array-string-object.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-closure-get-before-initialization.js` |
| 15 | `test/staging/sm/strict` | `test/staging/sm/strict/10.4.2.js` |
| 14 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
| 14 | `test/staging/sm/misc` | `test/staging/sm/misc/enumerate-undefined.js` |
| 13 | `test/built-ins/Promise/race` | `test/built-ins/Promise/race/ctx-non-ctor.js` |
| 13 | `test/language/eval-code/indirect` | `test/language/eval-code/indirect/always-non-strict.js` |
| 13 | `test/staging/sm/Number` | `test/staging/sm/Number/15.7.3.7-EPSILON.js` |
| 13 | `test/staging/sm/Proxy` | `test/staging/sm/Proxy/ownkeys-allowed-types.js` |
| 12 | `test/built-ins/Error/prototype` | `test/built-ins/Error/prototype/S15.11.3.1_A1_T1.js` |
| 12 | `test/built-ins/Promise/prototype` | `test/built-ins/Promise/prototype/catch/invokes-then.js` |
| 12 | `test/language/expressions/array` | `test/language/expressions/array/11.1.4_5-6-1.js` |
| 12 | `test/language/expressions/new` | `test/language/expressions/new/ctorExpr-fn-ref-before-args-eval.js` |
| 12 | `test/staging/sm/async-functions` | `test/staging/sm/async-functions/async-contains-unicode-escape.js` |
| 11 | `test/intl402/Collator/prototype` | `test/intl402/Collator/prototype/compare/non-normative-basic.js` |
| 11 | `test/language/statements/for-of` | `test/language/statements/for-of/arguments-mapped-aliasing.js` |
| 11 | `test/staging/sm/lexical-environment` | `test/staging/sm/lexical-environment/block-scoped-functions-annex-b-same-name.js` |
| 11 | `test/staging/sm/Math` | `test/staging/sm/Math/20.2.2.ToNumber.js` |
| 10 | `test/annexB/built-ins/Date` | `test/annexB/built-ins/Date/prototype/getYear/this-not-date.js` |
| 10 | `test/annexB/built-ins/RegExp` | `test/annexB/built-ins/RegExp/prototype/compile/flags-string-invalid.js` |
| 10 | `test/intl402/PluralRules/prototype` | `test/intl402/PluralRules/prototype/bind.js` |
| 10 | `test/language/expressions/unary-plus` | `test/language/expressions/unary-plus/S11.4.6_A2.1_T2.js` |
| 9 | `test/built-ins/ArrayBuffer/prototype` | `test/built-ins/ArrayBuffer/prototype/byteLength/invoked-as-func.js` |
