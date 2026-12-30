# Architecture

Byteveil's compiler pipeline has four layers: frontend, analysis & IR, backend and runtime. The full design baseline is in [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md) at the repository root.

## Pipeline

```text
source
  │  Acorn parsing (parser adapter)
  ▼
AST + comments
  │  @virtualize / @native detection, function discovery
  ▼
candidate functions
  │  eligibility analysis (parsing ≠ VM support)
  ▼
scope / binding analysis
  │
  ▼
stack IR
  │  IR verification, instruction fusion
  ▼
bytecode
  │  container serialization, optional compression, opcode map, constant-pool shuffle
  ▼
patched source + runtime initialization
  │
  ▼
module / iife output
```

## Modules

| Layer       | Directory                            | Responsibility                             |
| ----------- | ------------------------------------ | ------------------------------------------ |
| Frontend    | `frontend/parser`, `frontend/ast`    | Parser adapter, AST traversal, directives  |
| Analysis    | `analysis/`                          | Scope, bindings and eligibility            |
| IR          | `ir/`                                | Stack IR, optimization and verification    |
| Backend     | `backend/bytecode`, `backend/output` | ISA, serialization, compilation, patching  |
| Runtime     | `runtime/`                           | Stack VM interpreter and optional handlers |
| Diagnostics | `diagnostics/`                       | Errors / warnings / info and formatting    |

## Runtime model

- Function locals live in a **flat Cell array**; closures share the same cells.
- The VM uses stack instructions with operands from the constant pool, local slots and the global object.
- The runtime is a single complete entry (`byteveil/runtime`): the core interpreter is assembled together with class, iteration protocol, methods/accessors and other feature handlers.
- `async` / generators suspend and resume through the host; the runtime owns frames and scheduling.
- TDZ, exception tables, iterator closing and `finally` cleanup are expressed at the bytecode level.

## Principles

1. **Semantics before obfuscation strength**: reject or fall back when correctness cannot be proven.
2. **Selective virtualization**: only process annotated functions.
3. **Replaceable frontend**: IR does not depend on Acorn node types.
4. **Minimal runtime**: output only references the runtime entry (or embeds bundled runtime source explicitly); virtualized logic and bytecode ship together.
5. **Disassemblable and diff-testable**: keep diagnostics in development, trim in release.
6. **Parsing ≠ VM support**: the two states are tracked separately.

## Learn more

- [Supported syntax](/en/guide/supported-syntax): capability boundaries and limits
- [Programmatic API](/en/guide/api): compilation, execution and disassembly
- [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md): full architecture and formats
