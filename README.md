# Byteveil

> JavaScript Bytecode Virtualization & Obfuscation Engine

Byteveil compiles a constrained subset of JavaScript functions into a custom
bytecode and embeds a small stack-based VM runtime so the protected logic runs
inside a self-contained `.js` file. The goal is to raise the cost of static
analysis — not to provide cryptographic secrecy. See
[`DESIGN.md`](./DESIGN.md) for the full architecture.

> **Status:** the compiler pipeline, VM runtime, CLI and build plugins are
> implemented. See the [support matrix](./docs/guide/supported-syntax.md) for
> current syntax coverage and [ROADMAP.md](./ROADMAP.md) for future work.

## Packages

| Package           | npm name           | Purpose                          |
| ----------------- | ------------------ | -------------------------------- |
| `packages/core`   | `@byteveil/core`   | Compiler pipeline & public API   |
| `packages/cli`    | `byteveil`         | `byteveil` CLI + re-exported API |
| `packages/plugin` | `@byteveil/plugin` | Vite / Rollup / Webpack 构建插件 |

## Requirements

- Node.js >= 20
- pnpm (see `packageManager` in `package.json`)

## Getting started

```bash
pnpm install
pnpm run build
pnpm run test
```

## CLI

```bash
# List virtualizable function candidates in a file
byteveil list src.js

# Only print candidate names
byteveil list src.js --quiet
```

## Scripts

| Script                   | Description                      |
| ------------------------ | -------------------------------- |
| `pnpm run build`         | Build all packages (topological) |
| `pnpm run typecheck`     | Type-check without emitting      |
| `pnpm run lint`          | ESLint over the workspace        |
| `pnpm run format`        | Prettier write                   |
| `pnpm run format:check`  | Prettier check (CI)              |
| `pnpm run test`          | Vitest run                       |
| `pnpm run test:coverage` | Vitest with V8 coverage          |
| `pnpm run release`       | Build + publish via Changesets   |

## Engineering

- **Monorepo:** pnpm workspaces + per-package TypeScript configs
- **Lint / format:** ESLint v9 (flat config) + Prettier
- **Test:** Vitest + V8 coverage (unit, integration, differential-ready)
- **Git hooks:** Husky + lint-staged + Commitlint (Conventional Commits)
- **CI:** GitHub Actions (Node 20 / 22 / 24: format → lint → typecheck → test → build)
- **Release:** Changesets → automated versioning & npm publish

## 语法支持

按 ECMAScript 版本（ES5 / ES2015 / ES2016 …）分类的语法支持矩阵见
[`docs/guide/supported-syntax.md`](./docs/guide/supported-syntax.md)。

## License

MIT — see [LICENSE](./LICENSE).
