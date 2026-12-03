/**
 * worker：动态工作窃取执行单元（同进程线程）。
 *
 * 不再预分静态切片，改为「主线程派发 chunk → 本单元消费 → 回传结果 → 请求下一块」，
 * 由主线程统一预取读盘与调度（见 runner.mjs 的 runPool）。harness 预编译与 realm
 * 隔离逻辑都在 runner.mjs 内，worker 只负责串行消费分到的 chunk。
 *
 * 协议：
 *   主 -> 子：{ type: "run", root, options, chunk: [{ file, raw }] } | { type: "shutdown" }
 *   子 -> 主：{ type: "progress", file } | { type: "result", result } | { type: "chunk-done" }
 */
import { parentPort } from "node:worker_threads";

import { runFile } from "./runner.mjs";

let done = 0;
let busy = false;

parentPort.on("message", (msg) => {
  if (!msg) return;
  if (msg.type === "shutdown") {
    parentPort.close();
    return;
  }
  if (msg.type !== "run" || busy) return;
  busy = true;
  const { root, options, chunk } = msg;
  void (async () => {
    for (const item of chunk) {
      const file = item.file;
      // raw 为 undefined 表示主线程预取失败，交由 runFile 自行读取以保持错误一致。
      const raw = item.raw;
      parentPort.postMessage({ type: "progress", file });
      try {
        const result = await runFile(file, root, { ...options, raw });
        parentPort.postMessage({ type: "result", result });
      } catch (err) {
        parentPort.postMessage({
          type: "result",
          result: { file, status: "error", error: String((err && err.stack) || err) },
        });
      }
      // 周期性 GC，释放 vm context，避免长跑 OOM。
      if (++done % 50 === 0) globalThis.gc?.();
    }
    busy = false;
    parentPort.postMessage({ type: "chunk-done" });
  })();
});