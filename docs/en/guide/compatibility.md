# Compatibility

This page summarizes Byteveil's compatibility boundaries across **runtime environments, output formats and build tools, CSP, language syntax, and versions / APIs**. For a quick start see [Getting Started](./getting-started.md); for the per-ECMAScript-version syntax list see [Supported Syntax](./supported-syntax.md).

## Runtime Environment Compatibility

### Compile Time (Installing and Using the npm Packages)

All three npm packages (`byteveil`, `@byteveil/core`, `@byteveil/plugin`) are ESM and declare `engines.node`: **Node.js >= 20**. Contributing to this repository requires Node.js 26 (the test suite uses `using` / `await using`), but published packages and the runtime itself do not require features introduced after Node 20.

### Runtime (Output Host)

Virtualized output runs in browsers or Node.js. The host should meet at least the ES2020 baseline:

| Environment | Minimum Version | Notes                                    |
| ----------- | --------------- | ---------------------------------------- |
| **Node.js** | 20+             | Matches `engines.node` in `package.json` |
| **Chrome**  | 80+             | ES2020+ and `Symbol.asyncIterator`       |
| **Firefox** | 78+             | ES2020+ and `Symbol.asyncIterator`       |
| **Safari**  | 13.1+           | ES2020+ and `Symbol.asyncIterator`       |
| **Edge**    | 80+             | ES2020+ and `Symbol.asyncIterator`       |

#### Capabilities That Cannot Be Polyfilled

The runtime itself depends on the following language-level primitives. Generators and async functions can be downleveled by Babel / SWC (see below), whereas `Proxy` and the `Symbol` primitive must be supported natively by the host:

| Feature                              | Version | Runtime Usage                                                                                                                                | Boundary                                                  |
| ------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **`function*` / `yield` / `yield*`** | ES2015  | VM interpreter is itself a generator; bytecode instructions suspend via `yield` and resume via `gen.next()` / `gen.throw()` / `gen.return()` | Downlevelable with helper runtimes                        |
| **`async function` / `await`**       | ES2017  | Suspend/resume and task scheduling for async generators (`async function*`)                                                                  | Downlevelable with helper runtimes                        |
| **`Proxy`**                          | ES2015  | Cell synchronization for mapped `arguments` in non-strict functions                                                                          | Traps cannot be reproduced by a JS polyfill or transpiler |
| **`Symbol` / `Symbol.iterator`**     | ES2015  | Iteration protocol (for-of, spread, destructuring, `IteratorClose`)                                                                          | Symbol is a primitive type; ES5 cannot create it          |
| **`Symbol.asyncIterator`**           | ES2018  | Async iteration protocol (`for await...of`)                                                                                                  | Same as above                                             |
| **`Symbol.for`**                     | ES2015  | Cross-module/instance global symbol registry (e.g., generator `.return()` completion signal)                                                 | Language-level symbol registry                            |

`Symbol.dispose` / `Symbol.asyncDispose` and `SuppressedError` (needed by `using` / `await using`) are installed on demand by `createRuntime()` (registered via `Symbol.for`); the host does not need to polyfill them manually.

#### Standard Library APIs That Can Be Polyfilled

If the target environment lacks these host APIs, they can be supplied via polyfill:

| Feature                                                                          | Version | Runtime Usage                                                                   | Polyfill Notes                                                                                                                               |
| -------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **`Promise`**                                                                    | ES2015  | Async generator driving (`spawn()` returns a `Promise` for the host to `await`) | Many mature community polyfills                                                                                                              |
| **`WeakMap`**                                                                    | ES2015  | Private brand system (`#x` private fields/methods → brand map)                  | Requires `Object.seal`/`Object.freeze`; privacy not as strong as native                                                                      |
| **`Object.setPrototypeOf`**                                                      | ES2015  | Prototype chain operations (class inheritance, method handle prototypes)        | Non-standard `__proto__` fallback possible, but unstable cross-platform                                                                      |
| **`Reflect.get` / `set` / `deleteProperty` / `construct` / `apply` / `ownKeys`** | ES2015  | Property read/write, construct, delete, method calls                            | Partially replaceable via `Function.prototype.call`, `delete`, etc.; `Reflect.construct` (with `newTarget`) is hard to polyfill equivalently |
| **`globalThis`**                                                                 | ES2020  | Runtime access to host global object                                            | Replaceable with `window` (browser) or `global` (Node.js), but cross-platform requires detection                                             |

`atob` / `btoa` decode base64 bytecode outside browsers; both Node.js and browsers provide them natively. Baseline ES5+ features such as `Object.defineProperty`, `Array.prototype.push`, `arguments`, and `try/catch/finally` need no extra handling.

## Compatibility After Polyfilling and Transpiling

Polyfills supply the **standard library APIs** listed above; transpilers such as Babel / SWC / esbuild supply **syntax downleveling** (including lowering generators and `async/await` to ES5-equivalent code with injected helpers such as `regeneratorRuntime` / `asyncToGenerator`). Used together they extend compatibility downwards, but a hard boundary remains:

### What Can Be Downleveled

`@byteveil/core` is built with `target: "ES2022"`, so the published `byteveil/runtime` itself contains `class`, `?.`, `??`, `??=`, `async/await`, `function*`, etc. To run on engines older than ES2020, make **the runtime source and the virtualized output go through the same transpilation target**:

- **Vite**: set `build.target` and `optimizeDeps.esbuildOptions.target`, and make sure `byteveil/runtime` is not excluded from dependency optimization / transpilation.
- **Rollup**: use `@rollup/plugin-babel` at the end of `plugins` with `include` covering `byteveil/runtime` and output modules.
- **Webpack**: include `byteveil/runtime` in `babel-loader`'s `include`, while keeping Byteveil's `enforce: "post"` loader after transpilation.
- **Custom loading**: alternatively pass transpiled runtime source via `runtime: { mode: "inline", source }`.

Downleveling generators and `async/await` requires an extra helper runtime such as `regenerator-runtime`. Because the VM interpreter's main loop is itself a generator, downleveling noticeably increases interpretation overhead. This path is **not officially tested** by Byteveil—no semantic or performance guarantee is made; validate with differential tests before shipping.

### What Neither Transpilation Nor Polyfills Can Supply

The table above lists the hard `Symbol` / `Proxy` boundaries: core-js's `Symbol` is an object-based simulation rather than a primitive, so semantics such as `Object.getOwnPropertySymbols` differ. A few built-in behaviors such as `Reflect.construct` with `newTarget` are also hard to reproduce exactly.

| Target Environment                                                  | Required Handling                                              | Compatibility                   |
| ------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------- |
| Node.js 20+, Chrome 80+, Firefox 78+, Safari 13.1+, Edge 80+        | None (resource-management built-ins are shimmed automatically) | ✅ Officially supported         |
| ES2020+ with missing standard library APIs (trimmed / older Node)   | Polyfill `Promise` / `WeakMap` / `Reflect.*` / `globalThis`    | ✅ Feasible                     |
| ES2015–ES2019 engines (Chrome 49–79, Safari 10–13, Node 6–12, etc.) | Transpile runtime + output, and polyfill the APIs above        | ⚠️ Possible in theory, untested |
| Engines without native `Symbol` or `Proxy` (e.g. IE11)              | Cannot be reproduced by transpilation or polyfills             | ❌ Unsupported                  |

## Output Formats and Build Tool Compatibility

| Output Format | How `createRuntime` Is Obtained                      | Typical Use                               |
| ------------- | ---------------------------------------------------- | ----------------------------------------- |
| `module`      | `import { createRuntime } from "byteveil/runtime"`   | Vite / Rollup / Webpack / native ESM      |
| `commonjs`    | `require("byteveil/runtime")`                        | Node.js CommonJS / Webpack                |
| `iife`        | Free variable `createRuntime` supplied by the caller | `<script>` tags, single-file distribution |

`@byteveil/plugin` provides `byteveilPlugin` (Vite / Rollup / Rolldown), `ByteveilWebpackPlugin` / `ByteveilRspackPlugin`, and `byteveilEsbuildPlugin`. The first two run with `enforce: "post"` after transpilation; earlier transpilers must keep ESM output (for example Babel with `modules: false`), otherwise the injected runtime `import` becomes invalid syntax. In Rollup / Rolldown, place the plugin at the end of the `plugins` array. esbuild's `onLoad` runs before its own TS / JSX transpilation, so the plugin transpiles variant files internally before virtualizing them (esbuild is an optional peer dependency). Plugins inject the runtime as an `import` by default; `runtimeMode: "inline"` throws in the current version, so for a self-contained output call `obfuscate()` directly with bundled runtime source. See [Build Plugins](./plugin.md) and [API Reference](./api-reference.md).

## Content Security Policy (CSP) Compatibility

The VM Runtime and virtualized output **do not depend on `eval` / `new Function`**, so they work under a strict CSP that disables `unsafe-eval` (verified by `packages/core/test/csp-safe.test.ts` in a simulated CSP realm).

- Compile-time checks reject statically visible `eval` / `Function` references.
- Entry points obtained dynamically at runtime (such as `globalThis["ev" + "al"]`) are intercepted by a VM call guard based on built-in function identity and throw an `EvalError`; the guard does not guarantee coverage of every reflection bypass.

See [FAQ](./faq.md) and the boundary notes in [Supported Syntax](./supported-syntax.md).

## Syntax and Standard Compatibility

- **Parser support ≠ VM support**: Acorn parses with `ecmaVersion: latest`, but only syntax marked ✅ in [Supported Syntax](./supported-syntax.md) is lowered to bytecode and executed by the VM. Unsupported syntax is rejected or kept native according to `fallback`.
- **Explicitly unsupported**: `with`, `eval` / the `Function` constructor, top-level `await`, non-standard proposals (such as decorators), and references to local bindings of an outer function (cannot be bridged).
- **Semantic verification**: differential tests comparing native and VM execution, fuzz testing, and a Test262 no-regression gate in CI keep supported syntax aligned with the JavaScript specification.

## Version and API Compatibility

| Scope                                        | Compatibility Note                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `byteveil`, `@byteveil/core` main entries    | Stable public API                                                                                         |
| `byteveil/runtime`, `@byteveil/core/runtime` | Equivalent complete runtime entries; pair with output from the same version                               |
| `@byteveil/core/advanced`                    | IR, bytecode builders, `execute()`, etc.; no cross-version compatibility guarantee                        |
| `@byteveil/plugin/loader`                    | Internal loader registered by the Webpack plugin; do not depend on it directly                            |
| Bytecode container                           | Carries a magic number and `FORMAT_VERSION` (currently 31); the decoder accepts only the matching version |

A version mismatch causes the runtime to throw `BytecodeFormatError`. When upgrading Byteveil, **update the compiler and runtime together** (including any explicitly embedded runtime source); do not mix bytecode and runtime from different versions. The same version, `seed`, and input produce reproducible mappings, but byte-for-byte bytecode compatibility across versions is not guaranteed.

## Related Links

- [Getting Started](./getting-started.md) - installation and the first virtualized output
- [API Reference (npm Packages & Entry Points)](./api-reference.md) - package entries and runtime imports
- [Supported Syntax](./supported-syntax.md) - support matrix by ECMAScript version
- [Build Plugins](./plugin.md) - Vite / Rollup / Webpack integration details
- [FAQ](./faq.md) - CSP and troubleshooting answers
