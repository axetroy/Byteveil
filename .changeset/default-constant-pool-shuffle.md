---
"byteveil": minor
"@byteveil/core": minor
"@byteveil/plugin": minor
---

常量池扰动默认开启

- `obfuscation.constantPoolShuffle` 默认值由 `false` 改为 `true`，常量池默认按 `seed` 打乱；显式传 `false` 可关闭。
- CLI 新增 `--no-constant-pool-shuffle`，用于关闭常量池扰动。
- 显式传入 `seed: 0` 时按 0 执行，不再套用混淆默认种子。
