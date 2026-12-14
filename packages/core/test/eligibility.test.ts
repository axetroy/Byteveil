import { describe, expect, it } from "vitest";

import { type FunctionLikeNode } from "@byteveil/core";
import { checkEligibility } from "@byteveil/core/advanced";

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

/** 造一个只含单条表达式语句的函数体，供动态代码判定用例使用。 */
function stmtBody(expression: unknown): FunctionLikeNode["body"] {
  return {
    type: "BlockStatement",
    start: 0,
    end: 1,
    body: [{ type: "ExpressionStatement", start: 0, end: 1, expression }],
  } as unknown as FunctionLikeNode["body"];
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

  it("rejects functions that reference eval", () => {
    const result = checkEligibility(
      makeFunction({
        body: stmtBody({
          type: "CallExpression",
          callee: { type: "Identifier", name: "eval" },
          arguments: [],
        }),
      }),
    );
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("eval is not supported");
  });

  it("rejects functions that construct Function", () => {
    const result = checkEligibility(
      makeFunction({
        body: stmtBody({
          type: "NewExpression",
          callee: { type: "Identifier", name: "Function" },
          arguments: [],
        }),
      }),
    );
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain("Function constructor is not supported");
  });
});
