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

- **Language primitives that cannot be polyfilled**: the VM's main loop is a generator (`function*` / `yield`), async driving relies on `async function` / `await`, and iteration / private members rely on `Symbol`, `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.dispose`, and `Symbol.for`. The host must support these natively.
- **Standard library APIs that can be polyfilled**: `Promise`, `WeakMap`, `Object.setPrototypeOf`, `Reflect.*`, `globalThis`. See the "Runtime Host Requirements" section of [Getting Started](./getting-started.md) for per-feature usage and replacement notes.

## Output Formats and Build Tool Compatibility

| Output Format | How `createRuntime` Is Obtained                      | Typical Use                               |
| ------------- | ---------------------------------------------------- | ----------------------------------------- |
| `module`      | `import { createRuntime } from "byteveil/runtime"`   | Vite / Rollup / Webpack / native ESM      |
| `commonjs`    | `require("byteveil/runtime")`                        | Node.js CommonJS / Webpack                |
| `iife`        | Free variable `createRuntime` supplied by the caller | `<script>` tags, single-file distribution |

`@byteveil/plugin` provides both a Vite / Rollup plugin (`byteveilPlugin`) and a Webpack plugin (`ByteveilWebpackPlugin`), running with `enforce: "post"` after transpilation. Earlier transpilers must keep ESM output (for example Babel with `modules: false`); otherwise the injected runtime `import` becomes invalid syntax. In Rollup, place the plugin at the end of the `plugins` array. The plugin injects the runtime as an `import` by default; `runtimeMode: "inline"` throws in the current version, so for a self-contained output call `obfuscate()` directly with bundled runtime source. See [Build Plugins](./plugin.md) and [API Reference](./api-reference.md).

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

- [Getting Started](./getting-started.md) - environment requirements and detailed host requirements
- [API Reference (npm Packages & Entry Points)](./api-reference.md) - package entries and runtime imports
- [Supported Syntax](./supported-syntax.md) - support matrix by ECMAScript version
- [Build Plugins](./plugin.md) - Vite / Rollup / Webpack integration details
- [FAQ](./faq.md) - CSP and troubleshooting answers
