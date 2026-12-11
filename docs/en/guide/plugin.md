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

The plugin picks a runtime entry from the opcodes the output actually uses:

- No optional features: `byteveil/runtime/core`
- Some features: core runtime + the matching `features/*` modules
- All features: `byteveil/runtime`

This lets the bundler tree-shake unused handlers. If `runtimeSpecifier` is set explicitly, the plugin respects it and skips automatic composition.

## Notes

- The plugin defaults to `selection: "annotated"`: only `@virtualize`-annotated functions are virtualized and unannotated modules are left untouched. Set `selection: "auto"` only if you really want the all-candidates fallback.
- The plugin emits `module` format by default, preserving top-level `import` / `export`; source modules for Vite, Rollup and Webpack should be ES modules.
- Virtualization happens in the `transform` / loader stage, so the source map is `null`. Verify the output in a test environment before release.
- `fallback: "native"` is useful for gradual adoption; the strict default (`error`) fails the build when a candidate cannot compile.
