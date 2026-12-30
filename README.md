# Byteveil

English | [简体中文](./README.zh.md)

> JavaScript bytecode virtualization / obfuscation engine. Compiles a restricted JS function subset into custom bytecode and embeds a stack-based VM Runtime, so protected logic runs in self-contained `.js` files. Goal: **raise the cost of static analysis**, not provide cryptographic confidentiality.

## 🎯 Why Byteveil?

**Battle-tested semantic virtualization.** Byteveil's VM is differential-tested against the [ECMAScript Test262 conformance suite](https://github.com/tc39/test262), the official JavaScript standards test suite. The project uses `tests/test262/baseline.json` as its reference baseline — this baseline comprises 21,220 tests and serves as the compliance benchmark.

| Metric                        | Status                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ✅ **Pass rate**              | **100%** of the project's Test262 baseline (21,220 tests pass)                                                                             |
| 🛡️ **Behavioral differences** | Tracked via the test262 runner; any reduction in pass count is flagged as a regression and addressed per the project's contribution guide. |

The baseline ensures reliable semantic virtualization of annotated functions. The VM purposefully constrains some ES features to stay minimal and focused on the goal: making static analysis harder, not reimplementing the full language.

**CSP-safe runtime.** The VM Runtime and virtualized output do not depend on `eval` / `new Function`, so they work under a strict Content Security Policy (CSP) that disables `unsafe-eval`.

## Use Cases

Byteveil is suitable for scenarios where part of the JS logic needs to be "hidden" in the product and reverse engineering / static analysis made harder, such as:

- Core algorithms, license checks, and anti-bot logic in frontend web apps
- Sensitive business rules in Node.js products
- Selective virtualization of selected functions via Vite / Rollup / Webpack build plugins at build time

It is not an encryption tool; logic is compiled into bytecode to make static analysis tools harder to directly understand the original logic.

## Quick Start

### Using the CLI

```bash
pnpm install byteveil
byteveil build src.js -o protected.js
```

### Using the Programmatic API

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}
`;

const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
  seed: 2026,
});

console.log(code); // runnable protected source
```

Add `// @virtualize` before a function; the compiler will only virtualize annotated functions:

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}
```

Without `// @virtualize`, all compilable top-level functions become candidates; uncompilable candidates cause build failure by default, or you can use `fallback: "native"` to keep the original implementation. The build plugin does not process files without annotations by default; select files with `include` or a file-level `/* @virtualize-file */` marker.

### 2. Build (CLI)

```bash
byteveil build src.js -o protected.js
```

Default output is `module` format, which inserts:

```js
import { createRuntime } from "byteveil/runtime";
```

Resolve with Vite, Rollup, Webpack, etc. If you want output without `import`, use `--format iife` (you need to provide a global `createRuntime` yourself).

### 3. Build (Programmatic API)

```ts
import { obfuscate } from "byteveil";

const source = `
// @virtualize
function add(a, b) {
  return a + b;
}
`;

const { code, diagnostics } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  fallback: "native",
  seed: 2026,
});

console.log(code); // complete runnable source code
```

`code` is complete runnable source code; `diagnostics` is the diagnostic list.

## Packages

| Package           | npm name           | Purpose                                     |
| ----------------- | ------------------ | ------------------------------------------- |
| `packages/core`   | `@byteveil/core`   | Compiler pipeline and public API            |
| `packages/cli`    | `byteveil`         | `byteveil` command line tool and public API |
| `packages/plugin` | `@byteveil/plugin` | Vite / Rollup / Webpack build plugins       |

More usage:

- [Quick Start](./docs/guide/getting-started.md)
- [Command Line (CLI)](./docs/guide/cli.md)
- [Programmatic API](./docs/guide/api.md)
- [Build Plugins](./docs/en/guide/plugin.md)
- [Supported Syntax Matrix](./docs/guide/supported-syntax.md)
- [Architecture Design](./DESIGN.md)

## Development Scripts

| Script                   | Description                             |
| ------------------------ | --------------------------------------- |
| `pnpm install`           | Install dependencies                    |
| `pnpm run build`         | Build all packages in topological order |
| `pnpm run typecheck`     | Type check (no emit)                    |
| `pnpm run lint`          | ESLint                                  |
| `pnpm run lint:fix`      | ESLint auto-fix                         |
| `pnpm run format`        | Prettier write                          |
| `pnpm run format:check`  | Prettier check (CI)                     |
| `pnpm run test`          | Vitest (unit / integration / diff)      |
| `pnpm run test:coverage` | Vitest + V8 coverage                    |
| `pnpm run release`       | Build and release via Changesets        |

CI runs `format → lint → typecheck → test → build` on Node 26 only (the test suite uses `using` / `await using`).

## About test262 Submodule (Optional)

The repo places Test262 as a **read-only git submodule** in `test262/`, used only for CI syntax-level differential diagnosis, **not required for daily development**.

**Without Submodule**

If you don't need to run Test262 differential tests, clone only the main repo and create an empty placeholder directory in the root so differential tests don't error:

```bash
git clone https://github.com/axetroy/Byteveil.git   # without --recurse-submodules
cd Byteveil
mkdir -p test262           # empty directory placeholder
echo "*" > test262/.gitignore
```

Vitest differential tests run normally; only `tests/test262/runner.mjs` is skipped (CI's `test262` job will `--init` the submodule as needed, not affecting the main pipeline).

## License

MIT — see [LICENSE](./LICENSE).

---
