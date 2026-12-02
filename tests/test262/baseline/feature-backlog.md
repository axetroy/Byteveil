# 待支持特性清单（来自 ES5 差分基线）

> 来源：`runner.mjs --mode vm --es5` 全量结果。仅统计，不修改引擎。
>
> 当前 ES5：total 54100 / pass 4840 / mismatch 12549 / unsupported 1305 /
> ignored 34945（非 ES5，不计入）/ coverage 25.89%。

## A. 编译期不支持（unsupported，1305）

这些是 **VM 编译器/IR 还不会处理** 的语法或语句，最优先修（修完即可从 unsupported 转入可测）。

| 数量 | 错误 / 特性 | 示例 |
|---:|---|---|
| 229 | `M4 仅支持块体函数` | `test/annexB/built-ins/Function/createdynfn-no-line-terminator-html-close-comment-params.js` |
| 159 | `M4 不支持的语句类型: WithStatement` | `test/built-ins/String/S15.5.5.1_A4_T1.js` |
| 133 | `IR 构建错误：赋值目标缺少绑定` | `test/annexB/language/statements/try/catch-redeclared-var-statement.js` |
| 122 | `M4 暂不支持 getter / setter` | `test/built-ins/Array/prototype/splice/S15.4.4.12_A6.1_T3.js` |
| 71 | `M4 不支持的表达式类型: Super` | `test/intl402/Collator/subclassing.js` |
| 69 | `M4 不支持的表达式类型: TemplateLiteral` | `test/annexB/language/expressions/template-literal/legacy-octal-escape-sequence-non-strict.js` |
| 55 | `M4 仅支持简单标识符声明（不支持解构）` | `test/built-ins/Array/prototype/toLocaleString/invoke-element-tolocalestring.js` |
| 47 | `M4 不支持的表达式类型: SpreadElement` | `test/annexB/built-ins/String/prototype/substr/start-and-length-as-numbers.js` |
| 44 | `IR 构建错误：M4 不支持的赋值目标或复合赋值` | `test/built-ins/Array/prototype/filter/15.4.4.20-9-c-iii-1-2.js` |
| 43 | `M4 暂不支持静态方法` | `test/built-ins/Promise/all/resolve-throws-iterator-return-null-or-undefined.js` |
| 35 | `M4 不支持的表达式类型: TaggedTemplateExpression` | `test/built-ins/String/raw/zero-literal-segments.js` |
| 34 | `IR 构建错误：delete 仅支持成员表达式` | `test/built-ins/Infinity/S15.1.1.2_A3_T2.js` |
| 32 | `M4 的 ++/-- 仅支持标识符` | `test/built-ins/Array/from/source-array-boundary.js` |
| 29 | `M4 不支持的表达式类型: YieldExpression` | `test/language/computed-property-names/object/method/generator.js` |
| 19 | `IR 构建错误：不支持的复合赋值 &=` | `test/language/expressions/compound-assignment/11.13.2-20-s.js` |
| 19 | `IR 构建错误：不支持的复合赋值 >>>=` | `test/language/expressions/compound-assignment/11.13.2-15-s.js` |
| 19 | `M4 仅支持方法定义（不支持类字段）` | `test/staging/sm/class/fields-static-class-name-binding.js` |
| 18 | `IR 构建错误：不支持的复合赋值 >>=` | `test/language/expressions/compound-assignment/11.13.2-18-s.js` |
| 18 | `IR 构建错误：不支持的复合赋值 |=` | `test/language/expressions/compound-assignment/11.13.2-22-s.js` |
| 18 | `IR 构建错误：不支持的复合赋值 ^=` | `test/language/expressions/compound-assignment/11.13.2-21-s.js` |
| 18 | `IR 构建错误：不支持的复合赋值 <<=` | `test/language/expressions/compound-assignment/11.13.2-17-s.js` |
| 14 | `IR 构建错误：循环变量缺少绑定` | `test/built-ins/Boolean/prototype/S15.6.3.1_A4.js` |
| 12 | `IR 构建错误：++/-- 目标缺少绑定` | `test/language/expressions/postfix-decrement/arguments-nostrict.js` |
| 10 | `M4 暂不支持计算方法名` | `test/language/computed-property-names/class/method/constructor-can-be-getter.js` |
| 9 | `M4 不支持的表达式类型: MetaProperty` | `test/staging/sm/class/newTargetDirectInvoke.js` |
| 7 | `Assigning to rvalue` | `test/annexB/language/expressions/assignmenttargettype/cover-callexpression-and-asyncarrowhead.js` |
| 6 | `IR 构建错误：finally 内暂不支持 return` | `test/language/statements/for-in/return-from-finally.js` |
| 5 | `M4 不支持的赋值目标` | `test/language/expressions/assignment/destructuring/default-expr-throws-iterator-return-is-not-callable.js` |
| 3 | `M4 暂不支持箭头函数中的 arguments` | `test/language/arguments-object/mapped/nonconfigurable-descriptors-define-failure.js` |
| 3 | `IR 验证失败：块 2 引用了未知绑定 0` | `test/language/statements/for-of/head-expr-to-obj.js` |
| 2 | `M4 不支持的表达式类型: ChainExpression` | `test/staging/sm/expressions/optional-chain-tdz.js` |
| 2 | `IR 构建错误：不支持的复合赋值 &&=` | `test/staging/sm/expressions/short-circuit-compound-assignment-const.js` |
| 1 | `IR 构建错误：不支持的复合赋值 ??=` | `test/staging/sm/expressions/short-circuit-compound-assignment-anon-fns.js` |

## B. 运行期语义差异（mismatch，12549）

这些能编译，但 VM 执行结果/异常与原生不一致。按用例目录归类（特性区域）。

| 数量 | 目录 / 特性区域 | 示例 |
|---:|---|---|
| 2006 | `test/built-ins/Array/prototype` | `test/built-ins/Array/prototype/concat/15.4.4.4-5-b-iii-3-b-1.js` |
| 740 | `test/built-ins/String/prototype` | `test/built-ins/String/prototype/charAt/S15.5.4.4_A11.js` |
| 666 | `test/built-ins/Object/defineProperty` | `test/built-ins/Object/defineProperty/15.2.3.6-0-2.js` |
| 614 | `test/built-ins/Object/defineProperties` | `test/built-ins/Object/defineProperties/15.2.3.7-1-4.js` |
| 333 | `test/annexB/language/eval-code` | `test/annexB/language/eval-code/direct/func-block-decl-eval-func-existing-fn-no-init.js` |
| 332 | `test/built-ins/Date/prototype` | `test/built-ins/Date/prototype/getDate/this-value-non-date.js` |
| 313 | `test/built-ins/Object/create` | `test/built-ins/Object/create/15.2.3.5-0-2.js` |
| 224 | `test/built-ins/Object/getOwnPropertyDescriptor` | `test/built-ins/Object/getOwnPropertyDescriptor/15.2.3.3-2-10.js` |
| 200 | `test/language/expressions/object` | `test/language/expressions/object/11.1.5-0-1.js` |
| 196 | `test/built-ins/Function/prototype` | `test/built-ins/Function/prototype/apply/S15.3.4.3_A3_T4.js` |
| 173 | `test/built-ins/RegExp/prototype` | `test/built-ins/RegExp/prototype/exec/S15.10.6.2_A1_T10.js` |
| 144 | `test/language/statements/function` | `test/language/statements/function/13.0-12-s.js` |
| 136 | `test/built-ins/Set/prototype` | `test/built-ins/Set/prototype/add/does-not-have-setdata-internal-slot-map.js` |
| 107 | `test/built-ins/Number/prototype` | `test/built-ins/Number/prototype/15.7.3.1-2.js` |
| 103 | `test/built-ins/Object/prototype` | `test/built-ins/Object/prototype/constructor/S15.2.4.1_A1_T2.js` |
| 101 | `test/annexB/language/function-code` | `test/annexB/language/function-code/block-decl-func-existing-var-update.js` |
| 99 | `test/language/expressions/compound-assignment` | `test/language/expressions/compound-assignment/11.13.2-11-s.js` |
| 86 | `test/built-ins/DataView/prototype` | `test/built-ins/DataView/prototype/buffer/invoked-as-accessor.js` |
| 74 | `test/language/statements/class` | `test/language/statements/class/arguments/default-constructor.js` |
| 69 | `test/language/expressions/assignment` | `test/language/expressions/assignment/8.12.5-3-b_2.js` |
| 69 | `test/language/literals/numeric` | `test/language/literals/numeric/legacy-octal-integer.js` |
| 66 | `test/built-ins/Object/seal` | `test/built-ins/Object/seal/configurable-attribute-all-own-properties-set-from-true-to-false-property-are-unaltered.js` |
| 62 | `test/annexB/built-ins/String` | `test/annexB/built-ins/String/prototype/big/B.2.3.3.js` |
| 58 | `test/staging/sm/regress` | `test/staging/sm/regress/regress-373843.js` |
| 57 | `test/annexB/language/global-code` | `test/annexB/language/global-code/block-decl-global-existing-var-no-init.js` |
| 57 | `test/built-ins/Object/isFrozen` | `test/built-ins/Object/isFrozen/15.2.3.12-0-2.js` |
| 56 | `test/language/statements/try` | `test/language/statements/try/12.14-10.js` |
| 54 | `test/built-ins/JSON/parse` | `test/built-ins/JSON/parse/15.12.1.1-0-3.js` |
| 53 | `test/language/statements/for` | `test/language/statements/for/12.6.3_2-3-a-ii-11.js` |
| 51 | `test/built-ins/Object/keys` | `test/built-ins/Object/keys/15.2.3.14-0-1.js` |
| 48 | `test/built-ins/Map/prototype` | `test/built-ins/Map/prototype/clear/map-data-list-is-preserved.js` |
| 48 | `test/language/literals/regexp` | `test/language/literals/regexp/7.8.5-1.js` |
| 45 | `test/staging/sm/Array` | `test/staging/sm/Array/array-length-set-during-for-in.js` |
| 40 | `test/language/arguments-object/mapped` | `test/language/arguments-object/mapped/mapped-arguments-nonconfigurable-3.js` |
| 40 | `test/staging/sm/RegExp` | `test/staging/sm/RegExp/15.10.7.5-01.js` |
| 39 | `test/built-ins/WeakMap/prototype` | `test/built-ins/WeakMap/prototype/delete/this-not-object-throw-boolean.js` |
| 39 | `test/built-ins/WeakSet/prototype` | `test/built-ins/WeakSet/prototype/add/does-not-have-weaksetdata-internal-slot-weakset-prototype.js` |
| 39 | `test/language/eval-code/direct` | `test/language/eval-code/direct/arrow-fn-a-following-parameter-is-named-arguments-arrow-func-declare-arguments-assign.js` |
| 39 | `test/language/expressions/greater-than` | `test/language/expressions/greater-than/11.8.2-3.js` |
| 37 | `test/built-ins/Object/isExtensible` | `test/built-ins/Object/isExtensible/15.2.3.13-1-2.js` |
| 37 | `test/language/expressions/instanceof` | `test/language/expressions/instanceof/prototype-getter-with-primitive.js` |
| 37 | `test/language/expressions/less-than-or-equal` | `test/language/expressions/less-than-or-equal/11.8.3-2.js` |
| 37 | `test/language/statements/for-in` | `test/language/statements/for-in/cptn-decl-abrupt-empty.js` |
| 36 | `test/built-ins/Object/preventExtensions` | `test/built-ins/Object/preventExtensions/15.2.3.10-1-3.js` |
| 36 | `test/staging/sm/strict` | `test/staging/sm/strict/10.6.js` |
| 34 | `test/language/expressions/division` | `test/language/expressions/division/S11.5.2_A1.js` |
| 34 | `test/language/expressions/greater-than-or-equal` | `test/language/expressions/greater-than-or-equal/S11.8.4_A2.3_T1.js` |
| 34 | `test/language/expressions/left-shift` | `test/language/expressions/left-shift/S11.7.1_A3_T1.1.js` |
| 34 | `test/staging/sm/extensions` | `test/staging/sm/extensions/arraybuffer-prototype.js` |
| 33 | `test/language/expressions/less-than` | `test/language/expressions/less-than/S11.8.1_A2.4_T1.js` |
| 33 | `test/language/expressions/unsigned-right-shift` | `test/language/expressions/unsigned-right-shift/S11.7.3_A2.4_T2.js` |
| 32 | `test/language/expressions/addition` | `test/language/expressions/addition/S11.6.1_A1.js` |
| 32 | `test/language/literals/string` | `test/language/literals/string/legacy-octal-escape-sequence.js` |
| 32 | `test/staging/sm/JSON` | `test/staging/sm/JSON/parse-number-syntax.js` |
| 31 | `test/built-ins/Object/isSealed` | `test/built-ins/Object/isSealed/15.2.3.11-0-2.js` |
| 31 | `test/language/expressions/delete` | `test/language/expressions/delete/11.4.1-4-a-3-s.js` |
| 31 | `test/language/statements/for-of` | `test/language/statements/for-of/arguments-unmapped.js` |
| 30 | `test/language/expressions/call` | `test/language/expressions/call/11.2.3-3_5.js` |
| 30 | `test/language/expressions/multiplication` | `test/language/expressions/multiplication/S11.5.1_A3_T1.1.js` |
| 29 | `test/built-ins/JSON/stringify` | `test/built-ins/JSON/stringify/name.js` |

## C. mismatch 错误模式

| 数量 | 错误首行 | 示例 |
|---:|---|---|
| 12549 | `assert 失败(assert.js 行)` | `test/annexB/built-ins/Date/prototype/getYear/nan.js` |

## 建议顺序

1. **A 类批量语法**（如复合赋值、++/-- 非标识符、delete 非成员、解构声明、getter/setter）：
   一处实现可覆盖大量用例。
2. **B 类中占比最高的内置对象原型方法**（Array/String/Object.defineProperty 等）：
   多为宿主互操作细节，逐个修可快速提升 pass。
3. **eval / with / new.target 等语义**：需运行时作用域注入，成本高，最后处理或进忽略列表。
