export type DiagnosticSeverity = "info" | "warning" | "error";

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly start?: number;
  readonly end?: number;
}

export function info(
  code: string,
  message: string,
  range?: { start: number; end: number },
): Diagnostic {
  return { severity: "info", code, message, ...range };
}

export function warning(
  code: string,
  message: string,
  range?: { start: number; end: number },
): Diagnostic {
  return { severity: "warning", code, message, ...range };
}

export function error(
  code: string,
  message: string,
  range?: { start: number; end: number },
): Diagnostic {
  return { severity: "error", code, message, ...range };
}

/** Error type carrying structured diagnostics, thrown by the public API. */
export class ByteveilError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(message: string, diagnostics: readonly Diagnostic[] = []) {
    super(message);
    this.name = "ByteveilError";
    this.diagnostics = diagnostics;
  }
}
