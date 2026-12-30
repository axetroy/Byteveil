# byteveil

English | [简体中文](./README.zh.md)

The CLI and public API re-export package of Byteveil. It provides the `byteveil` executable and re-exports the public API of `@byteveil/core`, so it can be called directly from build scripts or Node.js.

## Installation

```bash
pnpm add -D byteveil
# or
npm install -D byteveil
```

## Basic Usage

### CLI

```bash
# List functions that can be virtualized
byteveil list src.js

# Only print candidate names (useful for script parsing)
byteveil list src.js --quiet

# Build an artifact (module format by default, inserts a byteveil/runtime import)
byteveil build src.js -o protected.js

# No import: the artifact is an IIFE (provide a global createRuntime yourself)
byteveil build src.js -o protected.js --format iife
```

### Programmatic API

```ts
import { obfuscate } from "byteveil";

const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
});
```

The `byteveil` package contains no compilation logic itself; all compilation capabilities are re-exported from `@byteveil/core`.

## More

- [Root README](../../README.md): quick start and build script examples
- [@byteveil/core](../core/): compiler core and public API details
- [Architecture design](../../DESIGN.md): artifact formats and the runtime entry
