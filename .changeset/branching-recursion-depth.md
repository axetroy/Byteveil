---
"@byteveil/core": patch
"byteveil": patch
---

perf(core): deepen branching recursion inlining

Raises the inlining site limit for branching (multi-call-site) recursion
from 3 to 6, guarded by MAX_TOTAL_BLOCKS to prevent code explosion.
Exposes more constant-branch folding in recursive functions like fib.
Semantics unchanged.
