# 待支持特性清单（ES5，VM 模式）

> 来源：`runner.mjs --mode vm --es5`（wrap-main + 完整沙箱 + 忽略列表）。

当前 ES5：pass 10998 / mismatch 6720 / unsupported 614 /
ignored 35307 / coverage **59.99%**。

已忽略（不实现）：`with`(159)、getter/setter(122)、`super`(81)。

## A. 编译期不支持（614）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 127 | `IR 构建错误：赋值目标缺少绑定` | `test/annexB/language/statements/try/catch-redeclared-var-statement.js` |
| 110 | `M4 不支持的表达式类型: TemplateLiteral` | `test/annexB/built-ins/String/prototype/substr/start-and-length-as-numbers.js` |
| 44 | `IR 构建错误：循环变量缺少绑定` | `test/built-ins/Boolean/prototype/S15.6.3.1_A4.js` |
| 44 | `M4 暂不支持静态方法` | `test/built-ins/Promise/all/resolve-throws-iterator-return-null-or-undefined.js` |
| 37 | `M4 不支持的表达式类型: TaggedTemplateExpression` | `test/built-ins/String/raw/zero-literal-segments.js` |
| 36 | `M4 不支持的表达式类型: YieldExpression` | `test/language/computed-property-names/object/method/generator.js` |
| 35 | `IR 构建错误：delete 仅支持成员表达式` | `test/built-ins/Infinity/S15.1.1.2_A3_T2.js` |
| 32 | `M4 的 ++/-- 仅支持标识符` | `test/built-ins/Array/from/source-array-boundary.js` |
| 22 | `M4 暂不支持 getter / setter` | `test/built-ins/JSON/stringify/value-object-circular.js` |
| 18 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/class/fields-static-class-name-binding-eval.js` |
| 13 | `M4 不支持的表达式类型: Super` | `test/language/expressions/super/call-spread-err-sngl-err-unresolvable.js` |
| 12 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-generator.js` |
| 12 | `IR 构建错误：不支持的表达式 SpreadElement` | `test/language/expressions/new/spread-err-mult-err-unresolvable.js` |
| 11 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 11 | `IR 构建错误：++/-- 目标缺少绑定` | `test/language/expressions/postfix-decrement/eval-nostrict.js` |
| 10 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/obj-prop-__proto__dup.js` |
| 10 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDVG.js` |
| 9 | `M4 不支持的语句类型: WithStatement` | `test/language/statements/with/S12.10_A1.5_T3.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/callexpression.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-obj-iterator-method.js` |
| 2 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-super-elem.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（6720）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 1942 | `test/built-ins/Array/prototype` | `test/built-ins/Array/prototype/concat/15.4.4.4-5-b-iii-3-b-1.js` |
| 540 | `test/built-ins/Object/defineProperty` | `test/built-ins/Object/defineProperty/15.2.3.6-1-4.js` |
| 410 | `test/built-ins/Object/defineProperties` | `test/built-ins/Object/defineProperties/15.2.3.7-1-1.js` |
| 205 | `test/built-ins/String/prototype` | `test/built-ins/String/prototype/charAt/name.js` |
| 195 | `test/built-ins/Date/prototype` | `test/built-ins/Date/prototype/getDate/this-value-non-date.js` |
| 152 | `test/built-ins/Object/create` | `test/built-ins/Object/create/15.2.3.5-1-1.js` |
| 128 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 123 | `test/built-ins/Function/prototype` | `test/built-ins/Function/prototype/apply/argarray-not-object.js` |
| 102 | `test/built-ins/Set/prototype` | `test/built-ins/Set/prototype/add/add.js` |
| 82 | `test/language/statements/function` | `test/language/statements/function/13.0-13-s.js` |
| 75 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 73 | `test/built-ins/DataView/prototype` | `test/built-ins/DataView/prototype/buffer/invoked-as-accessor.js` |
| 70 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-existing-var-update.js` |
| 60 | `test/built-ins/RegExp/prototype` | `test/built-ins/RegExp/prototype/exec/failure-lastindex-access.js` |
| 58 | `test/built-ins/Object/prototype` | `test/built-ins/Object/prototype/extensibility.js` |
| 57 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/big/B.2.3.3.js` |
| 49 | `test/annexB/language/global-code` | `test/annexB/language/global-code/if-decl-else-decl-a-global-existing-fn-update.js` |
| 44 | `test/staging/sm/Array` | `test/staging/sm/Array/for_of_2.js` |
| 44 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/constructor-throw-without-new.js` |
| 43 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-162392.js` |
| 42 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/11.13.2-11-s.js` |
| 37 | `test/built-ins/JSON/parse` | `test/built-ins/JSON/parse/15.12.1.1-0-4.js` |
| 37 | `test/built-ins/Map/prototype` | `test/built-ins/Map/prototype/constructor.js` |
| 36 | `test/built-ins/WeakMap/prototype` | `test/built-ins/WeakMap/prototype/delete/this-not-object-throw-boolean.js` |
| 36 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/constructor-ordering-2.js` |
| 35 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 34 | `test/built-ins/WeakSet/prototype` | `test/built-ins/WeakSet/prototype/add/name.js` |
| 34 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/dflt-params-trailing-comma.js` |
| 28 | `test/language/statements/try` | `test/language/statements/try/12.14-12.js` |
| 27 | `test/staging/sm/extensions` | `test/staging/sm/extensions/arguments-property-access-in-function.js` |
| 25 | `test/built-ins/Object/keys` | `test/built-ins/Object/keys/15.2.3.14-1-4.js` |
| 25 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.4-02.js` |
| 24 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5-0-1.js` |
| 24 | `test/staging/sm/String` | `test/staging/sm/String/normalize-generic.js` |
| 23 | `test/built-ins/Number/prototype` | `test/built-ins/Number/prototype/constructor.js` |
| 23 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-mega-huge-array.js` |
| 22 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 22 | `test/staging/sm/TypedArray` | `test/staging/sm/TypedArray/from_surfaces.js` |
| 19 | `test/built-ins/Object/getOwnPropertyDescriptor` | `test/built-ins/Object/getOwnPropertyDescriptor/15.2.3.3-1-2.js` |
| 19 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/date-constructor-not-called.js` |
| 19 | `test/staging/sm/Function` | `test/staging/sm/Function/configurable-length.js` |
| 18 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-preceding-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 18 | `test/language/expressions/class` | `test/language/expressions/class/method/dflt-params-trailing-comma.js` |
| 18 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 17 | `test/built-ins/Object/seal` | `test/built-ins/Object/seal/configurable-attribute-all-own-properties-set-from-true-to-false-property-are-unaltered.js` |
| 17 | `test/language/statements/for-in` | `test/language/statements/for-in/12.6.4-2.js` |
| 16 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/format/format-fraction-digits.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-closure-get-before-initialization.js` |
| 16 | `test/staging/sm/class` | `test/staging/sm/class/derivedConstructorTDZOffEdge.js` |
| 16 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/keyFor.js` |
| 15 | `test/language/statements/with` | `test/language/statements/with/12.10.1-8-s.js` |
| 15 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-convert-all-arguments.js` |
| 15 | `test/staging/sm/strict` | `test/staging/sm/strict/10.4.2.js` |
| 14 | `test/built-ins/JSON/stringify` | `test/built-ins/JSON/stringify/replacer-array-string-object.js` |
| 14 | `test/language/expressions/assignment` | `test/language/expressions/assignment/8.12.5-3-b_1.js` |
| 14 | `test/staging/sm/expressions` | `test/staging/sm/expressions/binary-literals.js` |
| 13 | `test/built-ins/Array/from` | `test/built-ins/Array/from/Array.from-descriptor.js` |
| 13 | `test/built-ins/Object/getOwnPropertyNames` | `test/built-ins/Object/getOwnPropertyNames/15.2.3.4-4-37.js` |
| 13 | `test/intl402/Collator/prototype` | `test/intl402/Collator/prototype/compare/name.js` |
| 13 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-4-a-4-s.js` |
