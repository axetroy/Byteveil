# FAQ

This page collects common questions and troubleshooting tips for using Byteveil. For term definitions, see [Glossary](./glossary.md).

### Q: Can Byteveil prevent reverse engineering completely?

No. Byteveil raises the cost of static analysis, but determined attackers can still reverse logic through dynamic debugging. It's suitable for raising reverse engineering barriers, not for providing absolute secrecy.

### Q: Which code cannot be virtualized?

Code using `with`, `eval` / `new Function()`, top-level `await`, or referencing local bindings of an outer function, etc., may be rejected or fall back to native execution. See [Syntax Support](./supported-syntax.md) for details.

### Q: Is the runtime large?

The default runtime is a single complete entry (`byteveil/runtime`), with the core interpreter and all feature handlers; no trimmed entry is produced per output. To explore size reduction, use the `usedOpcodes` set returned by `obfuscate()` with `scripts/generate-runtime.mjs` to generate a trimmed prototype.

### Q: Is there a performance overhead?

Yes. Bytecode must be interpreted by the VM at runtime, which is typically several times slower than native JavaScript, depending on code complexity. We recommend virtualizing only core logic and keeping the rest native.

### Q: Can it run under a strict CSP?

Yes. The VM Runtime and virtualized output do not depend on `eval` / `new Function`, so they work under a strict CSP that disables `unsafe-eval`.

### Q: How is this different from JavaScript obfuscators (e.g. javascript-obfuscate)?

Standard obfuscators mainly do variable name mangling, string encryption, and control flow flattening—the code is still standard JavaScript executed directly by the engine. Byteveil compiles code into bytecode executed by a built-in VM, changing the code structure fundamentally, making static analysis much harder.

### Q: Can it work with Vite / Rollup / Webpack?

Yes. Byteveil provides build plugins (`@byteveil/plugin`) that virtualize selected functions at build time and inject the `byteveil/runtime` import. See [Build Plugins](./plugin.md).

### Q: Can I debug virtualized code?

Not directly—the product contains bytecode, not original source. We recommend keeping the unvirtualized source for local development debugging, and enabling virtualization only when building release artifacts.

### Q: Does it support TypeScript?

Byteveil processes JavaScript code after TypeScript compilation. With the CLI / API, compile TypeScript to JS first with tsc or your build tool, then virtualize the generated JS. With the build plugin, select `.ts` / `.tsx` files via `include` after the preceding transform; because transpilers usually strip comments, use the default `includeMode: "whole-file"` for these files. See [Build Plugins](./plugin.md#framework-variant-files-typescript-jsx-vue).

### Q: Will the output code be larger?

Yes. The product includes bytecode, runtime code, and source patches, so it's typically larger than the original source. You can enable bytecode compression (`compression`) to reduce size; constant pool shuffling is on by default and does not change size.

### Q: Does it work with source maps?

Not yet. The product's sourcemap is `null`; virtualization happens at build time in the transform/loader phase, so error stacks point to bytecode instructions rather than original source lines. Verify product behavior in a test environment before release.

---

## Related Links

- [Getting Started](./getting-started.md) - Quick start with Byteveil
- [Glossary](./glossary.md) - Term definitions
- [Syntax Support](./supported-syntax.md) - See which syntax can be virtualized
- [Architecture](./architecture.md) - Deep dive into compiler pipeline and runtime architecture
- [Command Line (CLI)](./cli.md) - CLI tool usage
- [Programmatic API](./api.md) - Use Byteveil via Node.js API
