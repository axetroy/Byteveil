---
"@byteveil/core": patch
"byteveil": patch
---

perf(core): hoist frame.strict into a local in the program-plan cell runner

Avoids repeated property reads on the frame in the MINI_OP_STORE and
MINI_OP_INC hot paths of the program-plan cell-env runner. Semantics
unchanged; Test262 and differential tests pass without regression.
