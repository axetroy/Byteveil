import { describe, expect, it } from "vitest";

import { formatDiagnostics, type Diagnostic } from "@byteveil/core";

describe("formatDiagnostics", () => {
  it("returns an empty string for no diagnostics", () => {
    expect(formatDiagnostics([])).toBe("");
  });

  it("formats a diagnostic with location and caret", () => {
    const diagnostics: Diagnostic[] = [
      { severity: "error", code: "BYV001", message: "boom", start: 0, end: 3 },
    ];
    const output = formatDiagnostics(diagnostics, { source: "abcdef" });
    expect(output).toContain("error[BYV001]");
    expect(output).toContain("boom");
    expect(output).toContain("^^^");
  });

  it("omits the caret when no source is provided", () => {
    const diagnostics: Diagnostic[] = [
      { severity: "warning", code: "W", message: "careful" },
    ];
    const output = formatDiagnostics(diagnostics);
    expect(output).toBe("warn[W]: careful");
  });
});
