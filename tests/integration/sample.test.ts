import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { findVirtualizationCandidates } from "@byteveil/core";

const fixture = fileURLToPath(
  new URL("../fixtures/virtualize-sample.js", import.meta.url),
);

describe("integration: sample fixture", () => {
  it("discovers annotated and plain functions from disk", async () => {
    const source = await readFile(fixture, "utf8");
    const report = findVirtualizationCandidates(source);

    const names = report.functions.map((f) => f.name);
    expect(names).toEqual(["calculateLicense", "renderPage", "helper"]);

    const license = report.functions.find((f) => f.name === "calculateLicense");
    expect(license?.directive).toBe("virtualize");
    expect(license?.eligible).toBe(true);

    const render = report.functions.find((f) => f.name === "renderPage");
    expect(render?.directive).toBe("native");
  });
});
