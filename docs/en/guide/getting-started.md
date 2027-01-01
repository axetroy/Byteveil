# Getting Started

Byteveil compiles a **constrained subset of JavaScript functions** into custom bytecode and produces a `.js` file that executes that bytecode through a stack-based virtual machine. It raises the cost of static analysis; it does **not** provide cryptographic secrecy.

## Requirements

- Node.js >= 20
- pnpm, npm or yarn

> Building outputs with Byteveil needs Node.js 20+; contributing to this repository needs Node.js 26 (the test suite uses `using` / `await using`).

The **runtime host requirements** for virtualized output (minimum browser / Node.js versions, primitives that cannot be polyfilled, transpilation boundaries, and the polyfill list) are documented in one place on the [Compatibility](./compatibility.md) page. By default a `module` output imports `byteveil/runtime`; you can also embed bundled runtime source explicitly, while IIFE output needs a global `createRuntime` from the host.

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

`@virtualize` / `@native` can be combined with JSDoc in either order (or placed inside the JSDoc block), as long as only whitespace or an `export` modifier separates the directive group from the function and no other statement intervenes:

```js
// @virtualize
/**
 * Compute the checksum
 */
function checksum(input) {
  /* ... */
}
```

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
- [Build plugins](/en/guide/plugin): Vite / Rollup / Rolldown / Webpack / Rspack / esbuild
- [Compatibility](/en/guide/compatibility): runtime, build tool, CSP and version compatibility
- [Supported syntax](/en/guide/supported-syntax): what can be virtualized
- [Test262 no-regression gate](https://github.com/axetroy/Byteveil/blob/main/tests/test262/README.md): CI syntax compatibility regression check mechanism
