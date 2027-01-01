/**
 * Byteveil 差分模糊测试运行器。
 *
 * 用法：
 *   node tests/fuzz/runner.mjs [--seed <n>] [--iterations <n>] [--no-shrink]
 *                              [--repro-dir <dir>] [--keep-going]
 *
 * 前置：`pnpm run build`（读取 packages/core/dist）。
 * 失败时输出 seed / 用例序号 / 源码 / 双端结果，并写入复现 JSON；
 * `--seed` 固定后生成序列完全确定，按提示传回 `caseSeed` 即可单例复现。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compileProgram,
  outcomesEqual,
  runNative,
  runVM,
} from "./evaluate.mjs";
import { generateCase } from "./generator.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 单条用例 VM 执行超时（毫秒），防止死循环拖死整个 fuzz 进程。 */
const VM_TIMEOUT_MS = 5000;

/** 单条用例 VM 指令步数预算，防止同步死循环卡死事件循环（超时定时器无法抢占）。 */
const VM_MAX_STEPS = 1_000_000;

/** 带超时的 Promise 执行，超时后抛出 TimeoutError。 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`VM execution timeout after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  return fallback;
}

const hasFlag = (name) => process.argv.includes(`--${name}`);

const iterations = Math.max(1, Number(option("iterations", "200")) || 200);
const seed = Number(option("seed", String(Date.now() % 0x100000000))) >>> 0;
const shrink = !hasFlag("no-shrink");
const keepGoing = hasFlag("keep-going");
const reproDir = option("repro-dir", join(repo, "tests", ".tmp"));

/** 主线用例 seed：迭代 0 等于传入 seed，便于直接复跑单用例。 */
function caseSeedAt(baseSeed, index) {
  return (baseSeed + Math.imul(index, 0x9e3779b1)) >>> 0;
}

/**
 * 运行一个用例的全部输入组合，返回首个不一致的详情；全部一致返回 null。
 * `compiled` 可复用（收缩候选每次都需要重新编译，不能复用）。
 */
async function checkCase(source, inputsSets, compiled) {
  let module;
  try {
    module = compiled ?? compileProgram(source);
  } catch (error) {
    return {
      kind: "compile",
      message: error instanceof Error ? error.message : String(error),
      inputIndex: 0,
      source,
      inputsSets,
    };
  }
  for (let inputIndex = 0; inputIndex < inputsSets.length; inputIndex++) {
    const inputs = inputsSets[inputIndex];
    const nativeOutcome = await runNative(source, inputs);
    let vmOutcome;
    try {
      vmOutcome = await withTimeout(
        runVM(module, inputs, { maxSteps: VM_MAX_STEPS }),
        VM_TIMEOUT_MS,
      );
    } catch (error) {
      return {
        kind: "timeout",
        message: error instanceof Error ? error.message : String(error),
        inputIndex,
        source,
        inputsSets,
        inputs,
        native: nativeOutcome,
      };
    }
    if (!outcomesEqual(nativeOutcome, vmOutcome)) {
      return {
        kind: "mismatch",
        inputIndex,
        source,
        inputsSets,
        inputs,
        native: nativeOutcome,
        vm: vmOutcome,
      };
    }
  }
  return null;
}

/**
 * 行级 delta debugging 收缩：只接受「仍是有效差分失败」的更短候选。
 * 多行块需要整段删除才能保持语法合法，故按连续行分块尝试；有次数上限。
 */
async function shrinkFailure(failure, maxTests = 120) {
  const usable =
    failure.kind === "mismatch" && failure.inputsSets && failure.source;
  if (!usable) return null;
  const lines = failure.source.split("\n");
  if (lines.length <= 2) return null;
  let tests = 0;
  let granularity = 2;
  let changed = false;

  const isInteresting = async (candidateLines) => {
    const source = candidateLines.join("\n");
    // 只接受仍为差分失败（返回/异常/副作用任一维度不一致）的候选。
    const result = await checkCase(source, failure.inputsSets);
    return result?.kind === "mismatch";
  };

  while (tests < maxTests && lines.length > 2) {
    const chunk = Math.max(1, Math.ceil((lines.length - 2) / granularity));
    let reduced = false;
    for (
      let start = 1;
      start < lines.length - 1 && tests < maxTests;
      start += chunk
    ) {
      const end = Math.min(start + chunk, lines.length - 1);
      const candidate = [...lines.slice(0, start), ...lines.slice(end)];
      tests++;
      if (await isInteresting(candidate)) {
        lines.splice(start, end - start);
        reduced = true;
        changed = true;
        granularity = Math.max(2, granularity - 1);
        break;
      }
    }
    if (!reduced) {
      if (granularity >= lines.length - 1) break;
      granularity = Math.min(lines.length - 1, granularity * 2);
    }
  }
  return changed ? lines.join("\n") : null;
}

let passed = 0;
let failures = 0;
const startedAt = Date.now();

for (let index = 0; index < iterations; index++) {
  const caseSeed = caseSeedAt(seed, index);
  let testCase;
  try {
    testCase = generateCase(caseSeed);
  } catch (error) {
    console.error(
      `[fuzz] 生成器异常 seed=${caseSeed} iteration=${index}: ${error?.stack ?? error}`,
    );
    failures++;
    if (!keepGoing) break;
    continue;
  }

  const failure = await checkCase(testCase.source, testCase.inputsSets);
  if (!failure) {
    passed++;
    if (index > 0 && index % 100 === 0) {
      console.log(`[fuzz] 进度 ${index}/${iterations}，seed=${seed}`);
    }
    continue;
  }

  failures++;
  const label = `seed=${seed} iteration=${index} caseSeed=${caseSeed} kind=${testCase.kind}`;
  console.error(`\n[fuzz] 发现不一致：${label}`);
  console.error(
    `[fuzz] 复现单例：node tests/fuzz/runner.mjs --seed ${caseSeed} --iterations 1`,
  );
  console.error("--- source ---");
  console.error(testCase.source);
  if (failure.kind === "compile") {
    console.error("--- compile error ---");
    console.error(failure.message);
  } else if (failure.kind === "timeout") {
    console.error("--- vm timeout ---");
    console.error(failure.message);
    console.error(
      `--- input #${failure.inputIndex}: ${JSON.stringify(failure.inputs)} ---`,
    );
  } else {
    console.error(
      `--- input #${failure.inputIndex}: ${JSON.stringify(failure.inputs)} ---`,
    );
    console.error("native:", JSON.stringify(failure.native));
    console.error("vm    :", JSON.stringify(failure.vm));
  }

  let shrunk = null;
  if (shrink && failure.kind === "mismatch") {
    shrunk = await shrinkFailure(failure);
    if (shrunk) {
      console.error("--- shrunk ---");
      console.error(shrunk);
    }
  }

  mkdirSync(reproDir, { recursive: true });
  const reproPath = join(reproDir, `fuzz-repro-${caseSeed}.json`);
  writeFileSync(
    reproPath,
    JSON.stringify(
      {
        seed,
        iteration: index,
        caseSeed,
        kind: testCase.kind,
        source: testCase.source,
        shrunkSource: shrunk,
        inputsSets: testCase.inputsSets,
        failure,
      },
      null,
      2,
    ),
  );
  console.error(`[fuzz] 复现文件：${reproPath}`);

  if (!keepGoing) break;
}

// 不给可能存在的悬空 Promise / 定时器拖住进程。
console.log(
  `[fuzz] 完成 seed=${seed} iterations=${iterations} passed=${passed} failed=${failures} elapsed=${((Date.now() - startedAt) / 1000).toFixed(2)}s`,
);
process.exit(failures > 0 ? 1 : 0);
