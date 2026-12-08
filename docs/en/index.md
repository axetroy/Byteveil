***

layout: home

hero:
name: Byteveil
text: JavaScript bytecode virtualization
tagline: Compile a constrained subset of JavaScript into custom bytecode and run it in a self-contained stack VM to raise the cost of static analysis.
image:
src: /logo.svg
alt: Byteveil
actions: - theme: brand
text: Get Started
link: /en/guide/getting-started - theme: alt
text: Open Playground
link: /en/guide/playground - theme: alt
text: GitHub
link: https://github.com/axetroy/Byteveil

features:

- title: Bytecode virtualization
  details: Constrained function → scope analysis → stack IR → bytecode, interpreted at runtime instead of identifier renaming.
- title: Self-contained output
  details: Output references a runtime entry only; virtualized logic and bytecode ship together in module or IIFE form.
- title: Semantics first
  details: Syntax that cannot be proven safe is rejected or kept native; differential tests compare values, exceptions and side effects.
- title: Reproducible obfuscation
  details: Seeded opcode randomization, constant-pool shuffling, instruction fusion and runtime feature trimming.
- title: Build integrations
  details: Vite / Rollup / Webpack plugins virtualize at build time and inject only the runtime features that are needed.
- title: Observable
  details: Disassembly, diagnostics and runtime feature reporting; development builds keep diagnostics, release builds trim them.

## Documentation

| Document                                      | Description                                         |
| --------------------------------------------- | --------------------------------------------------- |
| [Getting Started](./guide/getting-started)    | Install, mark functions, CLI & API quick start      |
| [Command Line (CLI)](./guide/cli.md)          | All `byteveil` commands and options                 |
| [Programmatic API](./guide/api.md)            | Complete `obfuscate()` options and return values    |
| [Build Plugins](./guide/plugin.md)            | Integrate with Vite / Rollup / Webpack              |
| [Syntax Support](./guide/supported-syntax.md) | Syntax support matrix by ECMAScript version         |
| [Glossary](./guide/glossary.md)               | Plain-English explanations of technical terms       |
| [Architecture](../DESIGN.md)                  | Compiler pipeline, IR, VM Runtime and output format |
