# 待支持特性清单（ES5，VM 模式）

> 来源：`node tests/test262/runner.mjs --root test262 --mode vm --es5`。
> 口径：`coverage = pass / total`，`total = collected - out`。
> 每个用例独立 realm（默认），破坏性断言不再互相污染。

## 汇总

| 指标 | 数量 |
| --- | ---: |
| collected（收集） | 54100 |
| out（范围外，不计） | 34802 |
| **total（分母）** | **19298** |
| pass | 15637 |
| mismatch | 1662 |
| unsupported | 127 |
| skip | 457 |
| ignored | 1415 |
| **coverage** | **81.03%** |

> P1 目标 90% = pass ≥ 17369，还差 1732。

## A. 编译期不支持（127）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 58 | `M4 暂不支持计算方法名` | `test/built-ins/Function/prototype/toString/getter-class-expression-static.js` |
| 16 | `M4 暂不支持 BigInt 字面量` | `test/built-ins/Promise/allSettled/resolve-throws-iterator-return-is-not-callable.js` |
| 12 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 10 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDefaults.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/callexpression-in-compound-assignment.js` |
| 7 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 5 | `IR 构建错误：循环变量缺少绑定` | `test/language/statements/for-in/head-lhs-member.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-obj-iterator-method.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（1666）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 260 | `test/built-ins/Array/prototype` | `test/built-ins/Array/prototype/concat/15.4.4.4-5-c-i-1.js` |
| 102 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 94 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-no-skip-try.js` |
| 85 | `test/annexB/language/global-code` | `test/annexB/language/global-code/block-decl-global-existing-block-fn-no-init.js` |
| 67 | `test/built-ins/Object/defineProperty` | `test/built-ins/Object/defineProperty/15.2.3.6-3-228-1.js` |
| 55 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/compound-assignment-operator-calls-putvalue-lref--v--1.js` |
| 32 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-452498-079.js` |
| 30 | `test/language/statements/function` | `test/language/statements/function/13.2-26-s.js` |
| 30 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 25 | `test/language/expressions/class` | `test/language/expressions/class/method-static/dflt-params-trailing-comma.js` |
| 24 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 23 | `test/built-ins/Function/prototype` | `test/built-ins/Function/prototype/bind/S15.3.4.5_A1.js` |
| 21 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 21 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5_7-3-1.js` |
| 21 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 21 | `test/staging/sm/class` | `test/staging/sm/class/bytecodePatternMatching.js` |
| 21 | `test/staging/sm/strict` | `test/staging/sm/strict/15.4.4.6.js` |
| 17 | `test/built-ins/Date/prototype` | `test/built-ins/Date/prototype/setDate/arg-to-number.js` |
| 17 | `test/language/expressions/tagged-template` | `test/language/expressions/tagged-template/cache-different-functions-same-site.js` |
| 17 | `test/language/statements/for-in` | `test/language/statements/for-in/head-const-bound-names-fordecl-tdz.js` |
| 16 | `test/built-ins/Object/defineProperties` | `test/built-ins/Object/defineProperties/15.2.3.7-2-16.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-use-before-initialization-in-prior-statement.js` |
| 15 | `test/staging/sm/Function` | `test/staging/sm/Function/arguments-caller-callee.js` |
| 14 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/constructor-subclassable.js` |
| 13 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/arrow/binding-tests-3.js` |
| 13 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
| 12 | `test/language/statements/with` | `test/language/statements/with/S12.10_A5_T1.js` |
| 11 | `test/language/expressions/assignment` | `test/language/expressions/assignment/11.13.1-1-6-s.js` |
| 11 | `test/staging/sm/extensions` | `test/staging/sm/extensions/arguments-property-access-in-function.js` |
| 11 | `test/staging/sm/lexical-environment` | `test/staging/sm/lexical-environment/block-scoped-functions-hoisted-tdz.js` |
| 10 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-3-2.js` |
| 10 | `test/language/expressions/postfix-decrement` | `test/language/expressions/postfix-decrement/operator-x-postfix-decrement-calls-putvalue-lhs-newvalue--1.js` |
| 10 | `test/language/expressions/postfix-increment` | `test/language/expressions/postfix-increment/S11.3.1_A2.1_T2.js` |
| 10 | `test/staging/sm/expressions` | `test/staging/sm/expressions/optional-chain-class-heritage.js` |
| 9 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 9 | `test/language/statements/for-of` | `test/language/statements/for-of/arguments-mapped-aliasing.js` |
| 8 | `test/language/literals/numeric` | `test/language/literals/numeric/S7.8.3_A4.1_T1.js` |
| 8 | `test/staging/sm/object` | `test/staging/sm/object/method-non-constructor.js` |
| 7 | `test/language/statements/do-while` | `test/language/statements/do-while/S12.6.1_A10.js` |
| 7 | `test/language/statements/switch` | `test/language/statements/switch/scope-lex-generator.js` |
| 7 | `test/language/statements/variable` | `test/language/statements/variable/fn-name-arrow.js` |
| 7 | `test/language/statements/while` | `test/language/statements/while/S12.6.2_A10.js` |
| 6 | `test/built-ins/String/prototype` | `test/built-ins/String/prototype/indexOf/S15.5.4.7_A4_T5.js` |
| 6 | `test/language/block-scope/leave` | `test/language/block-scope/leave/finally-block-let-declaration-only-shadows-outer-parameter-value-2.js` |
| 6 | `test/language/block-scope/shadowing` | `test/language/block-scope/shadowing/catch-parameter-shadowing-var-variable.js` |
| 6 | `test/language/expressions/prefix-increment` | `test/language/expressions/prefix-increment/operator-prefix-increment-x-calls-putvalue-lhs-newvalue--1.js` |
| 6 | `test/language/expressions/prefix-decrement` | `test/language/expressions/prefix-decrement/operator-prefix-decrement-x-calls-putvalue-lhs-newvalue--1.js` |
| 5 | `test/annexB/language/statements` | `test/annexB/language/statements/for-in/nonstrict-initializer.js` |
| 5 | `test/language/statements/for` | `test/language/statements/for/head-init-var-check-empty-inc-empty-completion.js` |
| 5 | `test/staging/sm/String` | `test/staging/sm/String/replace-throws-nonwritable-lastIndex-global.js` |
| 5 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/as-base-value.js` |
| 4 | `test/language/expressions/array` | `test/language/expressions/array/11.1.4_5-6-1.js` |
| 4 | `test/language/expressions/division` | `test/language/expressions/division/S11.5.2_A2.1_T3.js` |
| 4 | `test/language/types/object` | `test/language/types/object/S8.6.2_A5_T3.js` |
| 4 | `test/staging/sm/async-functions` | `test/staging/sm/async-functions/property.js` |
| 4 | `test/staging/sm/global` | `test/staging/sm/global/adding-global-var-nonextensible-error.js` |
| 4 | `test/staging/sm/misc` | `test/staging/sm/misc/unicode-identifier-1d17.js` |
| 3 | `test/built-ins/Object/create` | `test/built-ins/Object/create/15.2.3.5-4-15.js` |
| 3 | `test/language/expressions/addition` | `test/language/expressions/addition/S11.6.1_A2.1_T2.js` |
| 3 | `test/language/expressions/async-arrow-function` | `test/language/expressions/async-arrow-function/async-lineterminator-identifier-throws.js` |

## C. 已忽略（1415，计入分母）

| 数量 | 目录 | 示例 |
|---:|---|---|
| 469 | `test/annexB/language` | `test/annexB/language/eval-code/direct/block-decl-nostrict.js` |
| 347 | `test/language/eval-code` | `test/language/eval-code/direct/arrow-fn-a-following-parameter-is-named-arguments-arrow-func-declare-arguments-assign-incl-def-param-arrow-arguments.js` |
| 234 | `test/staging/sm` | `test/staging/sm/eval/exhaustive-fun-normalcaller-direct-normalcode.js` |
| 192 | `test/language/statements` | `test/language/statements/class/arguments/access.js` |
| 99 | `test/language/expressions` | `test/language/expressions/arrow-function/lexical-supercall-from-immediately-invoked-arrow.js` |
| 15 | `test/built-ins/Object` | `test/built-ins/Object/assign/target-is-sealed-existing-accessor-property.js` |
| 8 | `test/language/computed-property-names` | `test/language/computed-property-names/object/accessor/getter-duplicates.js` |
| 8 | `test/language/function-code` | `test/language/function-code/10.4.3-1-54gs.js` |
| 5 | `test/built-ins/Function` | `test/built-ins/Function/15.3.5.4_2-51gs.js` |
| 5 | `test/language/identifier-resolution` | `test/language/identifier-resolution/S10.2.2_A1_T7.js` |
| 4 | `test/built-ins/ArrayBuffer` | `test/built-ins/ArrayBuffer/allocation-limit.js` |
| 4 | `tools/lint/test` | `tools/lint/test/fixtures/test/frontmatter_invalid_yaml.js` |
| 3 | `test/built-ins/Array` | `test/built-ins/Array/prototype/splice/S15.4.4.12_A6.1_T3.js` |
| 3 | `test/built-ins/JSON` | `test/built-ins/JSON/stringify/replacer-function-object-deleted-property.js` |
| 3 | `test/intl402/DateTimeFormat` | `test/intl402/DateTimeFormat/constructor-calendar-numberingSystem-order.js` |
| 3 | `test/language/reserved-words` | `test/language/reserved-words/ident-name-keyword-accessor.js` |
| 2 | `test/built-ins/Date` | `test/built-ins/Date/prototype/toJSON/non-finite.js` |
| 2 | `test/intl402/Collator` | `test/intl402/Collator/constructor-options-throwing-getters.js` |
| 2 | `test/intl402/NumberFormat` | `test/intl402/NumberFormat/fraction-digit-options-read-once.js` |
| 2 | `test/intl402/PluralRules` | `test/intl402/PluralRules/constructor-options-throwing-getters.js` |
| 1 | `test/built-ins/ArrayIteratorPrototype` | `test/built-ins/ArrayIteratorPrototype/next/next-reads-index-before-length.js` |
| 1 | `test/built-ins/Promise` | `test/built-ins/Promise/prototype/then/context-check-on-entry.js` |
| 1 | `test/built-ins/String` | `test/built-ins/String/S15.5.5.1_A4_T1.js` |
| 1 | `test/language/block-scope` | `test/language/block-scope/syntax/for-in/mixed-values-in-iteration.js` |
| 1 | `test/language/rest-parameters` | `test/language/rest-parameters/with-new-target.js` |
