import { describe, expect, it } from "vitest";

import { checkEligibility, type FunctionLikeNode } from "@byteveil/core";

function makeFunction(partial: Partial<FunctionLikeNode>): FunctionLikeNode {
  return {
    type: "FunctionDeclaration",
    start: 0,
    end: 1,
    id: null,
    params: [],
    body: { type: "BlockStatement", start: 0, end: 1 },
    async: false,
    generator: false,
    ...partial,
  } as FunctionLikeNode;
}

describe("checkEligibility", () => {
  it("accepts a simple function with identifier params", () => {
    const result = checkEligibility(
      makeFunction({ params: [{ type: "Identifier", start: 0, end: 1 }] }),
    );
    expect(result.eligible).toBe(true);
  });

  it("rejects async functions", () => {
    const result = checkEligibility(makeFunction({ async: true }));
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("async");
  });

  it("rejects generator functions", () => {
    const result = checkEligibility(makeFunction({ generator: true }));
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("generator");
  });

  it("rejects non-identifier params (e.g. default values)", () => {
    const result = checkEligibility(
      makeFunction({
        params: [{ type: "AssignmentPattern", start: 0, end: 1 }],
      }),
    );
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("AssignmentPattern");
  });

  it("rejects expression-bodied functions", () => {
    const result = checkEligibility(
      makeFunction({
        body: { type: "ArrowFunctionExpression", start: 0, end: 1 },
      }),
    );
    expect(result.eligible).toBe(false);
  });
});
