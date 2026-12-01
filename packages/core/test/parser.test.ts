import { describe, expect, it } from "vitest";

import { AcornParserAdapter } from "@byteveil/core";

const adapter = new AcornParserAdapter();

describe("AcornParserAdapter", () => {
  it("parses a module and records comments", () => {
    const source = "/* @virtualize */\nfunction add(a, b) { return a + b; }\n";
    const { ast, comments, sourceType } = adapter.parse(source, {
      sourceType: "module",
      ecmaVersion: "latest",
    });

    expect(ast.type).toBe("Program");
    expect(sourceType).toBe("module");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.value).toContain("@virtualize");
  });

  it("can skip comment collection", () => {
    const source = "// just a comment\nconst x = 1;\n";
    const { comments } = adapter.parse(source, {
      sourceType: "script",
      ecmaVersion: "latest",
      preserveComments: false,
    });
    expect(comments).toHaveLength(0);
  });

  it("throws a SyntaxError on invalid input", () => {
    expect(() =>
      adapter.parse("function ( {", {
        sourceType: "script",
        ecmaVersion: "latest",
      }),
    ).toThrow(SyntaxError);
  });
});
