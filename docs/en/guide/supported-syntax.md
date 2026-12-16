# Supported Syntax

This page lists JavaScript syntax support by ECMAScript version, followed by an explicit unsupported list and known limitations.

> **Parsing is not execution.** Byteveil parses standard ECMAScript with Acorn (`ecmaVersion: latest`), but only syntax marked ✅ is compiled to bytecode and executed by the VM. Targets using 🟡/❌ syntax are rejected during eligibility analysis (build error) or kept native with `fallback: "native"`.

**Legend**

- ✅ Fully supported: complete semantics, covered by unit / differential tests
- 🟡 Partially supported: usable with the listed limitation
- ❌ Unsupported: virtualization is refused (kept native or reported as an error)

## At a glance

**✅ Fully supported**

- Variables: `var` / `let` / `const`
- Literals: number (including `1_000`), string, boolean, `null`, `undefined`, `BigInt`, object, array, regex
- Operators: `+ - * / % **`, `=== !== == != < > <= >=`, `&& || ??`, bitwise `& | ^ << >> >>> ~`, unary `- + ! typeof void delete`, `instanceof`, `in`, assignments including `+= -= *= /= %= **= &= |= ^= <<= >>= >>>= &&= ||= ??=`, `++`/`--`, comma, optional chaining `?.`
- Control flow: `if/else`, `while`, `do...while`, `for(;;)`, `for...in`, `for...of` (destructuring / `for await`), `switch`, `break`/`continue` (with labels), `return`, `throw`, `try/catch/finally`, `using` / `await using`, conditional expressions
- Functions: declarations / expressions, arrow functions, default / rest / destructured parameters, `async/await`, generators `function*` / `yield` / `yield*`, async generators
- Objects / classes: object and array literals (including spread), member access, method calls, `this`, `class` (constructor, instance/static methods, fields, `extends`/`super`, getters/setters, private fields/methods/accessors, computed names, `static {}`), `new`
- Modules: static `import` (as host globals), `export` (preserved), `import.meta`, dynamic `import()`
- Outer variables: module-level `const` / `let` / `var` / `function` / `class` / `import` bindings (live accessor bridge, see Known limitations)
- Meta: `new.target`
- Other: optional catch binding, `debugger` (no-op), template / tagged templates, `#!` hashbang (parse level), ES2023–2025 host APIs
- 🟡 `arguments`: no parameter aliasing

**❌ Unsupported**

- Statements: `with`
- Dynamic code: `eval` / the `Function` constructor. A function that references `eval` (direct or indirect) or calls / constructs `Function` is not virtualized; entry points obtained at runtime (for example `globalThis["ev" + "al"]`) throw `EvalError` from the VM call guard
- Top-level `await` (the VM uses a function entry model)
- Proposals: decorators, `import defer` / `import source`

## ES5

| Syntax                              | Status | Notes                                                        |
| ----------------------------------- | ------ | ------------------------------------------------------------ |
| `var`                               | ✅     |                                                              |
| Identifiers / literals              | ✅     |                                                              |
| Regex literal `/re/`                | ✅     |                                                              |
| Unary `- + ! typeof void`           | ✅     |                                                              |
| Unary `~`                           | ✅     |                                                              |
| Unary `delete`                      | ✅     |                                                              |
| Binary `+ - * / %`                  | ✅     |                                                              |
| Binary `=== !== == != < > <= >=`    | ✅     |                                                              |
| Bitwise `& ^ << >> >>>`             | ✅     |                                                              |
| `instanceof` / `in`                 | ✅     |                                                              |
| Logical and / or                    | ✅     |                                                              |
| Assignment and compound assignment  | ✅     |                                                              |
| Increment / decrement               | ✅     |                                                              |
| Member `a.b` / `a[b]`               | ✅     |                                                              |
| Calls `fn()` / `obj.method()`       | ✅     |                                                              |
| Conditional `?:`                    | ✅     |                                                              |
| Comma operator                      | ✅     |                                                              |
| `this`                              | ✅     |                                                              |
| Object / array literals             | ✅     |                                                              |
| `if / else`, `while`, `for(;;)`     | ✅     |                                                              |
| `do...while`                        | ✅     |                                                              |
| `switch`                            | ✅     |                                                              |
| `break` / `continue`                | ✅     |                                                              |
| `return` / `throw`                  | ✅     |                                                              |
| `try / catch / finally`             | ✅     |                                                              |
| `with`                              | ❌     |                                                              |
| `debugger`                          | ✅     | no-op                                                        |
| Function declarations / expressions | ✅     |                                                              |
| `new` with host constructors        | ✅     |                                                              |
| `eval` / `Function`                 | ❌     | virtualization refused; runtime entry points throw EvalError |
| `arguments`                         | 🟡     | no parameter aliasing                                        |

## ES2015 (ES6)

| Syntax                             | Status | Notes                              |
| ---------------------------------- | ------ | ---------------------------------- |
| `let` / `const`                    | ✅     |                                    |
| Default parameters                 | ✅     |                                    |
| Rest parameters                    | ✅     |                                    |
| Destructured parameters            | ✅     |                                    |
| Destructured declarations          | ✅     |                                    |
| Arrow functions                    | ✅     | nested / inside compiled functions |
| Template strings                   | ✅     |                                    |
| Spread / rest                      | ✅     |                                    |
| `class` declarations / expressions | ✅     |                                    |
| `new` on VM classes                | ✅     |                                    |
| Computed property names            | ✅     |                                    |
| Object method shorthand            | ✅     |                                    |
| Getters / setters                  | ✅     |                                    |
| `static` methods / fields          | ✅     |                                    |
| `extends` / `super`                | ✅     |                                    |
| Generators `function*` / `yield`   | ✅     |                                    |
| `for...in` / `for...of`            | ✅     |                                    |
| ESM `import` / `export`            | ✅     |                                    |
| Dynamic `import()`                 | ✅     |                                    |
| `new.target`                       | ✅     |                                    |
| `import.meta`                      | ✅     |                                    |
| `Symbol`                           | ✅     |                                    |

## ES2016 – ES2017

| Syntax                      | Status |
| --------------------------- | ------ |
| `**`                        | ✅     |
| `Array.prototype.includes`  | ✅     |
| `async` / `await`           | ✅     |
| `Object.entries` / `values` | ✅     |

## ES2018 – ES2019

| Syntax                      | Status |
| --------------------------- | ------ |
| Object / array spread       | ✅     |
| Async iteration `for await` | ✅     |
| `Promise.prototype.finally` | ✅     |
| Optional catch binding      | ✅     |
| `Array.flat` / `flatMap`    | ✅     |
| `Object.fromEntries`        | ✅     |

## ES2020 – ES2021

| Syntax                           | Status |
| -------------------------------- | ------ |
| Optional chaining `?.`           | ✅     |
| Nullish coalescing `??`          | ✅     |
| `BigInt`                         | ✅     |
| `Promise.allSettled`             | ✅     |
| Numeric separators               | ✅     |
| Logical assignment               | ✅     |
| `Promise.any` / `AggregateError` | ✅     |

## ES2022

| Syntax                      | Status | Notes                |
| --------------------------- | ------ | -------------------- |
| Class fields                | ✅     |                      |
| Private fields              | ✅     |                      |
| Private methods / accessors | ✅     |                      |
| Static blocks               | ✅     |                      |
| Computed class member names | ✅     |                      |
| Top-level `await`           | ❌     | function entry model |
| `at()` / `Object.hasOwn`    | ✅     |                      |

## ES2023 – ES2025

| Syntax / feature                                                  | Status |
| ----------------------------------------------------------------- | ------ |
| Hashbang `#!`                                                     | ✅     |
| `findLast` / `toSorted` and other new array/string methods        | ✅     |
| `Object.groupBy` and other new host methods                       | ✅     |
| `Array.fromAsync`, `Promise.withResolvers`                        | ✅     |
| `String.prototype.isWellFormed` / `toWellFormed`                  | ✅     |
| `using` / `await using`                                           | ✅     |
| `Float16Array`, `RegExp.escape`, `Promise.try`                    | ✅     |
| Iterator helpers (`map` / `filter` / `take` / `drop` / …)         | ✅     |
| `Set` methods (`union` / `intersection` / `difference` / …)       | ✅     |
| `Error.isError`, `Atomics.pause`, `Uint8Array` base64/hex helpers | ✅     |
| RegExp modifiers `(?i:...)` / `v` flag                            | ✅     |

## Explicitly unsupported

- **Statements**: `with`
- **Dynamic code**: `eval` / the `Function` constructor
- **Top level**: `await` (the VM uses a function entry model)
- **Proposals / non-standard**: decorators, `import defer` / `import source`

## Known limitations

| Feature          | Limitation                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `arguments`      | No parameter aliasing; `arguments[i]` is not linked to parameters                                                                                                                                                                              |
| Host scope       | Module-level bindings are bridged with getters / setters (`hostBindings: "bridge"`, the default); bindings local to an enclosing function cannot be bridged and fail the build with `BYV108` (`fallback: "native"` keeps that function native) |
| Bridge placement | The output must stay in the same module scope as the bridged declarations; moving it to another chunk breaks the bridge and throws a `ReferenceError` that names the binding (`host binding "x" is unreachable from the bridge`)               |

## Boundaries by design

These gaps are architectural trade-offs under the "runtime may only grow slightly" constraint:

- **Direct eval**: full eval requires a mutable runtime environment record that previously created closures can observe. The compiler uses a flat Cell array with static binding resolution, so this is not expressible. Inlining only string-literal arguments left the remaining forms running through the host: they could not see VM locals, and they escaped protection by running native code. Dynamic code is now refused outright.
- **The runtime guard covers common reflection paths only**: the compiler rejects static references; the runtime blocks `eval` / `Function` calls by builtin identity. Paths that bypass the identity check, such as `Reflect.apply(eval, ...)` or `Function.prototype.call`, are not covered.
- **Mapped arguments**: requires a true arguments exotic object. Plain-object and Proxy emulation break array semantics and increase runtime size.

## Notes

- **Module body virtualization (`moduleBody`)**: keeps `import` / `export` clauses and compiles all other top-level statements (including exported declarations and default exports) into one virtual function. Top-level `await` / `arguments` / `yield` and `const` writes statically detectable after the declaration are rejected at build time. Top-level `let` / `const` / `class` bindings are backed by module-level `let` with sentinel values and the host bridge, preserving TDZ: reads and writes before the declaration throw `ReferenceError`, and writes to `const` after initialization throw `TypeError`. Closures created in initializers capture the live host binding.
- This matrix is updated with the implementation. Adding syntax requires defining semantics, implementing compiler + runtime, adding differential tests, and updating this page.
- Any syntax not listed is treated as **unsupported**.
- See [Architecture](/en/guide/architecture) and [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md) for internals.
