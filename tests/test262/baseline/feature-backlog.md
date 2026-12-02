# 待支持特性清单（ES5，VM 模式）

> 来源：`runner.mjs --mode vm --es5`（wrap-main + 完整沙箱）。沙箱已含 `atob`，覆盖率不再被解码失败拉低。

当前 ES5：total 54100 / pass 11073 /
mismatch 6469 / unsupported 1152 / skip 461 / ignored 34945 /
coverage **59.23%**。

## A. 编译期不支持（1152）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 229 | `M4 仅支持块体函数` | `test/annexB/built-ins/Function/createdynfn-no-line-terminator-html-close-comment-params.js` |
| 159 | `M4 不支持的语句类型: WithStatement` | `test/built-ins/String/S15.5.5.1_A4_T1.js` |
| 136 | `IR 构建错误：赋值目标缺少绑定` | `test/annexB/language/statements/try/catch-redeclared-var-statement.js` |
| 122 | `M4 暂不支持 getter / setter` | `test/built-ins/Array/prototype/splice/S15.4.4.12_A6.1_T3.js` |
| 71 | `M4 不支持的表达式类型: Super` | `test/intl402/Collator/subclassing.js` |
| 69 | `M4 不支持的表达式类型: TemplateLiteral` | `test/annexB/language/expressions/template-literal/legacy-octal-escape-sequence-non-strict.js` |
| 55 | `M4 仅支持简单标识符声明（不支持解构）` | `test/built-ins/Array/prototype/toLocaleString/invoke-element-tolocalestring.js` |
| 47 | `M4 不支持的表达式类型: SpreadElement` | `test/annexB/built-ins/String/prototype/substr/start-and-length-as-numbers.js` |
| 43 | `M4 暂不支持静态方法` | `test/built-ins/Promise/all/resolve-throws-iterator-return-null-or-undefined.js` |
| 35 | `M4 不支持的表达式类型: TaggedTemplateExpression` | `test/built-ins/String/raw/zero-literal-segments.js` |
| 34 | `IR 构建错误：delete 仅支持成员表达式` | `test/built-ins/Infinity/S15.1.1.2_A3_T2.js` |
| 32 | `M4 的 ++/-- 仅支持标识符` | `test/built-ins/Array/from/source-array-boundary.js` |
| 29 | `M4 不支持的表达式类型: YieldExpression` | `test/language/computed-property-names/object/method/generator.js` |
| 19 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/class/fields-static-class-name-binding.js` |
| 14 | `IR 构建错误：循环变量缺少绑定` | `test/built-ins/Boolean/prototype/S15.6.3.1_A4.js` |
| 12 | `IR 构建错误：++/-- 目标缺少绑定` | `test/language/expressions/postfix-decrement/arguments-nostrict.js` |
| 10 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-getter.js` |
| 9 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDirectInvoke.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/callexpression.js` |
| 7 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 5 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/obj-prop-__proto__dup.js` |
| 3 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-obj-iterator-method.js` |
| 2 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-tdz.js` |

## B. 运行期语义差异（6469）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 1943 | `test/built-ins/Array/prototype` | `test/built-ins/Array/prototype/concat/15.4.4.4-5-c-i-1.js` |
| 543 | `test/built-ins/Object/defineProperty` | `test/built-ins/Object/defineProperty/15.2.3.6-1-4.js` |
| 409 | `test/built-ins/Object/defineProperties` | `test/built-ins/Object/defineProperties/15.2.3.7-1.js` |
| 205 | `test/built-ins/String/prototype` | `test/built-ins/String/prototype/charAt/name.js` |
| 195 | `test/built-ins/Date/prototype` | `test/built-ins/Date/prototype/getDate/this-value-non-date.js` |
| 152 | `test/built-ins/Object/create` | `test/built-ins/Object/create/15.2.3.5-1.js` |
| 128 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 122 | `test/built-ins/Function/prototype` | `test/built-ins/Function/prototype/apply/S15.3.4.3_A5_T3.js` |
| 103 | `test/built-ins/Set/prototype` | `test/built-ins/Set/prototype/add/add.js` |
| 82 | `test/language/statements/function` | `test/language/statements/function/13.0-13-s.js` |
| 73 | `test/built-ins/DataView/prototype` | `test/built-ins/DataView/prototype/buffer/invoked-as-accessor.js` |
| 72 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 70 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-existing-var-update.js` |
| 60 | `test/built-ins/RegExp/prototype` | `test/built-ins/RegExp/prototype/exec/failure-g-lastindex-reset.js` |
| 57 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/big/B.2.3.3.js` |
| 55 | `test/built-ins/Object/prototype` | `test/built-ins/Object/prototype/extensibility.js` |
| 49 | `test/annexB/language/global-code` | `test/annexB/language/global-code/if-decl-else-decl-a-global-existing-fn-no-init.js` |
| 44 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/11.13.2-10-s.js` |
| 37 | `test/built-ins/JSON/parse` | `test/built-ins/JSON/parse/15.12.1.1-0-4.js` |
| 37 | `test/built-ins/Map/prototype` | `test/built-ins/Map/prototype/clear/clear.js` |
| 37 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-503860.js` |
| 36 | `test/built-ins/WeakMap/prototype` | `test/built-ins/WeakMap/prototype/delete/this-not-object-throw-boolean.js` |
| 34 | `test/built-ins/WeakSet/prototype` | `test/built-ins/WeakSet/prototype/add/does-not-have-weaksetdata-internal-slot-weakset-prototype.js` |
| 34 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 29 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 28 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 27 | `test/staging/sm/extensions` | `test/staging/sm/extensions/arraybuffer-prototype.js` |
| 25 | `test/built-ins/Object/keys` | `test/built-ins/Object/keys/15.2.3.14-1-4.js` |
| 25 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/from/call-from-with-different-this.js` |
| 24 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5_7-3-1.js` |
| 20 | `test/built-ins/Number/prototype` | `test/built-ins/Number/prototype/constructor.js` |
| 20 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/ArrowFunction_restricted-properties.js` |
| 19 | `test/built-ins/Object/getOwnPropertyDescriptor` | `test/built-ins/Object/getOwnPropertyDescriptor/15.2.3.3-1-2.js` |
| 18 | `test/built-ins/Object/seal` | `test/built-ins/Object/seal/object-seal-o-is-a-boolean-object.js` |
| 18 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-preceding-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 18 | `test/language/expressions/class` | `test/language/expressions/class/method/dflt-params-trailing-comma.js` |
| 18 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 17 | `test/built-ins/JSON/stringify` | `test/built-ins/JSON/stringify/length.js` |
| 17 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/date-constructor-not-called.js` |
| 17 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/constructor/prop-desc.js` |
| 17 | `test/language/statements/for-in` | `test/language/statements/for-in/12.6.4-2.js` |
| 17 | `test/staging/sm/Function` | `test/staging/sm/Function/configurable-length.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-use-before-initialization-in-prior-statement.js` |
| 16 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-crockford-01.js` |
| 15 | `test/language/statements/with` | `test/language/statements/with/12.10.1-12-s.js` |
| 14 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/15.10.7.5-01.js` |
| 13 | `test/built-ins/Promise/prototype` | `test/built-ins/Promise/prototype/catch/invokes-then.js` |
| 13 | `test/built-ins/Promise/race` | `test/built-ins/Promise/race/ctx-non-ctor.js` |
| 13 | `test/language/expressions/assignment` | `test/language/expressions/assignment/11.13.1-1-6-s.js` |
| 13 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 13 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-3-2.js` |
| 13 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.5-01.js` |
| 12 | `test/built-ins/Array/from` | `test/built-ins/Array/from/Array.from-name.js` |
| 12 | `test/built-ins/Boolean/prototype` | `test/built-ins/Boolean/prototype/toString/S15.6.4.2_A2_T2.js` |
| 12 | `test/built-ins/Object/isFrozen` | `test/built-ins/Object/isFrozen/15.2.3.12-2-a-2.js` |
| 12 | `test/built-ins/Promise/all` | `test/built-ins/Promise/all/invoke-resolve-get-once-multiple-calls.js` |
| 12 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
| 12 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-convert-all-arguments.js` |
| 12 | `test/staging/sm/expressions` | `test/staging/sm/expressions/destructuring-array-default-function-nested.js` |
| 11 | `test/intl402/PluralRules/prototype` | `test/intl402/PluralRules/prototype/select/non-finite.js` |

## 建议顺序

1. A 类批量语法：with、解构、getter/setter、super、模板、spread 等。
2. B 类内置原型方法：Array/String/Object.defineProperty 等宿主互操作。
3. eval / new.target / with 等需运行时作用域注入，最后处理或进忽略列表。
