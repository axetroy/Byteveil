# @byteveil/plugin

English | [简体中文](./README.zh.md)

The build plugin package of Byteveil, providing automatic virtualization at bundle time for Vite, Rollup, and Webpack. Plugins choose the runtime entry based on `RuntimeFeatureSet` and **virtualize only functions annotated with `@virtualize`** (`selection: "annotated"`): unannotated modules pass through untouched, and unannotated functions in an annotated module keep their native implementation.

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
      emitRuntimeImport: true,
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
      emitRuntimeImport: true,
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
      emitRuntimeImport: true,
    }),
  ],
};
```

## Plugin Options

| Option              | Description                                                      | Default    |
| ------------------- | ---------------------------------------------------------------- | ---------- |
| `format`            | Output module format: `module` / `esm` / `iife`                  | `"module"` |
| `emitRuntimeImport` | Whether to insert a runtime import into the output               | `true`     |
| `fallback`          | Fallback strategy for unsupported syntax: `"native"` / `"error"` | `"native"` |
| `seed`              | Opcode randomization seed for reproducible builds                | random     |

## More

- [Root README](../../README.md): quick start and CLI usage
- [@byteveil/core](../core/): compiler core and public API
- [Plugin guide](./guide/plugin.md): plugin options and integration details
