# Architecture

Byteveil's compiler pipeline has four layers: frontend, analysis & IR, register VM backend and runtime. The full design baseline is in [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md) at the repository root.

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
IR (stack dataflow)
  │  IR verification, constant propagation, fusion and slot reuse
  ▼
register bytecode
  │  v18 container serialization, optional compression, constant-pool shuffle
  ▼
patched source + runtime initialization
  │
  ▼
module / iife output
```

## Modules

| Layer       | Directory                         | Responsibility                                  |
| ----------- | --------------------------------- | ----------------------------------------------- |
| Frontend    | `frontend/parser`, `frontend/ast` | Parser adapter, AST traversal, directives       |
| Analysis    | `analysis/`                       | Scope, bindings and eligibility                 |
| IR          | `ir/`                             | IR construction, optimization and verification  |
| Backend     | `vm/`, `backend/output`           | Register ISA, codec, patching and bundling      |
| Runtime     | `runtime/`                        | Runtime entry, arguments and bare-array helpers |
| Diagnostics | `diagnostics/`                    | Errors / warnings / info and formatting         |

## Runtime model

- Function locals live in a **flat Cell array**; closures share the same cells.
- The VM is a register interpreter: instructions address registers directly and keep no operand stack. Values that cross basic blocks are moved to registers during lowering.
- Instructions use a 1-byte opcode plus fixed u16 operands; constant indices, slots, registers and jump targets all use u16.
- There is a single complete runtime entry with all syntax features; `createRuntime(bytes, { supportedOpcodes })` can validate the opcode subset used by the output.
- `async` / generators suspend and resume through the host; the runtime owns frames and scheduling.
- TDZ, exception tables, iterator closing and `finally` cleanup are expressed at the bytecode level.

## Principles

1. **Semantics before obfuscation strength**: reject or fall back when correctness cannot be proven.
2. **Selective virtualization**: only process annotated functions.
3. **Replaceable frontend**: IR does not depend on Acorn node types.
4. **Clear runtime boundary**: a single complete runtime entry, delivered by import, inline or a custom module.
5. **Disassemblable and diff-testable**: keep diagnostics and module dumps in development; release builds output encoded and compressed payloads.
6. **Parsing ≠ VM support**: the two states are tracked separately.

## Learn more

- [Supported syntax](/en/guide/supported-syntax): capability boundaries and limits
- [Programmatic API](/en/guide/api): compilation, execution and disassembly
- [DESIGN.md](https://github.com/axetroy/Byteveil/blob/main/DESIGN.md): full architecture and formats
