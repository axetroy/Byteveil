/**
 * worker：处理分到的文件切片，逐条回传结果（同进程执行）。
 * harness 预编译与 realm 隔离逻辑都在 runner.mjs 内，worker 只负责串行消费切片。
 */
import { parentPort, workerData } from "node:worker_threads";

import { runFile } from "./runner.mjs";

const { root, options, files } = workerData;

let done = 0;
for (const file of files) {
  parentPort.postMessage({ progress: file });
  try {
    parentPort.postMessage(await runFile(file, root, options));
  } catch (err) {
    parentPort.postMessage({
      file,
      status: "error",
      error: String((err && err.stack) || err),
    });
  }
  // 周期性 GC，释放 vm context，避免长跑 OOM。
  if (++done % 50 === 0) globalThis.gc?.();
}
parentPort.postMessage({ done: true });