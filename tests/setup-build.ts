import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");

/** 测试依赖的构建产物；任何一个缺失都必须重新构建。 */
const BUILD_OUTPUTS = [
  "packages/core/dist/index.js",
  "packages/core/dist/advanced.js",
  "packages/core/dist/runtime-entry.js",
  "packages/cli/dist/index.js",
  "packages/plugin/dist/index.js",
  "docs/.vitepress/theme/components/runtime-inline.js",
  "docs/.vitepress/theme/components/runtime-inline.json",
];

/** 影响构建产物内容的输入：包源码、构建配置，以及内嵌运行时打包脚本。 */
const BUILD_INPUTS = [
  "tsconfig.json",
  "packages/core/package.json",
  "packages/core/tsconfig.json",
  "packages/core/tsconfig.build.json",
  "packages/core/src",
  "packages/cli/package.json",
  "packages/cli/tsconfig.json",
  "packages/cli/tsconfig.build.json",
  "packages/cli/src",
  "packages/plugin/package.json",
  "packages/plugin/tsconfig.json",
  "packages/plugin/tsconfig.build.json",
  "packages/plugin/src",
  "scripts/runtime-bundle.mjs",
  "scripts/bundle-runtime.mjs",
];

/** 增量跳过构建的指纹文件，放在已被忽略的 node_modules/.cache 下。 */
const STAMP_PATH = join(root, "node_modules/.cache/byteveil-test-build.json");

/** 收集文件清单；`existsSync` 后仍可能因竞态失败，统一按不存在处理。 */
function collectFiles(path: string, files: string[]): void {
  const fullPath = join(root, path);
  let stats;
  try {
    stats = statSync(fullPath);
  } catch {
    return;
  }
  if (stats.isFile()) {
    files.push(path);
    return;
  }
  if (!stats.isDirectory()) return;
  for (const entry of readdirSync(fullPath)) {
    collectFiles(join(path, entry), files);
  }
}

/** 输入内容指纹：文件路径 + 字节内容，避免 mtime 精度或 checkout 造成的误判。 */
function fingerprint(): string {
  const files: string[] = [];
  for (const input of BUILD_INPUTS) collectFiles(input, files);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readStamp(): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(STAMP_PATH, "utf8")) as {
      fingerprint?: unknown;
    };
    return typeof parsed.fingerprint === "string"
      ? parsed.fingerprint
      : undefined;
  } catch {
    return undefined;
  }
}

function run(command: string, args: string[]): void {
  execFileSync(command, args, { cwd: root, stdio: "inherit" });
}

/**
 * 集成测试使用构建后的包入口（运行时 / loader），干净工作区里先构建一次。
 *
 * 重复运行 `pnpm test` 且源码未变时，构建（约 5 秒）与内嵌运行时打包是纯浪费，
 * 因此用输入文件指纹做缓存；源码 / 构建配置变化或产物缺失时照常全量重建。
 */
export default function setup(): void {
  const current = fingerprint();

  if (
    current === readStamp() &&
    BUILD_OUTPUTS.every((output) => existsSync(join(root, output)))
  ) {
    return;
  }

  // Windows 不能直接 execFileSync("pnpm.cmd")，交给 cmd.exe 解析；
  // npm_execpath 可能是 pnpm.exe，不能再交给 node 执行。
  if (process.platform === "win32") {
    run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "pnpm -r build"]);
  } else {
    run("pnpm", ["-r", "build"]);
  }

  // 内嵌运行时是 gitignore 的生成物，干净检出里不存在。多个测试文件都要读它
  // （bundle 边界校验、内联产物独立执行），且 vitest 默认并行跑文件——必须在
  // 全局 setup 里一次生成好，避免某个测试边生成边被另一个读到半截 / 旧内容。
  run(process.execPath, ["scripts/bundle-runtime.mjs"]);

  mkdirSync(dirname(STAMP_PATH), { recursive: true });
  writeFileSync(STAMP_PATH, JSON.stringify({ fingerprint: current }));
}
