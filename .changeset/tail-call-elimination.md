---
"@byteveil/core": patch
"byteveil": patch
---

feat(core): eliminate tail-recursive self-calls into loops

Tail-position self-calls (`return f(...)` where the call is the entire
return value) are now converted into a jump back to the function entry,
turning tail recursion into a loop and avoiding per-level frame creation.
Non-tail recursion is unaffected and keeps the existing guarded inlining
path. Semantics (argument evaluation order, TDZ/const checks, exception
timing) are preserved.
