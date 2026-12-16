# Build Plugins

`@byteveil/plugin` provides a Vite / Rollup plugin function and a Webpack plugin class. The plugins only call `obfuscate()` for matching files and inject the runtime import.

## Install

```bash
pnpm add -D @byteveil/plugin
```

## Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { byteveilPlugin } from "@byteveil/plugin";

export default defineConfig({
  plugins: [
    byteveilPlugin({
      seed: 2026,
      fallback: "native",
    }),
  ],
});
```

## Rollup

```js
// rollup.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/index.js",
  output: { file: "dist/index.js", format: "esm" },
  plugins: [byteveilPlugin({ fallback: "native" })],
};
```

## Webpack

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  plugins: [
    new ByteveilWebpackPlugin({
      seed: 2026,
      fallback: "native",
    }),
  ],
};
```

The Webpack plugin registers `@byteveil/plugin/loader` automatically and virtualizes modules before they enter the dependency graph, so the injected runtime import is resolved and bundled by webpack. Source modules should be ES modules; convert CommonJS modules to ESM first.

## File selection

By default the plugin **does not set `include` and does not process files without annotations**. Selection works in this order:

1. If the file matches an explicit `include`, the **whole file is virtualized** and no annotation is needed.
2. Otherwise, the plugin checks annotations inside the file:
   - `/* @virtualize-file */`: virtualize the whole file. Applies by default to `.js` / `.mjs` only (`node_modules` is still excluded).
   - `/* @virtualize */`: virtualize only the function immediately after the comment; other functions stay native.
   - No annotation: the file passes through unchanged.

```ts
byteveilPlugin({
  include: [/\.js$/],
  exclude: [/node_modules/, /vendor/],
});
```

Query strings are stripped before matching, so Vite's `?v=` / `?t=` / `?import` requests are still processed. `?raw` / `?url` / `?worker` / `?inline` and CommonJS proxies (`?commonjs-proxy`) are not compilable JavaScript and are skipped. Rollup's `\0` virtual modules and resource-query modules are never processed. The runtime itself carries a `/* byteveil:runtime */` marker; the plugin skips it in `transform` by that marker, not by install path.

## Virtualization scope

The plugin no longer has a `selection` option. The selection method decides the scope:

```js
// File-level annotation: the whole file is virtualized (moduleBody mode)
/* @virtualize-file */
export function verify(token) {
  return token.length === 32;
}
export function helper(value) {
  return value * 2; // virtualized too
}
```

```js
// Function-level annotation: only annotated functions are virtualized
/* @virtualize */ // ← only this function is virtualized
export function verify(token) {
  return token.length === 32;
}

export function helper(value) {
  return value * 2; // no marker → stays native
}
```

The two directives have different meanings: `@virtualize-file` virtualizes the whole file, while `@virtualize` only selects functions and does not put an ordinary file into whole-file mode.

## Runtime injection

The plugin always injects the complete `byteveil/runtime`: the core interpreter and every syntax feature are assembled together, with no trimmed entry chosen from the output's opcodes. If `runtimeSpecifier` is set explicitly, the plugin uses that value instead.

## Options and defaults

| Option                            | Default                         | Description                                                                                            |
| --------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `format`                          | `"module"`                      | Only `"module"` is supported; any other value throws                                                   |
| `sourceType`                      | `"module"`                      | Parse sources as ES modules                                                                            |
| `ecmaVersion`                     | `"latest"`                      | Follow the highest version supported by the bundled acorn                                              |
| `fallback`                        | `"error"`                       | Fail the build when an annotated function cannot compile; `"native"` keeps the original implementation |
| `seed`                            | `undefined` (equivalent to `0`) | Drives opcode numbering and constant-pool shuffling; the same seed yields stable output                |
| `compression`                     | `false`                         | LZSS-compress the payload, only when it actually gets smaller                                          |
| `functionName`                    | `undefined`                     | Only process functions with that name; takes precedence over `@virtualize`                             |
| `moduleBody`                      | `false`                         | Force whole-module virtualization; matched files or file directives already use whole-module mode      |
| `runtimeSpecifier`                | `"byteveil/runtime"`            | Runtime module specifier used for the injected import                                                  |
| `obfuscation.constantPoolShuffle` | `false`                         | Shuffle the constant pool together with `seed`                                                         |
| `include`                         | `undefined`                     | Module ids to virtualize explicitly; a match virtualizes the whole file without annotations            |
| `exclude`                         | `[/node_modules/]`              | Module ids to skip                                                                                     |

`runtime`, `bytecode`, `functionId` and `globalCode` are not part of the plugin options type: the plugin always writes the runtime as an `import`, and the rest only apply to programmatic calls, so passing them is a type error instead of being silently ignored.

## Execution order

The plugin joins the build pipeline late, so it always sees transpiled ES module code:

- Vite / Rollup: the plugin object carries `enforce: "post"`, so `transform` runs after esbuild and other plugins.
- Webpack: the registered module rule carries `enforce: "post"`, so the loader runs after normal loaders such as babel / ts-loader; it also declares `cacheable`, so unchanged sources are not recompiled.

Preceding loaders must therefore keep their output as ESM (for example babel's `modules: false`). If a loader has already converted the module to CommonJS, the injected runtime `import` becomes invalid syntax. When using Rollup directly, put the plugin last in the `plugins` array.

## Notes

- The plugin processes no file without annotations: a file matched by `include` or marked with `/* @virtualize-file */` is virtualized as a whole file; with only function-level `/* @virtualize */` markers, only those functions are virtualized. The `selection` and `test` options have been removed.
- Only `format: "module"` (the default) is supported; passing `"iife"` throws, because bundlers need top-level `import` / `export`.
- Virtualization happens in the `transform` / loader stage, so the source map is `null`. Verify the output in a test environment before release.
- Compiler diagnostics become bundler warnings (`BYV101` native fallback, `BYV102` no candidates) instead of being dropped, and compile errors mention the module path.
- The plugin runs after transpilation. If a preceding transpiler (such as babel, ts-loader or an esbuild setting) strips comments, both `@virtualize-file` and `@virtualize` are lost and the file is skipped. Keep comments in preceding transforms, or use explicit `include` (with `functionName` / `moduleBody` when needed).
- When an annotated function references a module-level binding, the plugin emits a getter / setter bridge (`hostBindings`, default `"bridge"`). The output must stay in the same module scope as those declarations; splitting chunks or hoisting the declaration breaks the bridge. Bindings local to an enclosing function cannot be bridged: the build fails with `BYV108` (or keeps that function native when `fallback: "native"`).
- Modules already rewritten by the plugin are detected and skipped, so registering the plugin twice will not double-virtualize.
- A module that declares its own `createRuntime` binding makes the build fail: rename it so the plugin can inject the runtime.
- `fallback: "native"` is useful for gradual adoption; the strict default (`error`) fails the build when a candidate cannot compile.
