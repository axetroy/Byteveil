import { describe, expect, it } from "vitest";

import { AcornParserAdapter, collectFunctions } from "@byteveil/core";
import { resolveDirective } from "@byteveil/core/advanced";

const adapter = new AcornParserAdapter();

function firstFunction(source: string) {
  const { ast, comments } = adapter.parse(source, {
    sourceType: "module",
    ecmaVersion: "latest",
  });
  const fn = collectFunctions(ast)[0];
  if (!fn) throw new Error("no function found");
  return { fn, comments, source };
}

describe("resolveDirective", () => {
  it("detects @virtualize on the preceding comment", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize */\nfunction add(a, b) { return a + b; }",
    );
    expect(resolveDirective(fn, comments, source)).toBe("virtualize");
  });

  it("detects @native", () => {
    const { fn, comments, source } = firstFunction(
      "// @native\nfunction render() { return 1; }",
    );
    expect(resolveDirective(fn, comments, source)).toBe("native");
  });

  it("attaches across an `export` modifier", () => {
    for (const source of [
      "/* @virtualize */\nexport function add(a) { return a; }",
      "/* @virtualize */ export default function add(a) { return a; }",
    ]) {
      const fn = firstFunction(source).fn;
      const { comments } = firstFunction(source);
      expect(resolveDirective(fn, comments, source)).toBe("virtualize");
    }
  });

  it("ignores the file-level @virtualize-file directive", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize-file */\nfunction add(a, b) { return a + b; }",
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("returns null when no directive is present", () => {
    const { fn, comments, source } = firstFunction(
      "function add(a, b) { return a; }",
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("does not attach a distant comment", () => {
    const filler = "\n".repeat(400);
    const { fn, comments, source } = firstFunction(
      `/* @virtualize */${filler}\nfunction add(a) { return a; }`,
    );
    expect(resolveDirective(fn, comments, source)).toBeNull();
  });

  it("does not leak a directive across intervening code", () => {
    const { fn, comments, source } = firstFunction(
      "/* @virtualize */\nfunction a() {}\nfunction b() {}",
    );
    // Resolve for the *second* function; the comment belongs to `a`.
    const functions = collectFunctions(
      adapter.parse(source, { sourceType: "module", ecmaVersion: "latest" })
        .ast,
    );
    const second = functions[1];
    if (!second) throw new Error("no second function");
    expect(resolveDirective(second, comments, source)).toBeNull();
    expect(fn.type).toBe("FunctionDeclaration");
  });
});
