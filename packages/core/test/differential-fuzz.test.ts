import { describe, expect, it } from "vitest";

import { AcornParserAdapter, collectFunctions } from "@byteveil/core";
import {
  compileRegisterFunctionNodes,
  createExecutor,
} from "@byteveil/core/advanced";

import { native, runVM } from "./helpers.js";

/**
 * 随机差分测试（property-based differential）。
 *
 * 表达式语义（常量折叠、`add-locals` 融合、临时槽位复用）不是靠逐个用例能覆盖
 * 完的，这里用固定种子生成结构随机的程序，逐个比对「原生求值」与「VM 求值」的
 * 返回值。种子固定 → 失败可复现；生成器只产出编译器声明支持的语法子集，避免把
 * 已知不支持的形态混进来把用例变成噪音。
 */

/** 线性同余发生器：固定种子保证每次运行生成同一批程序。 */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface Generator {
  next: () => number;
  int: (n: number) => number;
  one: <T>(items: readonly T[]) => T;
}

function generator(seed: number): Generator {
  const next = prng(seed);
  return {
    next,
    int: (n) => Math.floor(next() * n),
    one: (items) => items[Math.floor(next() * items.length)]!,
  };
}

// `K` 是函数体开头声明的常量：让生成的程序大量走到跨块常量传播与折叠路径。
const ATOMS = ["a", "b", "1", "2", "3", "0", "K"] as const;

/** 表达式：算术、数组长度、对象取值，深度上限 3。 */
function expression(g: Generator, depth = 0): string {
  if (depth > 2) return g.one(ATOMS);
  switch (g.int(6)) {
    case 0:
      return `(${expression(g, depth + 1)} + ${expression(g, depth + 1)})`;
    case 1:
      return `(${expression(g, depth + 1)} * ${expression(g, depth + 1)})`;
    case 2:
      return `(${expression(g, depth + 1)} - ${expression(g, depth + 1)})`;
    case 3:
      return `[${expression(g, depth + 1)}, ${expression(g, depth + 1)}].length`;
    case 4:
      return `({ p: ${expression(g, depth + 1)} }.p)`;
    default:
      return g.one(ATOMS);
  }
}

/** 语句：赋值累加、解构声明、块、分支、循环、try。 */
function statement(g: Generator, depth: number): string {
  const kind = g.int(depth > 1 ? 4 : 8);
  const tag = `${depth}${g.int(1000)}`;
  switch (kind) {
    case 0:
      return `  s = s + ${expression(g)};`;
    case 1:
      return (
        `  const [x${tag}, y${tag}] = [${expression(g)}, ${expression(g)}];\n` +
        `  s = s + x${tag} - y${tag};`
      );
    case 2:
      return (
        `  const { u${tag}, v${tag} } = { u: ${expression(g)}, v: ${expression(g)} };\n` +
        `  s = s + u${tag} * v${tag};`
      );
    case 3:
      return `  { const [q${tag}] = [${expression(g)}]; s = s + q${tag}; }`;
    case 4:
      return (
        `  if (${expression(g)} > ${expression(g)}) {\n` +
        `${statement(g, depth + 1)}\n  } else {\n${statement(g, depth + 1)}\n  }`
      );
    case 5:
      return `  for (let i${tag} = 0; i${tag} < 3; i${tag}++) {\n${statement(g, depth + 1)}\n  }`;
    case 6:
      return `  try {\n${statement(g, depth + 1)}\n  } catch (e${tag}) {\n  s = s + 7;\n  }`;
    default:
      return `  s = s + [...[${expression(g)}], ${expression(g)}].length;`;
  }
}

/** 生成一个只依赖参数 a / b 的纯函数。 */
function program(g: Generator): string {
  const body = Array.from({ length: 3 + g.int(4) }, () => statement(g, 0)).join(
    "\n",
  );
  return `function f(a, b) {\n  const K = ${g.int(9)};\n  let s = 0;\n${body}\n  return s;\n}`;
}

describe("随机差分测试", () => {
  it("随机程序的求值结果与原生一致", () => {
    const g = generator(20261213);
    const inputs: [number, number][] = [
      [2, 3],
      [0, 5],
      [-1, 1],
    ];
    for (let round = 0; round < 60; round++) {
      const source = program(g);
      for (const [a, b] of inputs) {
        let vmResult: unknown;
        let nativeResult: unknown;
        expect(() => {
          vmResult = runVM(source, "f", [a, b]);
        }, `VM 执行失败：${source}`).not.toThrow();
        expect(() => {
          nativeResult = native(source, "f", [a, b]);
        }, `原生执行失败：${source}`).not.toThrow();
        expect(vmResult, `用例不一致：\n${source}`).toBe(nativeResult);
      }
    }
  });
});

describe("聚合编译的随机差分测试", () => {
  it("两个随机程序合编后各自求值仍与原生一致", () => {
    const g = generator(20261214);
    const inputs: [number, number][] = [
      [2, 3],
      [0, 5],
      [-1, 1],
    ];
    const parse = (source: string) =>
      new AcornParserAdapter().parse(source, {
        sourceType: "script",
        ecmaVersion: "latest",
      }).ast;

    for (let round = 0; round < 40; round++) {
      const sourceA = program(g);
      const sourceB = program(g);
      // 两份源码分别解析：它们的节点区间互相重叠，但重定位只看编号，
      // 不依赖源码位置，因此可以安全地合编。
      const fnA = collectFunctions(parse(sourceA))[0]!;
      const fnB = collectFunctions(parse(sourceB))[0]!;
      const { module, targets } = compileRegisterFunctionNodes([fnA, fnB]);
      const executor = createExecutor(module);

      for (const [a, b] of inputs) {
        const context = `\nA://n${sourceA}//nB://n${sourceB}`;
        const vmPair = targets.map((target) =>
          executor.call(target.functionId, [a, b]),
        );
        expect(vmPair[0], `A 不一致：${context}`).toBe(
          native(sourceA, "f", [a, b]),
        );
        expect(vmPair[1], `B 不一致：${context}`).toBe(
          native(sourceB, "f", [a, b]),
        );
      }
    }
  });
});
