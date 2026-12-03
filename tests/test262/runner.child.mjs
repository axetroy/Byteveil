/**
 * 进程池子进程入口：动态工作窃取执行单元（独立进程）。
 *
 * 与 worker 线程方案的区别：
 * 1. 独立堆：不受同进程多 worker 共享地址空间的 GC 压力，堆上限可按机器内存给足。
 * 2. 崩溃隔离：子进程 OOM/崩溃只影响自己，主进程换一个新进程续跑剩余文件。
 *
 * 不再预分静态切片，改为「主线程派发 chunk → 本进程消费 → 回传结果 → 请求下一块」，
 * 由主线程统一预取读盘与调度（见 runner.mjs 的 runPool）。
 *
 * 协议（JSON 序列化）：
 *   主 -> 子：{ type: "run", root, options, chunk: [{ file, raw }] } | { type: "shutdown" }
 *   子 -> 主：{ type: "progress", file } | { type: "result", result } | { type: "batch-done" }
 */
import { runFile } from "./runner.mjs";

let done = 0;
let busy = false;

process.on("message", (msg) => {
  if (!msg) return;
  if (msg.type === "shutdown") {
    process.disconnect();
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
      process.send({ type: "progress", file });
      try {
        process.send({ type: "result", result: await runFile(file, root, { ...options, raw }) });
      } catch (err) {
        process.send({
          type: "result",
          result: { file, status: "error", error: String((err && err.stack) || err) },
        });
      }
      // 周期性 GC，释放 vm context，避免长跑 OOM。
      if (++done % 50 === 0) globalThis.gc?.();
    }
    busy = false;
    process.send({ type: "batch-done" });
  })();
});