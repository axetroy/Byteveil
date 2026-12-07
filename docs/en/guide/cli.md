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
byteveil build src.js -o protected.js --format iife --seed 42
byteveil build src.js --function checksum
```

| Option              | Default        | Description                                     |
| ------------------- | -------------- | ----------------------------------------------- |
| `-o, --out <file>`  | `byteveil.js`  | Output file                                     |
| `--format <format>` | `module`       | `module` (inserts a runtime import) or `iife`   |
| `--function <name>` | all candidates | Virtualize only the named function              |
| `--seed <n>`        | unset          | Seed for a reproducible physical opcode mapping |

`module` output contains `import { createRuntime } from "byteveil/runtime";` for a bundler to resolve. `iife` output does not embed the runtime; the CLI warns on stderr and you must provide `createRuntime` globally.

## byteveil inspect

`inspect` is currently a placeholder: it reports that bytecode disassembly is not wired into the CLI and falls back to the function candidate report. The disassembler itself is exported by `@byteveil/core` and usable programmatically.

## Exit codes and diagnostics

- Parse errors, ineligible targets and compile failures exit non-zero.
- Warnings (for example a candidate kept native) go to stderr without preventing output.
- Keep stderr in CI so rejected syntax is easy to find.
