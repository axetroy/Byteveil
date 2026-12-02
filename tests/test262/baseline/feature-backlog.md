# 待支持特性清单（ES5，VM 模式）

> 来源：`runner.mjs --mode vm --es5`（wrap-main + 完整沙箱 + 忽略列表）。

当前 ES5：pass 11136 / mismatch 6889 / unsupported 294 /
ignored 35320 / coverage **60.79%**。

已忽略（不实现）：`with`(159)、getter/setter(122)、`super`(94)。

## A. 编译期不支持（294）

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 45 | `M4 暂不支持静态方法` | `test/built-ins/Promise/all/resolve-throws-iterator-return-null-or-undefined.js` |
| 39 | `IR 构建错误：delete 仅支持成员表达式` | `test/built-ins/Infinity/S15.1.1.2_A3_T2.js` |
| 36 | `M4 不支持的表达式类型: YieldExpression` | `test/language/computed-property-names/object/method/generator.js` |
| 32 | `M4 的 ++/-- 仅支持标识符` | `test/built-ins/Array/from/source-array-boundary.js` |
| 21 | `M4 暂不支持 getter / setter` | `test/built-ins/JSON/stringify/value-object-circular.js` |
| 18 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/class/fields-static-class-name-binding-eval.js` |
| 14 | `IR 构建错误：循环变量缺少绑定` | `test/built-ins/Boolean/prototype/S15.6.3.1_A4.js` |
| 12 | `IR 构建错误：不支持的表达式 SpreadElement` | `test/language/expressions/new/spread-err-mult-err-unresolvable.js` |
| 11 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 11 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-generator.js` |
| 10 | `M4 不支持的语句类型: WithStatement` | `test/language/statements/with/S12.10_A1.6_T3.js` |
| 10 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDVG.js` |
| 9 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 8 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/cover-callexpression-and-asyncarrowhead.js` |
| 4 | `M4 不支持的表达式类型: Super` | `test/staging/sm/class/superPropSkips.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-to-obj.js` |
| 3 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-tdz.js` |
| 1 | `M4 不支持的对象参数属性类型` | `test/staging/sm/expressions/destructuring-object-__proto__-1.js` |

## B. 运行期语义差异（6889）

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 1942 | `test/built-ins/Array/prototype` | `test/built-ins/Array/prototype/concat/15.4.4.4-5-c-i-1.js` |
| 540 | `test/built-ins/Object/defineProperty` | `test/built-ins/Object/defineProperty/15.2.3.6-1.js` |
| 410 | `test/built-ins/Object/defineProperties` | `test/built-ins/Object/defineProperties/15.2.3.7-2-1.js` |
| 212 | `test/built-ins/Date/prototype` | `test/built-ins/Date/prototype/getDate/this-value-non-date.js` |
| 206 | `test/built-ins/String/prototype` | `test/built-ins/String/prototype/charAt/S15.5.4.4_A1.1.js` |
| 152 | `test/built-ins/Object/create` | `test/built-ins/Object/create/15.2.3.5-2-1.js` |
| 128 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 123 | `test/built-ins/Function/prototype` | `test/built-ins/Function/prototype/apply/argarray-not-object.js` |
| 102 | `test/built-ins/Set/prototype` | `test/built-ins/Set/prototype/add/does-not-have-setdata-internal-slot-map.js` |
| 83 | `test/language/statements/function` | `test/language/statements/function/13.0-13-s.js` |
| 79 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 73 | `test/built-ins/DataView/prototype` | `test/built-ins/DataView/prototype/buffer/invoked-as-accessor.js` |
| 71 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-existing-var-update.js` |
| 60 | `test/built-ins/RegExp/prototype` | `test/built-ins/RegExp/prototype/exec/failure-lastindex-access.js` |
| 58 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/big/B.2.3.3.js` |
| 58 | `test/built-ins/Object/prototype` | `test/built-ins/Object/prototype/hasOwnProperty/8.12.1-1_27.js` |
| 49 | `test/annexB/language/global-code` | `test/annexB/language/global-code/if-decl-else-decl-a-global-existing-fn-update.js` |
| 49 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 48 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/constructor-ordering-2.js` |
| 47 | `test/staging/sm/Iterator` | `test/staging/sm/Iterator/from/call-from-with-different-this.js` |
| 47 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-459085.js` |
| 45 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/11.13.2-10-s.js` |
| 37 | `test/built-ins/JSON/parse` | `test/built-ins/JSON/parse/15.12.1.1-0-4.js` |
| 37 | `test/built-ins/Map/prototype` | `test/built-ins/Map/prototype/clear/length.js` |
| 36 | `test/built-ins/WeakMap/prototype` | `test/built-ins/WeakMap/prototype/delete/this-not-object-throw-boolean.js` |
| 35 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 34 | `test/built-ins/WeakSet/prototype` | `test/built-ins/WeakSet/prototype/add/name.js` |
| 34 | `test/language/expressions/arrow-function` | `test/language/expressions/arrow-function/arrow/concisebody-lookahead-assignmentexpression-1.js` |
| 29 | `test/staging/sm/Function` | `test/staging/sm/Function/arrow-has-duplicated.js` |
| 28 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 28 | `test/staging/sm/extensions` | `test/staging/sm/extensions/array-length-protochange.js` |
| 27 | `test/staging/sm/object` | `test/staging/sm/object/15.2.3.4-02.js` |
| 27 | `test/staging/sm/String` | `test/staging/sm/String/normalize-generic.js` |
| 25 | `test/built-ins/Object/keys` | `test/built-ins/Object/keys/15.2.3.14-1-5.js` |
| 25 | `test/staging/sm/TypedArray` | `test/staging/sm/TypedArray/from_surfaces.js` |
| 24 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5_7-3-1.js` |
| 23 | `test/built-ins/Number/prototype` | `test/built-ins/Number/prototype/constructor.js` |
| 22 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 21 | `test/intl402/DateTimeFormat/prototype` | `test/intl402/DateTimeFormat/prototype/format/date-constructor-not-called.js` |
| 21 | `test/intl402/NumberFormat/prototype` | `test/intl402/NumberFormat/prototype/format/format-fraction-digits.js` |
| 21 | `test/language/statements/let` | `test/language/statements/let/block-local-closure-get-before-initialization.js` |
| 20 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-octal-syntax-error.js` |
| 19 | `test/built-ins/Object/getOwnPropertyDescriptor` | `test/built-ins/Object/getOwnPropertyDescriptor/15.2.3.3-1-2.js` |
| 19 | `test/staging/sm/class` | `test/staging/sm/class/derivedConstructorTDZOffEdge.js` |
| 18 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-preceding-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 18 | `test/language/expressions/class` | `test/language/expressions/class/method/params-trailing-comma-multiple.js` |
| 18 | `test/language/statements/for-in` | `test/language/statements/for-in/12.6.4-2.js` |
| 17 | `test/built-ins/Object/seal` | `test/built-ins/Object/seal/object-seal-all-own-properties-of-o-are-already-non-configurable.js` |
| 17 | `test/language/expressions/tagged-template` | `test/language/expressions/tagged-template/cache-differing-expressions.js` |
| 17 | `test/staging/sm/Proxy` | `test/staging/sm/Proxy/define-writable-as-non-writable.js` |
| 17 | `test/staging/sm/Symbol` | `test/staging/sm/Symbol/keyFor.js` |
| 16 | `test/language/expressions/assignment` | `test/language/expressions/assignment/8.12.5-3-b_1.js` |
| 16 | `test/language/statements/const` | `test/language/statements/const/block-local-closure-get-before-initialization.js` |
| 16 | `test/staging/sm/Date` | `test/staging/sm/Date/constructor-convert-all-arguments.js` |
| 16 | `test/staging/sm/strict` | `test/staging/sm/strict/10.4.2.js` |
| 15 | `test/staging/sm/expressions` | `test/staging/sm/expressions/destructuring-array-default-simple.js` |
| 14 | `test/built-ins/JSON/stringify` | `test/built-ins/JSON/stringify/name.js` |
| 14 | `test/built-ins/Object/getOwnPropertyNames` | `test/built-ins/Object/getOwnPropertyNames/15.2.3.4-4-37.js` |
| 14 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-4-a-4-s.js` |
| 14 | `test/language/expressions/function` | `test/language/expressions/function/dflt-params-trailing-comma.js` |
