# @byteveil/core

Core compiler pipeline for [Byteveil](https://github.com/axetroy/Byteveil):
parser adapter, analysis, IR, bytecode and VM runtime.

> The parser → scope → IR → bytecode → VM pipeline, source patching and runtime
> generation are implemented. See the
> [support matrix](../../docs/guide/supported-syntax.md) for current syntax
> coverage.

```ts
import { findVirtualizationCandidates } from "@byteveil/core";

const report = findVirtualizationCandidates(sourceCode, {
  sourceType: "module",
});
```

See the [root README](../../README.md) and [DESIGN.md](../../DESIGN.md).
