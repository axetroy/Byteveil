# Programmatic API

`byteveil` re-exports the full public API of `@byteveil/core`.

```ts
import {
  obfuscate,
  compile,
  execute,
  findVirtualizationCandidates,
  disassemble,
  version,
} from "byteveil";
```

## obfuscate(source, options?)

Compile target functions to bytecode and produce patched source plus runtime initialization.

```ts
import { obfuscate } from "byteveil";

const { code, diagnostics, runtimeFeatures } = obfuscate(source, {
  format: "module",
  emitRuntimeImport: true,
  functionName: "checksum",
  seed: 2026,
  fallback: "native",
  compression: true,
});
```

### Options

| Option                            | Default              | Description                                                                       |
| --------------------------------- | -------------------- | --------------------------------------------------------------------------------- |
| `sourceType`                      | `"module"`           | `"script"` or `"module"`                                                          |
| `ecmaVersion`                     | `"latest"`           | ECMAScript version passed to the parser                                           |
| `functionName`                    | —                    | Virtualize only the named function                                                |
| `format`                          | `"module"`           | `"module"` or `"iife"`                                                            |
| `seed`                            | `0`                  | Opcode randomization seed; the same seed reproduces the mapping                   |
| `fallback`                        | `"error"`            | `"native"` keeps uncompilable functions; `"error"` throws                         |
| `runtimeSpecifier`                | `"byteveil/runtime"` | Runtime module specifier used for the injected import                             |
| `emitRuntimeImport`               | `false`              | Emit the runtime `import` (only with `format: "module"`)                          |
| `bytecode`                        | —                    | Supply serialized bytecode and skip source compilation                            |
| `functionId`                      | `0`                  | Entry function id when using external bytecode                                    |
| `compression`                     | `false`              | LZSS-compress the container payload when it actually gets smaller                 |
| `aggregate`                       | `"function"`         | `"module"` merges targets into one module with a shared pool and runtime instance |
| `obfuscation.constantPoolShuffle` | `false`              | Shuffle the constant pool together with `seed`                                    |

### Result

| Field             | Description                                                   |
| ----------------- | ------------------------------------------------------------- |
| `code`            | Final source with runtime initialization and wrappers         |
| `diagnostics`     | `Diagnostic[]` with info / warning entries                    |
| `runtimeFeatures` | Optional features needed: `classes` / `iterators` / `methods` |

::: tip Output format and runtime
Default output is `module` format, which automatically inserts `import { createRuntime } from "byteveil/runtime";`. If using `format: "iife"`, `createRuntime(...)` in the output is a free variable that must be provided globally.
:::

## Runtime entries

| Entry                                | Contents                                           |
| ------------------------------------ | -------------------------------------------------- |
| `byteveil/runtime`                   | Core interpreter + all optional features           |
| `byteveil/runtime/core`              | Core interpreter only                              |
| `byteveil/runtime/features/class`    | class / private members / inheritance              |
| `byteveil/runtime/features/iterator` | Iteration protocol (spread, destructuring, for-of) |
| `byteveil/runtime/features/methods`  | Methods, accessors, fields and `super` writes      |

`@byteveil/core/runtime` and `@byteveil/core/runtime/core` are equivalent entries.

## compile(source, options?)

Compile without generating source; returns the bytecode module and IR.

```ts
import { compile, execute } from "byteveil";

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

## Disassembly

```ts
import { disassemble } from "byteveil";

console.log(disassemble(module));
```

Useful for checking instruction sequences during development. Release output is still reversible; disassembly is for debugging and differential tests, not a security guarantee.
