---
"@byteveil/core": patch
"byteveil": patch
---

perf(core): deepen single-call-site recursion inlining

Raises the chain-inlining limit for linear (single call site) recursion
from 4 to 6 levels, exposing more constant-branch folding and loop fusion
opportunities in recursive functions. Branching recursion limits are
unchanged. Semantics unchanged.
