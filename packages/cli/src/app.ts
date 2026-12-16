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
} from "@byteveil/core";

// 版本号以包自己的 package.json 为准：core 里的常量曾停在 0.1.0，与发布版本脱节。
const { version } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};

export interface ListOptions {
  sourceType: string;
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
    .argument("<file>", "JavaScript file to analyse")
    .option("--source-type <type>", "script or module", "module")
    .option("--quiet", "only print candidate names")
    .action(async (file: string, opts: ListOptions) => {
      const source = await readFile(file, "utf8");
      const report = findVirtualizationCandidates(source, {
        sourceType: opts.sourceType === "script" ? "script" : "module",
      });
      printReport(report, file, opts.quiet);
    });

  program
    .command("build")
    .argument("<file>", "JavaScript 源文件")
    .option("-o, --out <file>", "输出文件", "byteveil.js")
    .option(
      "--format <format>",
      "输出格式：module（默认，含运行时 import）或 iife",
      "module",
    )
    .option("--function <name>", "指定要虚拟化的函数名")
    .option("--module-body", "虚拟化整个模块体（保留 import/export）")
    .option("--seed <n>", "随机种子（相同种子产生可复现的物理 Opcode 映射）")
    .option(
      "--aggregate <mode>",
      "聚合粒度：module 让同文件多个目标共用一份运行时与字节码容器（减小体积），function 逐个独立（默认）",
      "function",
    )
    .option(
      "--host-bindings <mode>",
      "宿主绑定处理：bridge 生成 accessor 活桥接（默认），off 不桥接，error 检测到就中断",
      "bridge",
    )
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
          aggregate: string;
          hostBindings: string;
        },
      ) => {
        const source = await readFile(file, "utf8");
        const format = opts.format === "iife" ? "iife" : "module";
        const aggregate = opts.aggregate === "module" ? "module" : "function";
        const hostBindings =
          opts.hostBindings === "off" || opts.hostBindings === "error"
            ? opts.hostBindings
            : "bridge";
        const result = obfuscate(source, {
          format,
          functionName: opts.function,
          moduleBody: opts.moduleBody === true,
          seed: opts.seed !== undefined ? Number(opts.seed) : undefined,
          aggregate,
          hostBindings,
          // 运行时不再内嵌：module 产物自带 import，交给使用方打包器解析。
          runtime: { mode: format === "module" ? "import" : "none" },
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
    .option("--source-type <type>", "script or module", "module")
    .description("编译后打印字节码反汇编，用于检查编译器输出")
    .action(
      async (file: string, opts: { function?: string; sourceType: string }) => {
        const source = await readFile(file, "utf8");
        const { module } = compile(source, {
          sourceType: opts.sourceType === "script" ? "script" : "module",
          functionName: opts.function,
        });
        process.stdout.write(`${disassemble(module)}\n`);
      },
    );

  return program;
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
