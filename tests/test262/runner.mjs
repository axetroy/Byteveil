/**
 * Test262 差分运行器（复用官方 Test262 检出或本仓库 fixtures）。
 *
 * 用法：
 *   node tests/test262/runner.mjs --root /path/to/test262 [--filter test/language/]
 *   node tests/test262/runner.mjs            # 运行本仓库 fixtures/es5
 *
 * 对每个用例：原生执行 + 虚拟化（fallback: native）执行，比较是否都通过。
 * 会读取 Test262 的 frontmatter 与 harness（assert.js），并跳过 module/async 用例。
 * 依赖已构建的 packages/core/dist（先 `pnpm run build`）。
 */

import { readFile, readdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { obfuscate } from "../../packages/core/dist/index.js";

/** 解析 Test262 frontmatter（--- ... --- 之间的简单 YAML）。 */
function parseFrontmatter(source) {
  if (!source.startsWith("---")) return { flags: [], features: [] };
  const end = source.indexOf("\n---", 3);
  if (end < 0) return { flags: [], features: [] };
  const yaml = source.slice(3, end);
  const body = source.slice(end + 4);
  const list = (key) => {
    const m = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(yaml);
    if (!m) return [];
    return m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  };
  return { flags: list("flags"), features: list("features"), body };
}

async function loadHarness(root) {
  const parts = [];
  for (const name of ["assert.js", "done.js"]) {
    try {
      parts.push(await readFile(join(root, "harness", name), "utf8"));
    } catch {
      // 无 harness（如本仓库 fixtures）
    }
  }
  return parts.join("\n");
}

function runNode(file) {
  try {
    execFileSync(process.execPath, [file], { encoding: "utf8" });
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message) };
  }
}

export async function runFile(file, root) {
  const raw = await readFile(file, "utf8");
  const { flags, body } = parseFrontmatter(raw);
  const harness = root ? await loadHarness(root) : "";

  // 跳过 module / async 用例（需要 ESM/异步 harness，暂不支持）。
  if (flags.includes("module") || flags.includes("async")) {
    return { file, status: "skip", reason: flags.join(",") };
  }

  const prefix = (flags.includes("strict") ? '"use strict";\n' : "") + harness;
  const source = prefix + body;

  const dir = await mkdtemp(join(tmpdir(), "bv262-"));
  try {
    const nativeFile = join(dir, "native.js");
    await writeFile(nativeFile, source);
    const native = runNode(nativeFile);

    let vm = { ok: true, error: "" };
    try {
      const { code } = obfuscate(source, {
        fallback: "native",
        format: "iife",
      });
      const vmFile = join(dir, "vm.js");
      await writeFile(vmFile, code);
      vm = runNode(vmFile);
    } catch (err) {
      vm = { ok: false, error: `compile: ${String(err.message || err)}` };
    }

    const status =
      native.ok && vm.ok
        ? "pass"
        : native.ok && !vm.ok
          ? "mismatch"
          : "native-fail";
    return { file, status, native, vm };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function collect(dir, filter) {
  const out = [];
  // 统一为 POSIX 分隔符，避免 Windows 路径导致 --filter 匹配失败。
  const needle = filter ? filter.split("\\").join("/") : undefined;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "harness" || entry.name === "support") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collect(full, filter)));
    else if (entry.name.endsWith(".js")) {
      if (!needle || full.split("\\").join("/").includes(needle)) out.push(full);
    }
  }
  return out;
}

export async function runDir(root, filter) {
  const files = await collect(root, filter);
  const results = [];
  for (const file of files) results.push(await runFile(file, root));
  return results;
}

function summarize(results) {
  const counts = {
    total: results.length,
    pass: 0,
    mismatch: 0,
    "native-fail": 0,
    skip: 0,
  };
  for (const r of results) counts[r.status]++;
  return counts;
}

const args = process.argv.slice(2);
const rootArg = args.indexOf("--root");
const filterArg = args.indexOf("--filter");
const root =
  rootArg >= 0
    ? args[rootArg + 1]
    : fileURLToPath(new URL("./fixtures/es5", import.meta.url));
const filter = filterArg >= 0 ? args[filterArg + 1] : undefined;

const results = await runDir(root, filter);
console.log(JSON.stringify(summarize(results), null, 2));
for (const r of results.filter(
  (x) => x.status === "mismatch" || x.status === "native-fail",
)) {
  console.log(`${r.status}: ${relative(root, r.file)}`);
  if (r.native && !r.native.ok)
    console.log(`  native: ${r.native.error.split("\n")[0]}`);
  if (r.vm && !r.vm.ok) console.log(`  vm: ${r.vm.error.split("\n")[0]}`);
}
process.exitCode = results.some((r) => r.status === "mismatch") ? 1 : 0;
