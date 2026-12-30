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
      seed: 2026,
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
      seed: 2026,
    }),
  ],
};
```

### Webpack

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  entry: "./src/main.js",
  output: { filename: "bundle.js" },
  plugins: [
    new ByteveilWebpackPlugin({
      seed: 2026,
    }),
  ],
};
```

`@byteveil/plugin` is an ES module. Use `import` in your config file; if you use `require`, Node.js 20.19 or newer is needed.

## Plugin Options

| Option             | Description                                                                | Default                          |
| ------------------ | -------------------------------------------------------------------------- | -------------------------------- |
| `include`          | Module id regexps to virtualize explicitly                                 | `undefined`                      |
| `includeMode`      | How matched files are virtualized: `"whole-file"` / `"annotated"`          | `"whole-file"`                   |
| `exclude`          | Module id regexps to skip                                                  | `[/node_modules/]`               |
| `format`           | Output module format; only `"module"` is supported                         | `"module"`                       |
| `sourceType`       | How source modules are parsed                                              | `"module"`                       |
| `ecmaVersion`      | ECMAScript parse version                                                   | `"latest"`                       |
| `fallback`         | Fallback strategy for unsupported syntax: `"native"` / `"error"`           | `"error"`                        |
| `hostBindings`     | How module-level bindings are bridged: `"bridge"` / `"off"` / `"error"`    | `"bridge"`                       |
| `moduleBody`       | Force whole-module virtualization                                          | `false`                          |
| `runtimeSpecifier` | Runtime module specifier for the injected import                           | `"byteveil/runtime"`             |
| `runtimeMode`      | Runtime output mode: `"import"` / `"inline"` (inline is not available yet) | `"import"`                       |
| `seed`             | Opcode randomization seed for reproducible builds                          | `undefined` (same as `0`)        |
| `compression`      | Compress the bytecode payload when it gets smaller                         | `false`                          |
| `aggregate`        | Aggregation granularity: `"function"` / `"module"`                         | `"function"`                     |
| `functionName`     | Only process functions with this name                                      | `undefined`                      |
| `obfuscation`      | Bytecode-level options such as `constantPoolShuffle`                       | `{ constantPoolShuffle: false }` |

## Framework files (TS / JSX / Vue)

Variant extensions (`.ts`, `.tsx`, `.jsx`, `.vue`) are **not** default candidates — configure `include` to select them. Because transpilers may strip `/* @virtualize */` comments, use the default `includeMode: "whole-file"` for TS/JSX/TSX, and `includeMode: "annotated"` for Vue `<script setup>` without `lang.ts`. Vue SFCs require `@vitejs/plugin-vue` to run before the Byteveil plugin. See the [plugin guide](../../docs/guide/plugin.md#框架变体文件typescript--jsx--vue) for details.

## More

- [Root README](../../README.md): quick start and CLI usage
- [@byteveil/core](../core/): compiler core and public API
- [Plugin guide](../../docs/guide/plugin.md): plugin options and integration details
