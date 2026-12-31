/**
 * Byteveil 基准结果比较工具。
 *
 * 比较两个基准结果 JSON 文件，输出每个场景的性能变化比例。
 * 用于 CI 中检测性能回退：将当前结果与提交基线对比。
 *
 * 运行：`node benchmarks/compare.mjs <old.json> <new.json>`
 * 退出码：0 无回退，1 检测到回退（任意场景变慢 >10%）。
 */

import { validateBaseline } from "./validation.mjs";

const oldPath = process.argv[2];
const newPath = process.argv[3];

if (!oldPath || !newPath) {
  console.error("用法：node benchmarks/compare.mjs <old.json> <new.json>");
  process.exit(1);
}

async function load(path) {
  const { readFile } = await import("node:fs/promises");
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const [oldData, newData] = await Promise.all([load(oldPath), load(newPath)]);
  if (!oldData.protocol || !Array.isArray(newData.results)) {
    throw new Error("基线缺少测量口径或场景");
  }
  validateBaseline(
    oldData,
    oldData.protocol,
    newData.results.map((r) => r.name),
  );
  validateBaseline(
    newData,
    oldData.protocol,
    oldData.results.map((r) => r.name),
  );

  const oldByName = new Map(oldData.results.map((r) => [r.name, r]));
  const newByName = new Map(newData.results.map((r) => [r.name, r]));

  console.log(
    `基准比较：${oldPath} (${oldData.generatedAt}) → ${newPath} (${newData.generatedAt})\n`,
  );
  console.log(
    `${"场景".padEnd(24)} ${"compile".padStart(12)} ${"vm".padStart(12)} ${"bytes".padStart(10)} 状态`,
  );
  console.log("-".repeat(66));

  let regressed = false;
  for (const [name, newR] of newByName) {
    const oldR = oldByName.get(name);
    if (!oldR) {
      console.log(`${name.padEnd(24)}  (新增场景)`);
      continue;
    }

    const compileRatio = newR.compileMs / oldR.compileMs;
    const vmRatio = newR.vmMs / oldR.vmMs;
    const bytesRatio = newR.outputBytes / oldR.outputBytes;

    // 仅对 VM 执行时间判定回退：compileMs 是微秒级测量，10% 波动属噪声；
    // bytes 变化需人工评估（可能是功能增加），不作自动门禁。
    const flag = vmRatio > 1.1 ? " [REGRESSION]" : "";
    if (flag) regressed = true;

    console.log(
      `${name.padEnd(24)} ` +
        `x${compileRatio.toFixed(2).padStart(10)} ` +
        `x${vmRatio.toFixed(2).padStart(10)} ` +
        `x${bytesRatio.toFixed(2).padStart(8)}${flag}`,
    );
  }

  // 检查缺失的场景
  for (const name of oldByName.keys()) {
    if (!newByName.has(name)) {
      console.log(`${name.padEnd(24)}  (场景已移除)`);
      regressed = true;
    }
  }

  console.log("");
  if (regressed) {
    console.error("检测到性能回退。");
    process.exit(1);
  } else {
    console.log("所有场景性能正常，无回退。");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
