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

## Matching files

By default it includes `.js` / `.mjs` and excludes `node_modules`. Override as needed:

```ts
byteveilPlugin({
  include: [/\.js$/],
  exclude: [/node_modules/, /vendor/],
  // or fully custom
  test: (id) => id.endsWith(".protected.js"),
});
```

Query strings are stripped before matching, so Vite's `?v=` / `?t=` / `?import` requests are still processed. `?raw` / `?url` / `?worker` / `?inline` and CommonJS proxies (`?commonjs-proxy`) are not compilable JavaScript and are skipped. A custom `test` also never receives Rollup's `\0` virtual modules or resource-query modules. The runtime itself carries a `/* byteveil:runtime */` marker; the plugin skips it in `transform` by that marker, not by install path.

## Virtualization scope

The plugin defaults to `selection: "annotated"`: **only functions annotated with `@virtualize` are virtualized**. Modules without the marker pass through unchanged and never enter the compiler; unannotated functions in the same module keep their native implementation.

```js
/* @virtualize */ // ← only this function is virtualized
export function verify(token) {
  return token.length === 32;
}

export function helper(value) {
  return value * 2; // no marker → stays native
}
```

Set `selection: "auto"` explicitly to restore the compiler's "all functions become candidates when nothing is annotated" behavior:

```ts
byteveilPlugin({ selection: "auto" });
```

## Runtime injection

The plugin always injects the complete `byteveil/runtime`: the core interpreter and every syntax feature are assembled together, with no trimmed entry chosen from the output's opcodes. If `runtimeSpecifier` is set explicitly, the plugin uses that value instead.

## Options and defaults

| Option                            | Default                         | Description                                                                                                     |
| --------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `selection`                       | `"annotated"`                   | Only virtualize `@virtualize`-annotated functions; `"auto"` restores "all candidates when nothing is annotated" |
| `format`                          | `"module"`                      | Only `"module"` is supported; any other value throws                                                            |
| `sourceType`                      | `"module"`                      | Parse sources as ES modules                                                                                     |
| `ecmaVersion`                     | `"latest"`                      | Follow the highest version supported by the bundled acorn                                                       |
| `fallback`                        | `"error"`                       | Fail the build when an annotated function cannot compile; `"native"` keeps the original implementation          |
| `seed`                            | `undefined` (equivalent to `0`) | Drives opcode numbering and constant-pool shuffling; the same seed yields stable output                         |
| `compression`                     | `false`                         | LZSS-compress the payload, only when it actually gets smaller                                                   |
| `functionName`                    | `undefined`                     | Only process functions with that name; takes precedence over `@virtualize`                                      |
| `runtimeSpecifier`                | `"byteveil/runtime"`            | Override the feature-based runtime entry selection                                                              |
| `obfuscation.constantPoolShuffle` | `false`                         | Shuffle the constant pool together with `seed`                                                                  |
| `include`                         | `[/\.(m?js)$/]`                 | Module ids to virtualize                                                                                        |
| `exclude`                         | `[/node_modules/]`              | Module ids to skip                                                                                              |
| `test`                            | `undefined`                     | Custom matcher; ignores `include` / `exclude` when set                                                          |

`runtime`, `bytecode`, `functionId` and `globalCode` are not part of the plugin options type: the plugin always writes the runtime as an `import`, and the rest only apply to programmatic calls, so passing them is a type error instead of being silently ignored.

## Execution order

The plugin joins the build pipeline late, so it always sees transpiled ES module code:

- Vite / Rollup: the plugin object carries `enforce: "post"`, so `transform` runs after esbuild and other plugins.
- Webpack: the registered module rule carries `enforce: "post"`, so the loader runs after normal loaders such as babel / ts-loader; it also declares `cacheable`, so unchanged sources are not recompiled.

Preceding loaders must therefore keep their output as ESM (for example babel's `modules: false`). If a loader has already converted the module to CommonJS, the injected runtime `import` becomes invalid syntax. When using Rollup directly, put the plugin last in the `plugins` array.

## Notes

- The plugin defaults to `selection: "annotated"`: only `@virtualize`-annotated functions are virtualized and unannotated modules are left untouched. Set `selection: "auto"` only if you really want the all-candidates fallback.
- Only `format: "module"` (the default) is supported; passing `"iife"` throws, because bundlers need top-level `import` / `export`.
- Virtualization happens in the `transform` / loader stage, so the source map is `null`. Verify the output in a test environment before release.
- Compiler diagnostics become bundler warnings (`BYV101` native fallback, `BYV102` no candidates) instead of being dropped, and compile errors mention the module path.
- When an annotated function references a module-level binding, the plugin emits a getter / setter bridge (`hostBindings`, default `"bridge"`). The output must stay in the same module scope as those declarations; splitting chunks or hoisting the declaration breaks the bridge. Bindings local to an enclosing function cannot be bridged: the build fails with `BYV108` (or keeps that function native when `fallback: "native"`).
- Modules already rewritten by the plugin are detected and skipped, so registering the plugin twice will not double-virtualize.
- A module that declares its own `createRuntime` binding makes the build fail: rename it so the plugin can inject the runtime.
- `fallback: "native"` is useful for gradual adoption; the strict default (`error`) fails the build when a candidate cannot compile.
