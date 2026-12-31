import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ADAPTIVE_SUBPROCESS_PROTOCOL,
  BENCH_PROTOCOL_VERSION,
  LEGACY_FIXED_PROTOCOL,
  LEGACY_PROTOCOL_BOUNDARY,
  UNVERSIONED_PROTOCOL,
} from "../scripts/bench-protocol.mjs";
import {
  backfillProtocols,
  markIsolatedSpikes,
} from "../scripts/bench-history.mjs";

/** 构造一条历史记录，默认场景 slowdown 恒为 50x。 */
function entry(commit, vmMs, extra = {}) {
  return {
    commit,
    date: "2026-12-27T00:00:00.000Z",
    message: "bench",
    protocol: BENCH_PROTOCOL_VERSION,
    results: {
      "array-sum": { vmMs, nativeMs: vmMs / 50, slowdown: 50, bytes: 249 },
      ...extra,
    },
  };
}

describe("bench-history 口径回填", () => {
  it("按已知边界区分固定迭代与自适应子进程口径", () => {
    const history = [
      { commit: "a", results: {} },
      { commit: LEGACY_PROTOCOL_BOUNDARY, results: {} },
      { commit: "b", results: {} },
      { commit: "c", protocol: "custom-v9", results: {} },
    ];
    backfillProtocols(history);
    expect(history.map((e) => e.protocol)).toEqual([
      LEGACY_FIXED_PROTOCOL,
      LEGACY_FIXED_PROTOCOL,
      ADAPTIVE_SUBPROCESS_PROTOCOL,
      "custom-v9",
    ]);
  });

  it("找不到边界时统一标为未标注口径", () => {
    const history = [{ commit: "x", results: {} }];
    backfillProtocols(history);
    expect(history[0].protocol).toBe(UNVERSIONED_PROTOCOL);
  });
});

describe("bench-history 结果持久化", () => {
  it("保存采样和环境，并拒绝覆盖损坏的历史文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "byteveil-bench-history-"));
    const historyPath = join(dir, "benchmarks", "history.json");
    const baselinePath = join(dir, "baseline.json");
    const script = fileURLToPath(
      new URL("../scripts/bench-history.mjs", import.meta.url),
    );
    try {
      mkdirSync(join(dir, "benchmarks"));
      writeFileSync(
        baselinePath,
        JSON.stringify({
          protocol: BENCH_PROTOCOL_VERSION,
          environment: { node: "v26" },
          results: [
            {
              name: "sum",
              vmMs: 2,
              nativeMs: 1,
              slowdown: 2,
              outputBytes: 100,
              nativeIters: 5000,
              nativeSamples: [1, 1.1, 1.2],
              vmIters: 1200,
              vmSamples: [2, 2.1, 2.2],
              vmMad: 0.1,
            },
          ],
        }),
      );
      const options = {
        cwd: dir,
        env: { ...process.env, BENCH_RESULT_PATH: baselinePath },
        stdio: "pipe",
      };
      execFileSync(process.execPath, [script], options);
      const history = JSON.parse(readFileSync(historyPath, "utf8"));
      expect(history[0].environment).toEqual({ node: "v26" });
      expect(history[0].results.sum).toMatchObject({
        nativeSamples: [1, 1.1, 1.2],
        vmSamples: [2, 2.1, 2.2],
        vmIters: 1200,
      });

      writeFileSync(historyPath, "{invalid");
      expect(() => execFileSync(process.execPath, [script], options)).toThrow();
      expect(readFileSync(historyPath, "utf8")).toBe("{invalid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bench-history 孤立尖峰判定", () => {
  it("标记单点异常并保留原始数值", () => {
    const history = [
      entry("a", 24),
      entry("b", 23),
      entry("c", 32),
      entry("d", 345, {
        "array-sum": { vmMs: 345, nativeMs: 0.304, slowdown: 1136, bytes: 257 },
      }),
      entry("e", 9),
      entry("f", 12),
      entry("g", 10),
    ];
    markIsolatedSpikes(history);
    expect(history[3].results["array-sum"]).toMatchObject({
      vmMs: 345,
      slowdown: 1136,
      outlier: true,
    });
    expect(history[3].outlierCount).toBe(1);
    for (const idx of [0, 1, 2, 4, 5, 6]) {
      expect(history[idx].results["array-sum"].outlier).toBeUndefined();
      expect(history[idx].outlierCount).toBe(0);
    }
  });

  it("不把 runner 整体变慢（native 同步上升）误判为异常", () => {
    const history = [
      entry("a", 24),
      entry("b", 23),
      entry("c", 24),
      entry("d", 34, {
        "array-sum": { vmMs: 34, nativeMs: 0.55, slowdown: 62, bytes: 249 },
      }),
      entry("e", 12),
      entry("f", 12),
    ];
    markIsolatedSpikes(history);
    expect(history[3].results["array-sum"].outlier).toBeUndefined();
  });

  it("不掩盖持续性的真实回退", () => {
    const history = [
      entry("a", 24),
      entry("b", 23),
      entry("c", 24),
      entry("d", 75, {
        "array-sum": { vmMs: 75, nativeMs: 0.3, slowdown: 250, bytes: 249 },
      }),
      entry("e", 78, {
        "array-sum": { vmMs: 78, nativeMs: 0.3, slowdown: 260, bytes: 249 },
      }),
      entry("f", 80, {
        "array-sum": { vmMs: 80, nativeMs: 0.3, slowdown: 267, bytes: 249 },
      }),
    ];
    markIsolatedSpikes(history);
    expect(history[3].results["array-sum"].outlier).toBeUndefined();
  });

  it("不使用其他口径判定孤立尖峰", () => {
    const history = [
      entry("a", 24, {}),
      entry("b", 23, {}),
      entry("c", 32, {}),
      entry("d", 345, {
        "array-sum": { vmMs: 345, nativeMs: 0.304, slowdown: 1136, bytes: 257 },
      }),
      entry("e", 9),
      entry("f", 12),
      entry("g", 10),
    ];
    history[3].protocol = "new-protocol";
    markIsolatedSpikes(history);
    expect(history[3].results["array-sum"].outlier).toBeUndefined();
  });

  it("端点缺少邻域时不做判定且 outlierCount 为 0", () => {
    const history = [
      entry("a", 345, {
        "array-sum": { vmMs: 345, nativeMs: 0.304, slowdown: 1136, bytes: 257 },
      }),
      entry("b", 24),
      entry("c", 22),
    ];
    markIsolatedSpikes(history);
    expect(history[0].outlierCount).toBe(0);
    expect(history[0].results["array-sum"].outlier).toBeUndefined();
  });

  it("口径切换带来的正常数值阶跃不被误判为异常", () => {
    const history = [
      entry("a", 32),
      entry("b", 30),
      entry("c", 31),
      entry("d", 24, {
        "array-sum": { vmMs: 24, nativeMs: 0.48, slowdown: 50, bytes: 249 },
      }),
      entry("e", 22),
      entry("f", 21),
    ];
    history[3].protocol = "new-protocol";
    markIsolatedSpikes(history);
    expect(history[3].results["array-sum"].outlier).toBeUndefined();
  });

  it("重新运行时清除过时的异常标记", () => {
    const history = [
      entry("a", 24),
      entry("b", 345, {
        "array-sum": { vmMs: 345, nativeMs: 0.304, slowdown: 1136, bytes: 257 },
      }),
      entry("c", 22),
    ];
    markIsolatedSpikes(history);
    expect(history[1].results["array-sum"].outlier).toBe(true);
    // 中间点变成普通值后，上一次的标记必须被清除。
    history[1].results["array-sum"] = {
      vmMs: 24,
      nativeMs: 0.48,
      slowdown: 50,
      bytes: 249,
    };
    markIsolatedSpikes(history);
    expect(history[1].results["array-sum"].outlier).toBeUndefined();
    expect(history[1].outlierCount).toBe(0);
  });
});
