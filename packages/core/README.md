# @byteveil/core

English | [简体中文](./README.zh.md)

The core compiler pipeline and public API of Byteveil: parser adapter → scope / binding / eligibility analysis → intermediate representation (IR) → bytecode → output, together with the execution bridge to the VM Runtime.

> The compiler and runtime are decoupled: the runtime only executes `Uint8Array` bytecode. It is neither embedded in nor involved in compilation; output references the runtime through `createRuntime`.

## Use Cases

- **Programmatic builds**: call `obfuscate()` in a Node script to compile a restricted JS function into a bytecode artifact.
- **Function discovery**: `findVirtualizationCandidates()` scans source code for functions that can be virtualized.
- **Eligibility analysis**: determine at compile time whether the target syntax is supported by the VM. Unsupported syntax is rejected or falls back to native code.
- **Bytecode artifacts**: emit self-contained `.js` files with a fixed or on-demand trimmed VM Runtime embedded.

## Installation

```bash
pnpm add -D @byteveil/core
# or
npm install -D @byteveil/core
```

## Basic Usage

```ts
import { obfuscate, findVirtualizationCandidates } from "@byteveil/core";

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

// 1. Find candidate functions that can be virtualized
const candidates = findVirtualizationCandidates(source, {
  sourceType: "module",
});
console.log(candidates.map((c) => c.name));

// 2. Compile to a bytecode artifact
const { code, diagnostics, runtimeFeatures } = obfuscate(source, {
  format: "module",
  emitRuntimeImport: true,
  fallback: "native",
  seed: 2026,
});

console.log(code); // complete, runnable source
console.log(diagnostics); // diagnostics list
console.log(runtimeFeatures); // optional runtime features required by the artifact
```

## Supported Syntax

See the [syntax support matrix](../../docs/guide/supported-syntax.md) for support by ECMAScript version.

## More

- [Root README](../../README.md): quick start and CLI usage
- [Architecture design](../../DESIGN.md): compiler pipeline, IR, and VM Runtime overview
