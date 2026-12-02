/**
 * 克隆官方 Test262（浅克隆）到指定目录，供差分运行器使用。
 *
 *   node scripts/prepare-test262.mjs [dir]
 *
 * 默认目录 .test262（已在 .gitignore 中忽略）。
 */

import { execFileSync } from "node:child_process";

const dir = process.argv[2] || ".test262";
execFileSync(
  "git",
  ["clone", "--depth", "1", "https://github.com/tc39/test262.git", dir],
  { stdio: "inherit" },
);
console.log(`Test262 已克隆到 ${dir}`);
