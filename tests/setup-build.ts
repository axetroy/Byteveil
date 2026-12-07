import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

/**
 * 集成测试使用构建后的包入口（运行时 / loader），干净工作区里先构建一次。
 */
export default function setup(): void {
  // Windows 不能直接 execFileSync("pnpm.cmd")，交给 cmd.exe 解析；
  // npm_execpath 可能是 pnpm.exe，不能再交给 node 执行。
  if (process.platform === "win32") {
    execFileSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/s", "/c", "pnpm -r build"],
      {
        cwd: root,
        stdio: "inherit",
      },
    );
    return;
  }

  execFileSync("pnpm", ["-r", "build"], {
    cwd: root,
    stdio: "inherit",
  });
}
