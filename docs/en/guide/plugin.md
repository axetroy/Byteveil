# Build Plugins

`@byteveil/plugin` supports Vite / Rollup / Rolldown, Webpack / Rspack, and esbuild through dedicated plugin entries. The plugins only call `obfuscate()` for matching files and inject the runtime import.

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

## Rolldown

`byteveilPlugin()` also works with Rolldown (the bundler behind Vite 8); put it at the end of `plugins`:

```js
// rolldown.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/index.js",
  plugins: [byteveilPlugin({ seed: 2026 })],
};
```

## Rspack

`ByteveilRspackPlugin` reuses the Webpack plugin implementation and registers `@byteveil/plugin/loader` automatically:

```js
// rspack.config.mjs
import { ByteveilRspackPlugin } from "@byteveil/plugin";

export default {
  plugins: [new ByteveilRspackPlugin({ seed: 2026 })],
};
```

## esbuild

`byteveilEsbuildPlugin()` virtualizes modules in an `onLoad` hook. esbuild's `onLoad` runs **before** its own TS / JSX transpilation, so for `.ts` / `.tsx` / `.jsx` / `.mts` / `.cts` the plugin dynamically imports esbuild on demand to convert the file to ESM JS first. esbuild is therefore an **optional peer dependency** (loaded only when handling those variant files). `include` regexes become a RE2 filter passed to esbuild—prefer RE2-compatible patterns. Transpilation strips comments, so use the default `includeMode: "whole-file"` for variant files. Warning / error diagnostics are appended to `result.warnings` in `onEnd`.

```js
// build.mjs
import { build } from "esbuild";
import { byteveilEsbuildPlugin } from "@byteveil/plugin";

await build({
  entryPoints: ["src/index.js"],
  bundle: true,
  format: "esm",
  plugins: [byteveilEsbuildPlugin({ seed: 2026, include: [/\.js$/] })],
});
```

## File selection

By default the plugin **does not set `include` and does not process files without annotations**. Selection works in this order:

1. If the file matches an explicit `include`, how it is virtualized depends on `includeMode`:
   - `"whole-file"` (default): the **whole file is virtualized** and no annotation is needed. Good when a whole group of files should be protected.
   - `"annotated"`: the file enters compilation, but only functions marked with `/* @virtualize */` are virtualized; the rest stay native. Good when you scope by directory/extension and then annotate each function. ⚠️ This depends on comments surviving transpilation; see "Framework variant files" and the comment-stripping note below.
2. If the file does not match `include`, the plugin checks annotations inside the file:
   - `/* @virtualize-file */`: virtualize the whole file. Applies by default to `.js` / `.mjs` only (`node_modules` is still excluded).
   - `/* @virtualize */`: virtualize only the function immediately after the comment; other functions stay native.
   - No annotation: the file passes through unchanged.

```ts
byteveilPlugin({
  include: [/\.js$/],
  exclude: [/node_modules/, /vendor/],
});
```

`includeMode: "annotated"` does not affect the file-level `/* @virtualize-file */` directive: files with that marker are always virtualized as a whole file.

Query strings are stripped before matching, so Vite's `?v=` / `?t=` / `?import` requests are still processed. `?raw` / `?url` / `?worker` / `?inline` and CommonJS proxies (`?commonjs-proxy`) are not compilable JavaScript and are skipped. Rollup's `\0` virtual modules and resource-query modules are never processed. The runtime itself carries a `/* byteveil:runtime */` marker; the plugin skips it in `transform` by that marker, not by install path.

## Framework variant files (TypeScript / JSX / Vue)

The plugin runs after transpilation, so it sees transpiled JavaScript, but **module ids keep their original extension**. Default candidates only match `.js` / `.mjs`, so variant files such as `.ts` / `.tsx` / `.jsx` / `.vue` are **not processed by default**. Select them explicitly with `include`:

```ts
byteveilPlugin({
  include: [/\.vue$/], // process all Vue SFCs
  includeMode: "annotated", // only virtualize functions marked with @virtualize
});
```

Choose `includeMode` based on whether the preceding transpiler keeps comments (`@virtualize` must survive to take effect):

| File                                   | Comments survive    | Recommendation                                        |
| -------------------------------------- | ------------------- | ----------------------------------------------------- |
| `.ts` / `.mts` / `.cts` (esbuild)      | Stripped            | Use `"whole-file"` (default); do not rely on comments |
| `.jsx` / `.tsx` (esbuild)              | Stripped            | Use `"whole-file"` (default)                          |
| `.vue` `<script setup>` (no `lang.ts`) | Kept                | `"annotated"` works for per-function markers          |
| `.vue` `<script setup lang="ts">`      | Stripped by esbuild | Remove `lang.ts`, or use `"whole-file"`               |

Common `include` regexps for variant files:

```ts
byteveilPlugin({
  // .js / .mjs / .cjs / .ts / .mts / .cts / .jsx / .tsx
  include: [/\.[cm]?[jt]sx?$/],
  // .vue needs its own pattern (the regexp above has no "v")
  // include: [/\.[cm]?[jt]sx?$/, /\.vue$/],
});
```

`filePathOf` strips the query string before matching, so SFC sub-block ids such as `.vue?vue&type=script&setup=true&lang.ts` still match `.vue`; cache query params such as `?v=` / `?t=` do not interfere. Note that even when a `.cjs` file is selected, the output is still ESM (`format: "module"`), so the preceding transform must already produce ESM.

Vue SFCs require `@vitejs/plugin-vue` to run before the Byteveil plugin: the Vue plugin compiles `.vue` to JavaScript, and the Byteveil plugin (post) virtualizes that output. Vue's script block ids look like `App.vue?vue&type=script&setup=true&lang.ts`; stripping the query string ensures `include: [/\.vue$/]` still matches.

If whole-file virtualization conflicts with framework-generated bridges (for example a top-level `_sfc_main` binding), switch to `"annotated"` so only marked functions are virtualized.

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

| Option                            | Default                         | Description                                                                                                              |
| --------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `format`                          | `"module"`                      | Only `"module"` is supported; any other value throws                                                                     |
| `sourceType`                      | `"module"`                      | Parse sources as ES modules                                                                                              |
| `ecmaVersion`                     | `"latest"`                      | Follow the highest version supported by the bundled acorn                                                                |
| `fallback`                        | `"error"`                       | Fail the build when an annotated function cannot compile; `"native"` keeps the original implementation                   |
| `seed`                            | `undefined` (equivalent to `0`) | Drives opcode numbering and constant-pool shuffling; the same seed yields stable output                                  |
| `compression`                     | `false`                         | LZSS-compress the payload, only when it actually gets smaller                                                            |
| `functionName`                    | `undefined`                     | Only process functions with that name; takes precedence over `@virtualize`                                               |
| `moduleBody`                      | `false`                         | Force whole-module virtualization; matched files or file directives already use whole-module mode                        |
| `hostBindings`                    | `"bridge"`                      | How module-level bindings are bridged: `"bridge"` / `"off"` / `"error"`                                                  |
| `aggregate`                       | `"function"`                    | Aggregation granularity: `"function"` compiles each function separately; `"module"` shares one runtime instance per file |
| `runtimeSpecifier`                | `"byteveil/runtime"`            | Runtime module specifier used for the injected import                                                                    |
| `runtimeMode`                     | `"import"`                      | Runtime output mode; `"inline"` has no bundled runtime source yet and throws when selected                               |
| `obfuscation.constantPoolShuffle` | `true`                          | Enabled by default; shuffle the constant pool with `seed`, set `false` to disable                                        |
| `include`                         | `undefined`                     | Module ids to virtualize explicitly                                                                                      |
| `includeMode`                     | `"whole-file"`                  | How files matching `include` are virtualized: `"whole-file"` whole file; `"annotated"` only marked functions             |
| `exclude`                         | `[/node_modules/]`              | Module ids to skip                                                                                                       |

`runtime`, `bytecode`, `functionId` and `globalCode` are not part of the plugin options type: the plugin always writes the runtime as an `import`, and the rest only apply to programmatic calls, so passing them is a type error instead of being silently ignored.

`runtimeMode: "inline"` currently throws: the plugin package does not carry bundled runtime source. For a self-contained output, call `obfuscate()` from `@byteveil/core` directly with `runtime: { mode: "inline", source }`, where `source` is bundled runtime source that includes `createRuntime`.

## Execution order

The plugin joins the build pipeline late, so it always sees transpiled ES module code:

- Vite / Rollup / Rolldown: the plugin object carries `enforce: "post"`, so `transform` runs after esbuild and other plugins; when using Rollup / Rolldown directly, put the plugin last in the `plugins` array.
- Webpack / Rspack: the registered module rule carries `enforce: "post"`, so the loader runs after normal loaders such as babel / ts-loader; it also declares `cacheable`, so unchanged sources are not recompiled.
- esbuild: `onLoad` runs before esbuild's own TS / JSX transpilation, so the plugin transpiles variant files internally before virtualizing them.

Preceding loaders must therefore keep their output as ESM (for example babel's `modules: false`). If a loader has already converted the module to CommonJS, the injected runtime `import` becomes invalid syntax.

## Notes

- The plugin processes no file without annotations: a file matched by `include` or marked with `/* @virtualize-file */` is virtualized as a whole file; with only function-level `/* @virtualize */` markers, only those functions are virtualized. The `selection` and `test` options have been removed.
- Only `format: "module"` (the default) is supported; passing `"iife"` or `"commonjs"` throws, because bundlers need top-level `import` / `export`.
- Virtualization happens in the `transform` / loader stage, so the source map is `null`. Verify the output in a test environment before release.
- Compiler diagnostics become bundler warnings (`BYV101` native fallback, `BYV102` no candidates) instead of being dropped, and compile errors mention the module path.
- The plugin runs after transpilation. If a preceding transpiler (such as babel, ts-loader or an esbuild setting) strips comments, both `@virtualize-file` and `@virtualize` are lost and annotated mode is skipped. Keep comments in preceding transforms, or use explicit `include` (with `functionName` / `moduleBody` when needed).
- When an annotated function references a module-level binding, the plugin emits a getter / setter bridge (`hostBindings`, default `"bridge"`). The output must stay in the same module scope as those declarations; splitting chunks or hoisting the declaration breaks the bridge. Bindings local to an enclosing function cannot be bridged: the build fails with `BYV108` (or keeps that function native when `fallback: "native"`).
- Modules already rewritten by the plugin are detected and skipped, so registering the plugin twice will not double-virtualize.
- A module that declares its own `createRuntime` binding makes the build fail: rename it so the plugin can inject the runtime.
- `fallback: "native"` is useful for gradual adoption; the strict default (`error`) fails the build when a candidate cannot compile.
