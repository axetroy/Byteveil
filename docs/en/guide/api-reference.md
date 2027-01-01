# API Reference (npm Packages & Entry Points)

Byteveil publishes three npm packages, all ESM (`"type": "module"`) and requiring Node.js >= 20. This page answers **which package to install, what to import, and how to call it**. For function-level options see [Programmatic API](./api.md), for CLI flags see [Command Line (CLI)](./cli.md), and for plugin behavior see [Build Plugins](./plugin.md).

## Packages and Entry Points

| Package            | Purpose                                                            | Exported Entry Points                                                 | Main Exports                                                                                                        |
| ------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `byteveil`         | Main package: CLI + re-exports all public APIs of `@byteveil/core` | `byteveil`, `byteveil/runtime`                                        | `obfuscate`, `compile`, `disassemble`, `createRuntime`; `byteveil` bin                                              |
| `@byteveil/core`   | Compiler pipeline, bytecode container and VM runtime core          | `@byteveil/core`, `@byteveil/core/runtime`, `@byteveil/core/advanced` | Same as above, plus `serialize`, `decode`, `AcornParserAdapter`, diagnostics                                        |
| `@byteveil/plugin` | Vite / Rollup / Rolldown / Webpack / Rspack / esbuild plugins      | `@byteveil/plugin`, `@byteveil/plugin/loader`                         | `byteveilPlugin`, `ByteveilWebpackPlugin`, `ByteveilRspackPlugin`, `byteveilEsbuildPlugin`, `ByteveilPluginOptions` |

> `@byteveil/plugin/loader` is an internal loader registered automatically by the Webpack / Rspack plugin; you normally do not import it directly. `byteveilEsbuildPlugin` dynamically imports esbuild on demand when handling TS / JSX (optional peer dependency).

## Installation

Install whichever combination fits your workflow:

```bash
pnpm add byteveil            # CLI, programmatic API, and byteveil/runtime
pnpm add @byteveil/core      # only the compiler / VM runtime core
pnpm add -D @byteveil/plugin # virtualization during Vite / Rollup / Rolldown / Webpack / Rspack / esbuild builds
```

With npm or yarn, replace `pnpm add` with `npm install` / `yarn add`.

## `byteveil` (Main Package and CLI)

`byteveil` re-exports every stable public API of `@byteveil/core`, so for `obfuscate()` / `compile()` / `disassemble()` installing this package alone is enough.

### Command Line

```bash
npx byteveil list src.js                       # list function candidates and eligibility
npx byteveil build src.js -o protected.js      # generate virtualized output
npx byteveil inspect protected.js              # disassemble the bytecode
```

### Programmatic Usage

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" }, // emits import { createRuntime } from "byteveil/runtime"
  functionName: "checksum",
  seed: 2026,
});
```

See [Programmatic API](./api.md) for the full option table and return value.

## `@byteveil/core` (Compiler and Runtime Core)

For direct access to compilation results, bytecode containers, or custom execution bridges.

- `@byteveil/core`: stable public API including `obfuscate`, `compile`, `findVirtualizationCandidates`, `disassemble`, `serialize`, `decode`, `validateModule`, `createRuntime`, `AcornParserAdapter`, and diagnostic helpers.
- `@byteveil/core/runtime`: complete runtime entry equivalent to `byteveil/runtime`, exporting `createRuntime`.
- `@byteveil/core/advanced`: IR, bytecode builders, opcode maps, and the `execute()` / `executeFunction()` bridges. **These building blocks may change between releases without compatibility guarantees.**

```ts
import { compile, disassemble } from "@byteveil/core";
import { execute } from "@byteveil/core/advanced";

const { module } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

execute(module, { args: [1, 2] }); // 3
console.log(disassemble(module));
```

## `@byteveil/plugin` (Build Plugins)

Vite / Rollup / Rolldown use `byteveilPlugin()`, Webpack / Rspack use `ByteveilWebpackPlugin` / `ByteveilRspackPlugin`, and esbuild uses `byteveilEsbuildPlugin()`. They share `ByteveilPluginOptions`; see [Build Plugins](./plugin.md).

```ts
// vite.config.ts / rollup.config.mjs
import { byteveilPlugin } from "@byteveil/plugin";

export default {
  plugins: [byteveilPlugin({ seed: 2026, fallback: "native" })],
};
```

```js
// webpack.config.mjs
import { ByteveilWebpackPlugin } from "@byteveil/plugin";

export default {
  plugins: [new ByteveilWebpackPlugin({ seed: 2026, fallback: "native" })],
};
```

By default the plugin only processes files with `@virtualize` / `@virtualize-file` annotations; use `include` and `includeMode` to cover a directory or file extension. The runtime is injected as an `import` by default (`runtimeSpecifier` defaults to `"byteveil/runtime"`). In the current version `runtimeMode: "inline"` does not yet bundle the runtime source and throws; for a self-contained output, call `obfuscate()` directly with `runtime: { mode: "inline", source }`. See [Build Plugins](./plugin.md) for details.

## Choosing a Runtime Entry

`obfuscate()` defaults to `runtime: { mode: "none" }`, so the output references a free `createRuntime` variable that the caller must provide. The three modes are:

| Mode                            | How the output obtains `createRuntime`                                     | Typical Use                                                  |
| ------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `none` (default)                | Provided by the caller in scope (for example `globalThis.createRuntime`)   | IIFE, custom loading flows, tests                            |
| `import` (optional `specifier`) | `import { createRuntime } from "byteveil/runtime"` (or a custom module)    | ESM / CommonJS output resolved by a bundler                  |
| `inline` (requires `source`)    | Bundled runtime source embedded directly, making the output self-contained | Single-file distribution without an extra runtime dependency |

`byteveil/runtime` and `@byteveil/core/runtime` are the same complete runtime (core interpreter plus all syntax features); no trimmed variants are generated per output. `runtime: { mode: "import", specifier }` lets you substitute a custom runtime module.

## Related Links

- [Compatibility](./compatibility.md) - runtime, build tool, CSP and version boundaries
- [Programmatic API](./api.md) - full `obfuscate()` options and return value
- [Command Line (CLI)](./cli.md) - `byteveil` command usage
- [Build Plugins](./plugin.md) - file selection, framework variants and plugin options
- [Glossary](./glossary.md) - bytecode, slots, loop plans and other terms
- [Supported Syntax](./supported-syntax.md) - which syntax can be virtualized
