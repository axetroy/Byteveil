/**
 * 进程池子进程入口：接收主进程派发的文件切片，串行执行后逐条回传结果。
 *
 * 与 worker 线程方案的区别：
 * 1. 独立堆：不受同进程多 worker 共享地址空间的 GC 压力，堆上限可按机器内存给足。
 * 2. 崩溃隔离：子进程 OOM/崩溃只影响自己，主进程换一个新进程续跑剩余文件。
 *
 * 协议（JSON 序列化）：
 *   主 -> 子：{ type: "run", root, options, files }
 *   子 -> 主：{ type: "progress", file } | { type: "result", result } | { type: "batch-done" }
 */
import { runFile } from "./runner.mjs";

let done = 0;

process.on("message", (msg) => {
  if (!msg || msg.type !== "run") return;
  const { root, options, files } = msg;
  void (async () => {
    for (const file of files) {
      process.send({ type: "progress", file });
      try {
        process.send({ type: "result", result: await runFile(file, root, options) });
      } catch (err) {
        process.send({
          type: "result",
          result: { file, status: "error", error: String((err && err.stack) || err) },
        });
      }
      // 周期性 GC，释放 vm context，避免长跑 OOM。
      if (++done % 50 === 0) globalThis.gc?.();
    }
    process.send({ type: "batch-done" });
  })();
});