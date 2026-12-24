# Programmatic API

`byteveil` re-exports the full public API of `@byteveil/core`.

```ts
import {
  obfuscate,
  compile,
  createRuntime,
  findVirtualizationCandidates,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
} from "byteveil";
```

Synchronous execution helpers (`execute` / `executeFunction` / `createExecutor`) are exported by `@byteveil/core/advanced`.

## obfuscate(source, options?)

Compile target functions to bytecode and produce patched source plus runtime initialization.

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  functionName: "checksum",
  seed: 2026,
  fallback: "native",
  compression: true,
});
```

### Options

| Option                            | Default            | Description                                                                       |
| --------------------------------- | ------------------ | --------------------------------------------------------------------------------- |
| `sourceType`                      | `"module"`         | `"script"` or `"module"`                                                          |
| `ecmaVersion`                     | `"latest"`         | ECMAScript version passed to the parser                                           |
| `functionName`                    | —                  | Virtualize only the named function                                                |
| `moduleBody`                      | `false`            | Keep `import` / `export` and virtualize the rest of the module body as a whole    |
| `format`                          | `"module"`         | `"module"` or `"iife"`                                                            |
| `seed`                            | `0`                | Seed for constant-pool string masking; the same seed reproduces the output        |
| `fallback`                        | `"error"`          | `"native"` keeps uncompilable functions; `"error"` throws                         |
| `runtime`                         | `{ mode: "none" }` | How the output gets the runtime: `none`, `import` (module only) or `inline`       |
| `bytecode`                        | —                  | Supply a v18 register container (`BVRG`) and skip source compilation              |
| `functionId`                      | `0`                | Entry function id when using external bytecode                                    |
| `compression`                     | `false`            | LZSS-compress the container payload when it actually gets smaller                 |
| `aggregate`                       | `"function"`       | `"module"` merges targets into one module with a shared pool and runtime instance |
| `obfuscation.constantPoolShuffle` | `false`            | Shuffle the constant pool together with `seed`                                    |

### Result

| Field         | Description                                           |
| ------------- | ----------------------------------------------------- |
| `code`        | Final source with runtime initialization and wrappers |
| `diagnostics` | `Diagnostic[]` with info / warning entries            |

::: tip Output format and runtime
Default output is `module` format, which automatically inserts `import { createRuntime } from "byteveil/runtime";`. If using `format: "iife"`, `createRuntime(...)` in the output is a free variable that must be provided globally.
:::

## Runtime entry

There is a single, complete runtime: the register VM interpreter plus class / private members, iteration protocol, methods / accessors and every other syntax feature are assembled together. No trimmed variants are produced:

| Entry              | Contents                                      |
| ------------------ | --------------------------------------------- |
| `byteveil/runtime` | Register VM interpreter + all syntax features |

`@byteveil/core/runtime` is an equivalent entry. `runtime: { mode: "import", specifier }` can replace it with a custom runtime module.

## compile(source, options?)

Compile without generating source; returns the register module (`RegModule`) and IR.

```ts
import { compile, encodeRegModuleBinary } from "byteveil";
import { execute } from "@byteveil/core/advanced";

const { module, name } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

const bytes = encodeRegModuleBinary(module);
const value = execute(module, { args: [1, 2] }); // 3
```

`compile()` throws on unsupported syntax. Use `obfuscate()` when you need a fallback policy.

## findVirtualizationCandidates(source, options?)

Parse source and return function candidates with eligibility results. The CLI `list` command is built on it.

```ts
import { findVirtualizationCandidates } from "byteveil";

const report = findVirtualizationCandidates(source, {
  sourceType: "module",
});

for (const fn of report.functions) {
  console.log(fn.name, fn.eligible, fn.reason);
}
```

## Disassembly and container codec

```ts
import {
  compile,
  decodeRegModuleBinary,
  disassembleRegModule,
  encodeRegModuleBinary,
} from "byteveil";

const { module } = compile(`function add(a, b) { return a + b; }`);
const bytes = encodeRegModuleBinary(module);
const restored = decodeRegModuleBinary(bytes);
console.log(disassembleRegModule(restored));
```

Useful for inspecting constant pools, function tables and code during development. Release output is still reversible; disassembly is for debugging and differential tests, not a security guarantee.
