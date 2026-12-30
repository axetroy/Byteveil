#!/usr/bin/env node
/**
 * 刷新真实 npm 包回归测试的包快照。
 *
 * 通过 npm registry 搜索接口抓取多个常用关键词的社区包，按月下载量排序、
 * 去重并过滤 `@types/*` 纯类型包，写入 `packages.json`。测试运行器默认使用
 * 快照中的固定名称与版本，保证同一份测试结果可复现。
 *
 * 用法：
 *   node tests/npm-packages/refresh-list.mjs
 *   node tests/npm-packages/refresh-list.mjs --count 1400
 */

/* global fetch, AbortSignal */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT_FILE = join(import.meta.dirname, "packages.json");
const QUERIES = [
  "javascript",
  "js",
  "node",
  "react",
  "typescript",
  "utils",
  "cli",
  "browser",
  "web",
  "esm",
];

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const count = Math.max(1, Number(option("count", "1800")) || 1800);

async function fetchSearch(query) {
  const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=250&from=0`;
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`npm search ${query} failed: HTTP ${response.status}`);
  }
  const body = await response.json();
  return Array.isArray(body.objects) ? body.objects : [];
}

const candidates = new Map();
for (const query of QUERIES) {
  const objects = await fetchSearch(query);
  for (const object of objects) {
    const pkg = object?.package;
    const name = pkg?.name;
    const version = pkg?.version;
    if (typeof name !== "string" || typeof version !== "string") continue;
    if (name.startsWith("@types/")) continue;
    if (candidates.has(name)) continue;
    const downloads = Number(object?.downloads?.monthly) || 0;
    candidates.set(name, { name, version, downloads });
  }
  console.log(`已收集 ${candidates.size} 个候选包（${query}）`);
}

const packages = [...candidates.values()]
  .sort((a, b) => b.downloads - a.downloads || a.name.localeCompare(b.name))
  .slice(0, count)
  .map(({ name, version }) => ({ name, version }));

writeFileSync(
  OUT_FILE,
  `${JSON.stringify(
    {
      description:
        "npm registry 搜索快照：按关键词月下载量排序的社区包，供真实场景回归测试使用",
      generatedAt: new Date().toISOString(),
      packages,
    },
    null,
    2,
  )}\n`,
);

console.log(`已写入 ${packages.length} 个包到 ${OUT_FILE}`);
