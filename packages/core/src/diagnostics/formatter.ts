import type { Diagnostic, DiagnosticSeverity } from "./diagnostic.js";

const SEVERITY_LABEL: Record<DiagnosticSeverity, string> = {
  info: "info",
  warning: "warn",
  error: "error",
};

export interface FormatOptions {
  /** Optional source, used to render a caret pointing at the range. */
  source?: string;
}

/** Render diagnostics as human-readable, compiler-style lines. */
export function formatDiagnostics(
  diagnostics: readonly Diagnostic[],
  options: FormatOptions = {},
): string {
  if (diagnostics.length === 0) return "";

  const lines: string[] = [];
  for (const diagnostic of diagnostics) {
    const location =
      diagnostic.start !== undefined
        ? ` [${diagnostic.start}${diagnostic.end !== undefined ? `-${diagnostic.end}` : ""}]`
        : "";
    lines.push(
      `${SEVERITY_LABEL[diagnostic.severity]}[${diagnostic.code}]${location}: ${diagnostic.message}`,
    );

    if (options.source && diagnostic.start !== undefined) {
      const caret = renderCaret(options.source, diagnostic);
      if (caret) lines.push(caret);
    }
  }

  return lines.join("\n");
}

function renderCaret(source: string, diagnostic: Diagnostic): string | null {
  const start = diagnostic.start;
  if (start === undefined) return null;

  const end = diagnostic.end ?? start + 1;
  const before = source.slice(0, start);
  const lineIndex = before.split("\n").length - 1;
  const lineStart = before.lastIndexOf("\n") + 1;
  const column = start - lineStart;
  const lineText = source.slice(lineStart).split("\n")[0] ?? "";
  const width = Math.max(1, end - start);

  return `${lineIndex + 1}: ${lineText}\n${" ".repeat(column)}${"^".repeat(width)}`;
}
