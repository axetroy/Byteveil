# CLI

The `byteveil` package installs the `byteveil` command. Running it without a subcommand is equivalent to `list`.

## byteveil list

List function candidates in a file with their eligibility result.

```bash
byteveil list src.js
byteveil list src.js --quiet
```

| Option                 | Default  | Description                   |
| ---------------------- | -------- | ----------------------------- |
| `--source-type <type>` | `module` | Parse as `script` or `module` |
| `--quiet`              | `false`  | Print function names only     |

Normal output includes each function's source range, parameter count, `@virtualize` / `@native` directive and whether it is eligible.

## byteveil build

Compile target functions to bytecode, replace them with runtime calls and write the output file.

```bash
byteveil build src.js -o protected.js
byteveil build src.js -o protected.js --format module --seed 42
byteveil build src.js --function checksum
```

| Option                   | Default        | Description                                                                                    |
| ------------------------ | -------------- | ---------------------------------------------------------------------------------------------- |
| `-o, --out <file>`       | `byteveil.js`  | Output file                                                                                    |
| `--format <format>`      | `module`       | `module` (inserts a runtime import) or `iife` (`createRuntime` is a free variable)             |
| `--function <name>`      | all candidates | Virtualize only the named function                                                             |
| `--module-body`          | off            | Keep `import` / `export` and virtualize the rest of the module body as a whole                 |
| `--seed <n>`             | unset          | Seed for a reproducible physical opcode mapping                                                |
| `--aggregate <mode>`     | `function`     | `module` shares one runtime and bytecode container across all targets in a file                |
| `--host-bindings <mode>` | `bridge`       | Outer variables: `bridge` adds live accessors, `off` skips the bridge, `error` stops the build |

Default output is `module` format, which inserts `import { createRuntime } from "byteveil/runtime";` for a bundler to resolve. If using `--format iife`, the output does not embed the runtime; `createRuntime` is a free variable in the product and must be provided globally.

## byteveil inspect

Compile the source to bytecode first, then print the disassembly: logical opcodes, constant pools, function tables and jump targets. The underlying disassembler is exported by `@byteveil/core` as `disassemble` and usable programmatically.

```bash
byteveil inspect output.js
byteveil inspect output.js --function checksum --source-type script
```

## Exit codes and diagnostics

- Parse errors, ineligible targets and compile failures exit non-zero.
- Warnings (for example a candidate kept native) go to stderr without preventing output.
- Keep stderr in CI so rejected syntax is easy to find.
