# CLI

The `byteveil` package installs the `byteveil` command. Running it without a subcommand is equivalent to `list`. `byteveil --version` (or `-v`) prints the version.

## byteveil list

List function candidates in a file with their eligibility result.

```bash
byteveil list src.js
byteveil list src.js --quiet
```

| Option    | Default | Description               |
| --------- | ------- | ------------------------- |
| `--quiet` | `false` | Print function names only |

The parse mode is detected automatically: it tries ES module first and falls back to script. Normal output includes each function's source range, parameter count, `@virtualize` / `@native` directive and whether it is eligible.

## byteveil build

Compile target functions to bytecode, replace them with runtime calls and write the output file.

```bash
byteveil build src.js -o protected.js
byteveil build src.js -o protected.js --format module --seed 42
byteveil build src.js --function checksum
```

| Option                       | Default        | Description                                                                                                |
| ---------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------- |
| `-o, --out <file>`           | `byteveil.js`  | Output file                                                                                                |
| `--format <format>`          | `module`       | `module` (inserts a runtime import), `commonjs` (`require`) or `iife` (`createRuntime` is a free variable) |
| `--function <name>`          | all candidates | Virtualize only the named function                                                                         |
| `--module-body`              | off            | Keep `import` / `export` and virtualize the rest of the module body as a whole                             |
| `--seed <n>`                 | unset          | Seed for a reproducible physical opcode mapping                                                            |
| `--no-constant-pool-shuffle` | on             | Disable constant pool shuffling (enabled by default; deterministic with `seed`)                            |

Default output is `module` format, which inserts `import { createRuntime } from "byteveil/runtime";` for a bundler to resolve. With `--format commonjs`, the runtime is loaded with `require("byteveil/runtime")` and `import` / `export` declarations become CommonJS. If using `--format iife`, the output does not embed the runtime; `createRuntime` is a free variable in the product and must be provided globally.

Multiple targets in one file are always aggregated into one runtime and bytecode container. References to module-level bindings get live accessor bridges by default, with no extra configuration.

## byteveil inspect

Compile the source to bytecode first, then print the disassembly: logical opcodes, constant pools, function tables and jump targets. The underlying disassembler is exported by `@byteveil/core` as `disassemble` and usable programmatically.

```bash
byteveil inspect output.js
byteveil inspect output.js --function checksum
```

| Option                  | Description                         |
| ----------------------- | ----------------------------------- |
| `-f, --function <name>` | Disassemble only the named function |

The parse mode is also detected automatically: it tries ES module first and falls back to script.

## Exit codes and diagnostics

- Parse errors, ineligible targets and compile failures exit non-zero.
- Warnings (for example a candidate kept native) go to stderr without preventing output.
- Keep stderr in CI so rejected syntax is easy to find.
