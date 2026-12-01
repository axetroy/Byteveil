# @byteveil/core

Core compiler pipeline for [Byteveil](https://github.com/axetroy/Byteveil):
parser adapter, analysis, IR, bytecode and VM runtime.

> Milestone M0: parser adapter, directive parsing, function discovery and
> eligibility checks are available. The IR / bytecode / runtime pipeline arrives
> in later milestones.

```ts
import { findVirtualizationCandidates } from "@byteveil/core";

const report = findVirtualizationCandidates(sourceCode, {
  sourceType: "module",
});
```

See the [root README](../../README.md) and [DESIGN.md](../../DESIGN.md).
