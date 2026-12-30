import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

import { Command } from "commander";

import {
  ByteveilError,
  compile,
  disassemble,
  findVirtualizationCandidates,
  formatDiagnostics,
  obfuscate,
  type CandidateReport,
  type SourceType,
} from "@byteveil/core";

// 版本号以包自己的 package.json 为准：core 里的常量曾停在 0.1.0，与发布版本脱节。
const { version } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};

export interface ListOptions {
  quiet: boolean;
}

/** Build the `byteveil` command tree without executing it. */
export function createProgram(): Command {
  const program = new Command();

  program
    .name("byteveil")
    .description(
      "Byteveil — JavaScript Bytecode Virtualization & Obfuscation Engine",
    )
    .version(version, "-v, --version", "print the version and exit");

  program
    .command("list", { isDefault: true })
    .description("列出文件中的函数候选并检查是否可虚拟化")
    .argument("<file>", "JavaScript file to analyse")
    .option("--quiet", "only print candidate names")
    .action(async (file: string, opts: ListOptions) => {
      const source = await readFile(file, "utf8");
      const report = withSourceType(source, (sourceType) =>
        findVirtualizationCandidates(source, { sourceType }),
      );
      printReport(report, file, opts.quiet);
    });

  program
    .command("build")
    .argument("<file>", "JavaScript 源文件")
    .option("-o, --out <file>", "输出文件", "byteveil.js")
    .option(
      "--format <format>",
      "输出格式：module（默认，含运行时 import）、commonjs（require）或 iife",
      "module",
    )
    .option("--function <name>", "指定要虚拟化的函数名")
    .option("--module-body", "虚拟化整个模块体（保留 import/export）")
    .option("--seed <n>", "随机种子（相同种子产生可复现的物理 Opcode 映射）")
    .option("--no-constant-pool-shuffle", "关闭常量池扰动（默认开启）")
    .description("将受限函数编译为自包含的虚拟化 JS 文件")
    .action(
      async (
        file: string,
        opts: {
          out: string;
          format: string;
          function?: string;
          moduleBody?: boolean;
          seed?: string;
          constantPoolShuffle?: boolean;
        },
      ) => {
        const source = await readFile(file, "utf8");
        const format = parseFormat(opts.format);
        const seed = opts.seed !== undefined ? Number(opts.seed) : undefined;
        const shuffle = opts.constantPoolShuffle !== false;
        const result = obfuscate(source, {
          format,
          functionName: opts.function,
          moduleBody: opts.moduleBody === true,
          // 显式关闭扰动时固定 seed=0，避免触发混淆默认种子带来的链路副作用。
          seed: shuffle ? seed : (seed ?? 0),
          obfuscation: shuffle ? undefined : { constantPoolShuffle: false },
          // 多个目标默认共用一份运行时和字节码容器，避免逐个编译膨胀产物。
          aggregate: "module",
          // 宿主绑定固定使用活桥接，普通使用不需要了解或关闭它。
          hostBindings: "bridge",
          // 运行时不再内嵌：module / commonjs 产物自动写入 import 或 require。
          runtime: { mode: format === "iife" ? "none" : "import" },
        });
        if (format === "iife") {
          process.stderr.write(
            "警告：iife 产物未内嵌运行时，需在使用方全局提供 createRuntime。\n",
          );
        }
        for (const d of result.diagnostics) {
          if (d.severity === "warning") process.stderr.write(`${d.message}\n`);
        }
        await writeFile(opts.out, result.code);
        process.stdout.write(`已写入 ${opts.out}\n`);
      },
    );

  program
    .command("inspect")
    .argument("<file>", "JavaScript file to compile")
    .option("-f, --function <name>", "只反汇编指定名称的函数")
    .description("编译后打印字节码反汇编，用于检查编译器输出")
    .action(async (file: string, opts: { function?: string }) => {
      const source = await readFile(file, "utf8");
      const { module } = withSourceType(source, (sourceType) =>
        compile(source, { sourceType, functionName: opts.function }),
      );
      process.stdout.write(`${disassemble(module)}\n`);
    });

  return program;
}

/** 优先按 ES 模块解析，失败时兼容非严格脚本源码。 */
function withSourceType<T>(
  source: string,
  run: (sourceType: SourceType) => T,
): T {
  try {
    return run("module");
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    try {
      return run("script");
    } catch (scriptErr) {
      // 两种模式都解析失败时保留模块模式的报错，避免掩盖常见模块源码的错误。
      if (scriptErr instanceof SyntaxError) throw err;
      throw scriptErr;
    }
  }
}

function parseFormat(value: string): "module" | "commonjs" | "iife" {
  if (value === "module" || value === "commonjs" || value === "iife") {
    return value;
  }
  throw new Error(
    `未知的输出格式 "${value}"，可选值为 module、commonjs 或 iife`,
  );
}

function printReport(
  report: CandidateReport,
  file: string,
  quiet: boolean,
): void {
  const label = (value: string | null) => value ?? "<anonymous>";

  if (quiet) {
    for (const fn of report.functions) {
      process.stdout.write(`${label(fn.name)}\n`);
    }
  } else {
    process.stdout.write(`${file} (${report.sourceType})\n`);
    if (report.functions.length === 0) {
      process.stdout.write("  no functions found\n");
    }
    for (const fn of report.functions) {
      const directive = fn.directive ? `@${fn.directive}` : "-";
      const status = fn.eligible
        ? "eligible"
        : `rejected (${fn.reason ?? "unknown"})`;
      process.stdout.write(
        `  ${label(fn.name)} [${fn.start}-${fn.end}] params=${fn.paramCount} directive=${directive} -> ${status}\n`,
      );
    }
  }

  const formatted = formatDiagnostics(report.diagnostics);
  if (formatted) {
    process.stderr.write(`${formatted}\n`);
  }
}

/** Write a structured error to stderr. Does not set the exit code. */
export function reportError(err: unknown): void {
  if (err instanceof ByteveilError) {
    process.stderr.write(`error: ${err.message}\n`);
    const formatted = formatDiagnostics(err.diagnostics);
    if (formatted) process.stderr.write(`${formatted}\n`);
  } else if (err instanceof SyntaxError) {
    process.stderr.write(`error: failed to parse input: ${err.message}\n`);
  } else {
    process.stderr.write(`error: ${(err as Error).message}\n`);
  }
}
