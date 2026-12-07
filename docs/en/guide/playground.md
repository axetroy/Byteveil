# Playground

The playground below runs `byteveil` locally in your browser: edit JavaScript, generate virtualized output and execute it to inspect `console` output. No code is uploaded.

<Playground />

## Notes

- **Input**: functions annotated with `// @virtualize` are virtualized. Edit the code and run again.
- **Seed**: controls opcode randomization and constant-pool shuffling; the same seed produces the same output.
- **Keep native**: when enabled, candidates that cannot compile keep their original implementation instead of failing.
- **Console output**: the playground uses `format: "iife"` and injects the full `createRuntime` into the execution scope, so results are visible immediately.

::: warning Demo environment
The playground uses the full runtime and disables compression. For real projects, build through the CLI / API so the bundler can include only the runtime features you need.
:::

## Run locally

```bash
pnpm install
pnpm run docs:dev
```

Open the address printed by the dev server. The site follows your browser language and lets you switch between Chinese / English and light / dark themes from the navigation bar.
