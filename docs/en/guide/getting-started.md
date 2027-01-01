# Getting Started

Byteveil compiles a **constrained subset of JavaScript functions** into custom bytecode and produces a `.js` file that executes that bytecode through a stack-based virtual machine. It raises the cost of static analysis; it does **not** provide cryptographic secrecy.

## Requirements

- Node.js >= 20
- pnpm, npm or yarn

> Building outputs with Byteveil needs Node.js 20+; contributing to this repository needs Node.js 26 (the test suite uses `using` / `await using`).

## Runtime Host Requirements

Byteveil's output depends on the host (browser or Node.js) providing the following ECMAScript language features and standard library APIs. By default a `module` output imports `byteveil/runtime`; you can also embed bundled runtime source explicitly, while IIFE output needs a global `createRuntime` from the host. The host must meet the requirements below for correct execution.

### Runtime Version Compatibility

| Environment | Minimum Version | Notes                                       |
| ----------- | --------------- | ------------------------------------------- |
| **Node.js** | 20+             | Matches `engines.node` in `package.json`    |
| **Chrome**  | 80+             | Supports ES2020+ and `Symbol.asyncIterator` |
| **Firefox** | 78+             | Supports ES2020+ and `Symbol.asyncIterator` |
| **Safari**  | 13.1+           | Supports ES2020+ and `Symbol.asyncIterator` |
| **Edge**    | 80+             | Supports ES2020+ and `Symbol.asyncIterator` |

Browsers below these versions may lack `Symbol.asyncIterator`, `globalThis`, `Promise.allSettled`, and other features, causing the VM runtime to malfunction.

#### Must Be Native (Cannot Be Polyfilled)

**The runtime code itself depends on the following language-level primitives, so the host must support them natively:**

- **Generator (`function*` / `yield`)**: The VM interpreter's main loop `run()` is a generator function; bytecode instruction suspension and resumption are implemented via `yield`.
- **Async Function (`async function` / `await`)**: Async function/generator driving uses `async function` and `Promise` cooperation, for handling `await` suspension/resumption and microtask scheduling.

The following features are part of the language specification or engine execution model; the runtime depends on them directly and polyfilling is not recommended:

| Feature                                      | Version | Runtime Usage                                                                                                                                | Why Polyfill Is Not Recommended                                            |
| -------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **`function*` / `yield` / `yield*`**         | ES2015  | VM interpreter is itself a generator; bytecode instructions suspend via `yield` and resume via `gen.next()` / `gen.throw()` / `gen.return()` | Generators are language-level suspend/resume primitives; no ES5 equivalent |
| **`async function` / `await`**               | ES2017  | Suspend/resume and task scheduling for async generators (`async function*`)                                                                  | Requires generators + Promise; not polyfillable to ES5                     |
| **`Symbol` / `Symbol.iterator`**             | ES2015  | Iteration protocol (for-of, spread, destructuring, `IteratorClose`)                                                                          | Symbol is a primitive type; ES5 cannot create it                           |
| **`Symbol.asyncIterator`**                   | ES2018  | Async iteration protocol (`for await...of`)                                                                                                  | Same as above                                                              |
| **`Symbol.dispose` / `Symbol.asyncDispose`** | ES2022  | Explicit resource management (`using` / `await using`)                                                                                       | Same as above                                                              |
| **`Symbol.for`**                             | ES2015  | Cross-module/instance global symbol registry (e.g., generator `.return()` completion signal)                                                 | Language-level symbol registry                                             |

#### Polyfillable

The following host APIs are standard library extensions; if missing in the target environment, they can be added via polyfill:

| Feature                                                                          | Version | Runtime Usage                                                                   | Polyfill Notes                                                                                                                               |
| -------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **`Promise`**                                                                    | ES2015  | Async generator driving (`spawn()` returns a `Promise` for the host to `await`) | Many mature community polyfills                                                                                                              |
| **`WeakMap`**                                                                    | ES2015  | Private brand system (`#x` private fields/methods → brand map)                  | Requires `Object.seal`/`Object.freeze`; privacy not as strong as native                                                                      |
| **`Object.setPrototypeOf`**                                                      | ES2015  | Prototype chain operations (class inheritance, method handle prototypes)        | Non-standard `__proto__` fallback possible, but unstable cross-platform                                                                      |
| **`Reflect.get` / `set` / `deleteProperty` / `construct` / `apply` / `ownKeys`** | ES2015  | Property read/write, construct, delete, method calls                            | Partially replaceable via `Function.prototype.call`, `delete`, etc.; `Reflect.construct` (with `newTarget`) is hard to polyfill equivalently |
| **`globalThis`**                                                                 | ES2020  | Runtime access to host global object                                            | Replaceable with `window` (browser) or `global` (Node.js), but cross-platform requires detection                                             |

#### Widely Supported (No Extra Handling Needed)

The following features are natively supported in ES5+ mainstream environments, no need to worry:

- `Object.defineProperty` / `Object.create` / `Object.getPrototypeOf`
- `Array.prototype.push/pop/splice/slice/indexOf`
- `arguments` object
- `try/catch/finally` / `switch` / regular expressions

#### Syntax Not Recommended for Polyfill

`class`, `let`/`const`, arrow functions, template literals, destructuring, default parameters, and other **syntax-level** features are handled at compile time by the compiler's downleveling; the runtime itself does not depend on these syntaxes, so they are not listed in the runtime host requirements.

## Install

```bash
pnpm add -D byteveil
# or
npm install -D byteveil
```

For the build plugins:

```bash
pnpm add -D @byteveil/plugin
```

## Mark functions for virtualization

Add a `// @virtualize` comment before a function. Only annotated functions are virtualized:

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

console.log(checksum("byteveil"));
```

Without a directive, every compilable top-level function becomes a candidate. By default a candidate that cannot compile fails the build; set `fallback: "native"` to keep the original implementation instead. Build plugins process no file without annotations: a file matched by `include` or marked with `@virtualize-file` is virtualized as a whole file; with function-level `@virtualize` only those functions are virtualized.

## Build with the CLI

```bash
byteveil build src.js -o protected.js
```

The default `module` output inserts:

```js
import { createRuntime } from "byteveil/runtime";
```

Let Vite, Rollup, Webpack or another bundler resolve it. Use `--format iife` if the output must not contain imports, but then you must provide `createRuntime` as a global.

## Build with the API

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function add(a, b) {
  return a + b;
}
`;

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
  seed: 2026,
});

console.log(code);
```

`code` is complete output ready to run or bundle. `diagnostics` lists warnings and information.

## Try it in the browser

Open the [Playground](/en/playground) to edit a function, generate virtualized output and inspect its console output. Everything runs locally in your browser; no source is uploaded.

## Next

- [CLI](/en/guide/cli): every command and flag
- [Programmatic API](/en/guide/api): the full `obfuscate()` options
- [Build plugins](/en/guide/plugin): Vite / Rollup / Webpack
- [Compatibility](/en/guide/compatibility): runtime, build tool, CSP and version compatibility
- [Supported syntax](/en/guide/supported-syntax): what can be virtualized
- [Test262 no-regression gate](https://github.com/axetroy/Byteveil/blob/main/tests/test262/README.md): CI syntax compatibility regression check mechanism
