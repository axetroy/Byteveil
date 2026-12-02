/**
 * 按 ECMAScript 版本对 Test262 用例分组统计（不执行用例）。
 *
 * 版本由 frontmatter 的 features 标签推断；无 features 视为 ES5。
 * 输出 tests/test262/baseline/version-groups.json。
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = "test262/test";

/** feature → 首次出现的 ECMAScript 版本（近似，覆盖主要标签）。 */
const EDITION = {
  // ES2015
  "arrow-function": 2015, class: 2015, generators: 2015,
  "destructuring-binding": 2015, "default-parameters": 2015,
  "rest-parameters": 2015, template: 2015, let: 2015, const: 2015,
  Symbol: 2015, "Symbol.iterator": 2015, Proxy: 2015,
  "Reflect.construct": 2015, Map: 2015, Set: 2015, WeakMap: 2015,
  WeakSet: 2015, Promise: 2015, TypedArray: 2015, ArrayBuffer: 2015,
  DataView: 2015, Atomics: 2015, "for-of": 2015,
  "computed-property-names": 2015, "new.target": 2015, super: 2015,
  "Intl-enumeration": 2015,
  // ES2016
  exponentiation: 2016, "Array.prototype.includes": 2016,
  // ES2017
  "async-functions": 2017, "SharedArrayBuffer": 2017,
  "Object.values": 2017, "Object.entries": 2017,
  // ES2018
  "async-iteration": 2018, "object-spread": 2018, "object-rest": 2018,
  "regexp-named-groups": 2018, "regexp-lookbehind": 2018,
  "Promise.prototype.finally": 2018, "Symbol.asyncIterator": 2018,
  "regexp-unicode-property-escapes": 2018,
  // ES2019
  "Array.prototype.flat": 2019, "Array.prototype.flatMap": 2019,
  "Object.fromEntries": 2019, "String.prototype.trimStart": 2019,
  "String.prototype.trimEnd": 2019, "Symbol.prototype.description": 2019,
  "json-superset": 2019, "optional-catch-binding": 2019,
  // ES2020
  "optional-chaining": 2020, "coalesce-expression": 2020, BigInt: 2020,
  globalThis: 2020, "Promise.allSettled": 2020,
  "String.prototype.matchAll": 2020, "dynamic-import": 2020,
  "import.meta": 2020, "for-in-order": 2020,
  "export-star-as-namespace-from-module": 2020,
  "arbitrary-module-namespace-names": 2020,
  // ES2021
  "logical-assignment-operators": 2021,
  "String.prototype.replaceAll": 2021, "Promise.any": 2021,
  WeakRef: 2021, FinalizationRegistry: 2021, AggregateError: 2021,
  // ES2022
  "class-fields-public": 2022, "class-fields-private": 2022,
  "class-static-fields-public": 2022, "class-static-fields-private": 2022,
  "class-methods-private": 2022, "class-static-methods-private": 2022,
  "class-static-block": 2022, "regexp-match-indices": 2022,
  "error-cause": 2022, "Array.prototype.at": 2022, "Object.hasOwn": 2022,
  "top-level-await": 2022, "error-stack-accessor": 2022,
  // ES2023
  "change-array-by-copy": 2023, "array-find-from-last": 2023,
  hashbang: 2023, "Stable array sort": 2023, "stable-array-sort": 2023,
  // ES2024+
  "set-methods": 2024, "regexp-v-flag": 2024, "regexp-modifiers": 2024,
  Temporal: 2024, "arraybuffer-transfer": 2024,
  "uint8array-base64": 2024, "Float16Array": 2024,
  // ES2025+
  decorators: 2025, "explicit-resource-management": 2025,
  "iterator-helpers": 2025,
  "Array.fromAsync": 2025, "Promise.try": 2025, "promise-try": 2025,
  "RegExp.escape": 2025, "Math.sumPrecise": 2025,
  "json-parse-with-source": 2025, "import-attributes": 2025,
  "source-phase-imports": 2025, "import-defer": 2025,
};

function parseFrontmatter(source) {
  const start = source.indexOf("/*---");
  if (start < 0) return { flags: [], features: [] };
  const end = source.indexOf("---*/", start + 4);
  if (end < 0) return { flags: [], features: [] };
  const yaml = source.slice(start + 4, end);
  const list = (key) => {
    const m = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(yaml);
    if (!m) return [];
    return m[1].split(",").map((s) => s.trim()).filter(Boolean);
  };
  return { flags: list("flags"), features: list("features") };
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "harness" || e.name === "support") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const groups = {};
const unknown = new Set();

for (const file of files) {
  const { flags, features } = parseFrontmatter(readFileSync(file, "utf8"));
  let edition = 5;
  for (const f of features) {
    const e = EDITION[f];
    if (Number.isFinite(e)) edition = Math.max(edition, e);
    else {
      // 未映射的 feature 视为较新的提案。
      edition = Math.max(edition, 2025);
      unknown.add(f);
    }
  }
  const version = String(edition);
  groups[version] ??= { total: 0, module: 0, async: 0 };
  groups[version].total++;
  if (flags.includes("module")) groups[version].module++;
  if (flags.includes("async")) groups[version].async++;
}

const sorted = Object.fromEntries(
  Object.entries(groups).sort((a, b) => Number(a[0]) - Number(b[0])),
);
writeFileSync(
  "tests/test262/baseline/version-groups.json",
  JSON.stringify(sorted, null, 2) + "\n",
);
console.log("总文件:", files.length);
console.log(JSON.stringify(sorted, null, 2));
console.log("未映射 feature 数:", unknown.size);
console.log([...unknown].slice(0, 40).join(", "));
