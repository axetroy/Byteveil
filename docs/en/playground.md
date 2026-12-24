# Playground

The playground below runs `byteveil` locally in your browser: edit JavaScript, generate virtualized output and execute it to inspect `console` output. No code is uploaded.

<ClientOnly>
  <Playground />
</ClientOnly>

## Notes

- **Input**: functions annotated with `// @virtualize` are virtualized. Edit the code and run again.
- **Seed**: controls constant-pool string masking and shuffling; the same seed produces the same output.
- **Function name**: when empty, `@virtualize` directives select targets; when set, only the named function is virtualized.
- **Virtualize entire module**: ignores function-name and directive selection, keeps `import` / `export`, and compiles the rest of the module body into the VM as one function; source type and output format are fixed to `module`.
- **Source type / output format**: `module` / `script` selects the parse mode; `iife` output runs in an isolated function while `module` output runs as a Blob module, so code with `import` / `export` still executes (bare module imports remain subject to browser resolution).
- **Fallback**: with “Keep native” enabled, candidates that cannot compile keep their original implementation instead of failing.
- **Compression / constant-pool shuffle**: control bytecode container compression and constant-pool layout, making output size and reproducibility observable.
- **Inline runtime**: when enabled, the runtime source is bundled and prepended to the output, making the product self-contained so it can be copied to any JavaScript runtime and run without installing `byteveil`.
- **Size comparison**: the output panel shows the UTF-8 byte size before and after compilation, plus the change relative to the source; the comparison uses the source from the latest compilation.

## Output Panel Sub-tabs

The output area provides the following sub-tabs for deeper inspection of virtualized products:

- **Virtualized output**: the final JS source, ready to copy for production use.
- **IR (intermediate representation)**: disassembled IR text from the compiler, for instruction-level logic inspection.
- **Call stack**: VM call stack frames recorded at runtime, showing function names, arguments, return values, and nesting levels. Useful for debugging recursion and closures.
- **Native vs VM**: runs the original source and virtualized product in parallel, comparing console output side by side to verify semantic equivalence.
- **Bytecode**: hex dump of the serialized bytecode alongside a register module dump, for inspecting container contents and function code.
- **Size breakdown**: splits the product into "bytecode", "inline runtime" and "wrapper & source", measured in UTF-8 bytes. The runtime row is the segment actually embedded in the product (absent when not inlined), and its size comes from build-time statistics (raw / gzip); folding only affects the display, not the numbers.

::: warning Demo environment
The playground uses the full runtime; compression and constant-pool shuffling are optional. For real projects, build through the CLI or API and choose runtime import, inline or a custom runtime module for your deployment.
:::

## Run locally

```bash
pnpm install
pnpm run docs:dev
```

Open the address printed by the dev server. The site follows your browser language and lets you switch between Chinese / English and light / dark themes from the navigation bar.
