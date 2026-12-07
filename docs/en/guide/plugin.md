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

The Webpack plugin processes generated `.js` assets during `PROCESS_ASSETS_STAGE_OPTIMIZE`.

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

## Runtime injection

The plugin picks a runtime entry from the opcodes the output actually uses:

- No optional features: `byteveil/runtime/core`
- Some features: core runtime + the matching `features/*` modules
- All features: `byteveil/runtime`

This lets the bundler tree-shake unused handlers. If `runtimeSpecifier` is set explicitly, the plugin respects it and skips automatic composition.

## Notes

- The plugin does not change `@virtualize` selection; annotate the functions you want to protect.
- Virtualization happens in `transform`, so the source map is `null`. Verify the output in a test environment before release.
- `fallback: "native"` is useful for gradual adoption; the strict default (`error`) fails the build when a candidate cannot compile.
