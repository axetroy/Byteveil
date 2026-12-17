# @byteveil/plugin

English | [简体中文](./README.zh.md)

The build plugin package of Byteveil, providing virtualization at bundle time for Vite, Rollup, and Webpack. **No file without annotations is processed by default**: a file matched by `include` or marked with `/* @virtualize-file */` is virtualized as a whole file; otherwise only functions annotated with `/* @virtualize */` are virtualized. Use `includeMode: "annotated"` to virtualize only annotated functions in files matched by `include`, leaving the rest native.

## Installation

```bash
pnpm add -D @byteveil/plugin
# or
npm install -D @byteveil/plugin
```

## Basic Usage

### Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { byteveilPlugin } from "@byteveil/plugin";

export default defineConfig({
  plugins: [
    byteveilPlugin({
      format: "module",
      fallback: "native",
    }),
  ],
});
```

### Rollup

```ts
// rollup.config.ts
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  input: "src/main.js",
  output: { file: "bundle.js", format: "esm" },
  plugins: [
    byteveilPlugin({
      format: "esm",
    }),
  ],
};
```

### Webpack

```ts
// webpack.config.js
const { byteveilPlugin } = require("@byteveil/plugin");

module.exports = {
  entry: "./src/main.js",
  output: { filename: "bundle.js" },
  plugins: [
    byteveilPlugin.webpack({
      format: "module",
    }),
  ],
};
```

## Plugin Options

| Option             | Description                                                      | Default              |
| ------------------ | ---------------------------------------------------------------- | -------------------- |
| `format`           | Output module format: `module` / `esm` / `iife`                  | `"module"`           |
| `runtimeSpecifier` | Runtime module specifier for the injected import                 | `"byteveil/runtime"` |
| `fallback`         | Fallback strategy for unsupported syntax: `"native"` / `"error"` | `"native"`           |
| `seed`             | Opcode randomization seed for reproducible builds                | random               |

## More

- [Root README](../../README.md): quick start and CLI usage
- [@byteveil/core](../core/): compiler core and public API
- [Plugin guide](./guide/plugin.md): plugin options and integration details
