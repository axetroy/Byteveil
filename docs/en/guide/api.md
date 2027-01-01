# Programmatic API

For installation, package entry points and runtime imports, see [API Reference (npm Packages & Entry Points)](./api-reference.md). This page focuses on the `byteveil` programmatic API.

`byteveil` re-exports the full public API of `@byteveil/core`.

```ts
import {
  obfuscate,
  compile,
  findVirtualizationCandidates,
  disassemble,
} from "byteveil";
```

`execute()` and other compiler building blocks live in the advanced entry `@byteveil/core/advanced`; see "Advanced entry" below.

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

| Option                            | Default            | Description                                                                                                           |
| --------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `sourceType`                      | `"module"`         | `"script"` or `"module"`                                                                                              |
| `ecmaVersion`                     | `"latest"`         | ECMAScript version passed to the parser                                                                               |
| `functionName`                    | —                  | Virtualize only the named function                                                                                    |
| `selection`                       | `"auto"`           | `"auto"` selects annotated functions when present, else all functions; `"annotated"` selects annotated functions only |
| `moduleBody`                      | `false`            | Keep `import` / `export` and virtualize the rest of the module body as a whole                                        |
| `hostBindings`                    | `"bridge"`         | How module-level bindings are bridged: `"bridge"` / `"off"` / `"error"`                                               |
| `format`                          | `"module"`         | `"module"`, `"commonjs"` or `"iife"`                                                                                  |
| `seed`                            | `0`                | Opcode randomization seed; the same seed reproduces the mapping                                                       |
| `fallback`                        | `"error"`          | `"native"` keeps uncompilable functions; `"error"` throws                                                             |
| `runtime`                         | `{ mode: "none" }` | How the output gets the runtime: `none`, `import` (module or commonjs) or `inline` (requires `source`)                |
| `bytecode`                        | —                  | Supply serialized bytecode and skip source compilation                                                                |
| `functionId`                      | `0`                | Entry function id when using external bytecode                                                                        |
| `compression`                     | `false`            | LZSS-compress the container payload when it actually gets smaller                                                     |
| `globalCode`                      | `false`            | Target represents script global code; used in special cases such as test runners                                      |
| `aggregate`                       | `"function"`       | `"module"` merges targets into one module with a shared pool and runtime instance                                     |
| `obfuscation.constantPoolShuffle` | `true`             | Enabled by default; shuffle the constant pool with `seed`, set `false` to disable                                     |

### Result

| Field         | Description                                                                  |
| ------------- | ---------------------------------------------------------------------------- |
| `code`        | Final source with runtime initialization and wrappers                        |
| `diagnostics` | `Diagnostic[]` with info / warning entries                                   |
| `usedOpcodes` | Logical opcodes used by this product; usable for a trimmed runtime prototype |

::: tip Output format and runtime
Default output is `module` format, which automatically inserts `import { createRuntime } from "byteveil/runtime";`. With `format: "commonjs"`, the runtime is loaded with `require("byteveil/runtime")` and source `import` / `export` declarations become `require` / `exports`. If using `format: "iife"`, `createRuntime(...)` in the output is a free variable that must be provided globally.
:::

## Runtime entry

There is a single, complete runtime: the core interpreter plus class / private members, iteration protocol, methods / accessors and every other syntax feature are assembled together. No trimmed variants are produced:

| Entry              | Contents                               |
| ------------------ | -------------------------------------- |
| `byteveil/runtime` | Core interpreter + all syntax features |

`@byteveil/core/runtime` is an equivalent entry. `runtime: { mode: "import", specifier }` can replace it with a custom runtime module; `runtime: { mode: "inline", source }` requires bundled runtime source (including `createRuntime`) and makes the output self-contained.

## compile(source, options?)

Compile without generating source; returns the bytecode module and IR.

```ts
import { compile } from "byteveil";
import { execute } from "@byteveil/core/advanced";

const { module, name } = compile(`function add(a, b) { return a + b; }`, {
  functionName: "add",
});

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

## Advanced entry `@byteveil/core/advanced`

The main entry keeps the stable API only. IR, bytecode builders, opcode maps, the `execute()` bridge and other implementation building blocks live in `@byteveil/core/advanced`; they may change between releases without compatibility guarantees.

## Disassembly

```ts
import { disassemble } from "byteveil";

console.log(disassemble(module));
```

Useful for checking instruction sequences during development. Release output is still reversible; disassembly is for debugging and differential tests, not a security guarantee.
