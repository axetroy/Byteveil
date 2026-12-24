---
layout: home

hero:
  name: Byteveil
  text: JavaScript bytecode virtualization
  tagline: Compile a constrained subset of JavaScript into custom bytecode and run it in a self-contained register VM to raise the cost of static analysis.
  image:
    src: /logo.svg
    alt: Byteveil
  actions:
    - theme: brand
      text: Get Started
      link: /en/guide/getting-started
    - theme: alt
      text: Open Playground
      link: /en/playground
    - theme: alt
      text: GitHub
      link: https://github.com/axetroy/Byteveil

features:
  - title: Bytecode virtualization
    details: Constrained function → scope analysis → IR → register bytecode, interpreted at runtime instead of identifier renaming.
    icon: ⚙️
    link: /en/guide/architecture
  - title: Self-contained output
    details: Output references a runtime entry only; virtualized logic and bytecode ship together in module or IIFE form.
    icon: 📦
    link: /en/guide/getting-started
  - title: Semantics first
    details: Syntax that cannot be proven safe is rejected or kept native; differential tests compare values, exceptions and side effects.
    icon: 🛡️
    link: /en/guide/supported-syntax
  - title: Reproducible obfuscation
    details: Seeded string masking, constant-pool shuffling, instruction fusion and optional compression; the same seed stays reproducible.
    icon: 🎲
    link: /en/guide/cli
  - title: Build integrations
    details: Vite / Rollup / Webpack plugins virtualize at build time and inject the runtime import.
    icon: 🔌
    link: /en/guide/plugin
  - title: Observable
    details: Disassembly, diagnostics and opcode usage reporting; development builds keep diagnostics, release builds trim them.
    icon: 🔍
    link: /en/guide/cli
---

## Code Comparison

Left: plain JS source. Right: Byteveil virtualized output—function body replaced with VM call, logic hidden in bytecode.

### Original Source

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

### VM Output

```js
var __byteveil = createRuntime("QlZC...", __bv_opts);
function checksum(input) {
  return __byteveil.call(0, [input], this);
}
```

## Compilation Pipeline

Source code is parsed, analyzed, converted to IR, serialized as bytecode, and embedded with a register-based VM runtime.

`Acorn Parse` ▶ `Scope / Binding Analysis` ▶ `Intermediate Representation` ▶ `Bytecode Serialization` ▶ `Register VM Runtime`

## Quick Start

```bash
# Install
pnpm add -D byteveil

# Build (CLI)
byteveil build src.js -o protected.js

# Programmatic API
import { obfuscate } from "byteveil";
const { code } = obfuscate(source, {
  format: "module",
  runtime: { mode: "import" },
  seed: 2026,
});
```

## Build Ecosystem

| Package              | Description                                                                  |
| -------------------- | ---------------------------------------------------------------------------- |
| **@byteveil/core**   | Compiler pipeline, VM runtime, public API. Core of all virtualization logic. |
| **byteveil (CLI)**   | CLI tool and public API re-export, provides the `byteveil build` command.    |
| **@byteveil/plugin** | Vite / Rollup / Webpack build plugins that virtualize at build time.         |
