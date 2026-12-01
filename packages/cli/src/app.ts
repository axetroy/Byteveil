import { readFile } from "node:fs/promises";

import { Command } from "commander";

import {
  ByteveilError,
  findVirtualizationCandidates,
  formatDiagnostics,
  version,
  type CandidateReport,
} from "@byteveil/core";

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
    .command("inspect")
    .argument("<file>", "JavaScript file to analyse")
    .description(
      "Placeholder for bytecode disassembly (available after the bytecode pipeline lands in M1+).",
    )
    .action(async (file: string) => {
      const source = await readFile(file, "utf8");
      const report = findVirtualizationCandidates(source);
      process.stderr.write(
        "byteveil inspect: bytecode disassembly is not implemented yet. Showing function candidates instead.\n",
      );
      printReport(report, file, false);
    });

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
