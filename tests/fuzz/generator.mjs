/**
 * Byteveil 语法子集随机程序生成器。
 *
 * 目标是生成「原生与 VM 都应给出相同结果」的合法程序：
 * - 只使用支持矩阵中标记 ✅ 的语法；
 * - 所有循环有静态上界、所有嵌套有深度上限，避免生成死循环；
 * - 生成的程序只依赖参数 `a` / `b` 与宿主注入的 `log()`，返回值 / 异常 /
 *   副作用（`log` 调用、参数被就地修改）都可差分比较。
 *
 * 同一 `seed` 必须生成完全相同的程序与输入组合 —— 失败用例据此复现。
 */

/** @typedef {{ next: () => number, int: (n: number) => number, pick: <T>(items: readonly T[]) => T, chance: (p: number) => boolean }} Rng */
/** @typedef {{ name: string, assignable: boolean }} Var */
/** @typedef {{ name: string, rng: Rng, nextId: () => string }} Gen */

/** Mulberry32：32 位状态、无外部依赖、跨平台结果一致。 */
export function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (items) => items[Math.floor(next() * items.length)],
    chance: (p) => next() < p,
  };
}

const BINARY_OPS = ["+", "-", "*", "/", "%", "**"];
const BIT_OPS = ["&", "|", "^", "<<", ">>", ">>>"];
const COMPARE_OPS = ["<", "<=", ">", ">=", "==", "!=", "===", "!=="];
const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%=", "&&=", "||=", "??="];
const LITERALS = ["0", "1", "2", "3", "5", "7", "(-1)", "(-0)", "1.5"];
const STRINGS = ['""', '"x"', '"3"', "'-2'"];

/**
 * 生成一个表达式。`vars` 只包含当前作用域可见的绑定；闭包 / 箭头函数参数
 * 由这里内部命名，避免和外部变量冲突。
 */
function expression(g, vars, depth) {
  if (depth <= 0 || g.rng.chance(0.28)) return atom(g, vars);
  const roll = g.rng.int(100);
  if (roll < 28) {
    const op = g.rng.pick(BINARY_OPS);
    return `(${expression(g, vars, depth - 1)} ${op} ${expression(g, vars, depth - 1)})`;
  }
  if (roll < 40) {
    const op = g.rng.pick(BIT_OPS);
    return `(${expression(g, vars, depth - 1)} ${op} ${expression(g, vars, depth - 1)})`;
  }
  if (roll < 52) {
    const op = g.rng.pick(COMPARE_OPS);
    return `(${expression(g, vars, depth - 1)} ${op} ${expression(g, vars, depth - 1)})`;
  }
  if (roll < 60) {
    const op = g.rng.pick(["&&", "||", "??"]);
    return `(${expression(g, vars, depth - 1)} ${op} ${expression(g, vars, depth - 1)})`;
  }
  if (roll < 66) {
    const op = g.rng.pick(["-", "+", "!", "~", "typeof ", "void "]);
    return `(${op}${expression(g, vars, depth - 1)})`;
  }
  if (roll < 71) {
    return `(${expression(g, vars, depth - 1)} ? ${expression(g, vars, depth - 1)} : ${expression(g, vars, depth - 1)})`;
  }
  if (roll < 78) {
    const a = expression(g, vars, depth - 1);
    const b = expression(g, vars, depth - 1);
    if (g.rng.chance(0.35)) return `[${a}, , ${b}]`;
    if (g.rng.chance(0.3)) return `[...[${a}], ${b}]`;
    return `[${a}, ${b}]`;
  }
  if (roll < 84) {
    const a = expression(g, vars, depth - 1);
    const b = expression(g, vars, depth - 1);
    if (g.rng.chance(0.3)) {
      const key = expression(g, vars, depth - 1);
      return `({ [\`k\${${key}}\`]: ${a}, q: ${b} })`;
    }
    return `({ p: ${a}, q: ${b} })`;
  }
  if (roll < 90) {
    const a = expression(g, vars, depth - 1);
    const b = expression(g, vars, depth - 1);
    const kind = g.rng.int(6);
    if (kind === 0) return `(${a} ?? ${b}).p`;
    if (kind === 1) return `({ p: ${a}, q: ${b} }).${g.rng.pick(["p", "q"])}`;
    if (kind === 2) return `[${a}, ${b}].length`;
    if (kind === 3) return `String(${a}).length`;
    if (kind === 4) return `Math.max(${a}, ${b})`;
    return `[${a}, ${b}].at(-1)`;
  }
  if (roll < 95) {
    const a = expression(g, vars, depth - 1);
    const b = expression(g, vars, depth - 1);
    return `\`\${${a}}:\${${b}}\``;
  }
  const param = g.nextId();
  const a = expression(g, vars, depth - 1);
  return `((${param}) => ${param} + ${expression(g, vars, depth - 1)})(${a})`;
}

/** 叶表达式：变量或字面量。 */
function atom(g, vars) {
  if (vars.length > 0 && g.rng.chance(0.5)) {
    return g.rng.pick(vars).name;
  }
  const roll = g.rng.int(10);
  if (roll < 7) return g.rng.pick(LITERALS);
  if (roll < 8) return g.rng.pick(STRINGS);
  if (roll < 9) return g.rng.pick(["true", "false"]);
  return g.rng.pick(["null", "undefined"]);
}

function condition(g, vars) {
  return expression(g, vars, 1);
}

function assignable(g, vars) {
  const targets = vars.filter((v) => v.assignable);
  return g.rng.pick(targets).name;
}

function block(g, vars, depth, count) {
  const local = vars.slice();
  const lines = [];
  for (let i = 0; i < count; i++) {
    const stmt = statement(g, local, depth);
    if (stmt) lines.push(stmt);
  }
  return lines;
}

function indentBlock(lines) {
  return lines
    .flatMap((line) => line.split("\n"))
    .map((line) => (line ? `  ${line}` : ""))
    .join("\n");
}

function nestedBlock(g, vars, depth, count) {
  return indentBlock(block(g, vars, depth, count));
}

function declaration(g, vars) {
  const name = g.nextId();
  const constant = g.rng.chance(0.35);
  const value = expression(g, vars, 2);
  vars.push({ name, assignable: !constant });
  return `${constant ? "const" : "let"} ${name} = ${value};`;
}

function assignment(g, vars) {
  const target = assignable(g, vars);
  const op = g.rng.pick(ASSIGN_OPS);
  return `${target} ${op} ${expression(g, vars, 2)};`;
}

function update(g, vars) {
  const target = assignable(g, vars);
  return g.rng.pick([
    `${target}++;`,
    `++${target};`,
    `${target}--;`,
    `--${target};`,
  ]);
}

function destructuring(g, vars) {
  const [d1, d2] = [g.nextId(), g.nextId()];
  if (g.rng.chance(0.5)) {
    vars.push({ name: d1, assignable: false });
    vars.push({ name: d2, assignable: false });
    return `const [${d1}, ${d2} = ${expression(g, vars, 2)}] = [${expression(g, vars, 1)}, ${expression(g, vars, 1)}];`;
  }
  const [p, q] = [g.nextId(), g.nextId()];
  vars.push({ name: p, assignable: false });
  vars.push({ name: q, assignable: false });
  return `const { p: ${p} = ${expression(g, vars, 2)}, q: ${q} } = { p: ${expression(g, vars, 1)}, q: ${expression(g, vars, 1)} };`;
}

function ifStatement(g, vars, depth) {
  const cond = condition(g, vars);
  const thenLines = nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2));
  if (g.rng.chance(0.3)) {
    return `if (${cond}) {\n${thenLines}\n}`;
  }
  const elseLines = nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2));
  return `if (${cond}) {\n${thenLines}\n} else {\n${elseLines}\n}`;
}

function loopStatement(g, vars, depth) {
  const kind = g.rng.int(5);
  if (kind === 0) {
    const i = g.nextId();
    const bound = 1 + g.rng.int(4);
    const bodyScope = vars.concat({ name: i, assignable: false });
    const body = nestedBlock(g, bodyScope, depth + 1, 1 + g.rng.int(2));
    return `for (let ${i} = 0; ${i} < ${bound}; ${i}++) {\n${body}\n}`;
  }
  if (kind === 1) {
    const x = g.nextId();
    const bodyScope = vars.concat({ name: x, assignable: false });
    const body = nestedBlock(g, bodyScope, depth + 1, 1 + g.rng.int(2));
    return `for (const ${x} of [${expression(g, vars, 1)}, ${expression(g, vars, 1)}, ${expression(g, vars, 1)}]) {\n${body}\n}`;
  }
  if (kind === 2) {
    const k = g.nextId();
    const bodyScope = vars.concat({ name: k, assignable: false });
    const body = nestedBlock(g, bodyScope, depth + 1, 1 + g.rng.int(2));
    return `for (const ${k} in { p: ${expression(g, vars, 1)}, q: ${expression(g, vars, 1)} }) {\n${body}\n}`;
  }
  if (kind === 3) {
    const c = g.nextId();
    const bound = 1 + g.rng.int(3);
    const body = nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2));
    return `let ${c} = 0;\nwhile (${c} < ${bound}) {\n  ${c}++;\n${body}\n}`;
  }
  const c = g.nextId();
  const bound = 1 + g.rng.int(3);
  const body = nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2));
  return `let ${c} = 0;\ndo {\n  ${c}++;\n${body}\n} while (${c} < ${bound});`;
}

function labeledLoop(g, vars) {
  const label = g.nextId();
  const i = g.nextId();
  const j = g.nextId();
  const stopA = g.rng.int(4);
  const stopB = g.rng.int(6);
  const target = assignable(g, vars);
  return `let ${g.nextId()} = 0;
${label}: for (let ${i} = 0; ${i} < 3; ${i}++) {
  for (let ${j} = 0; ${j} < 3; ${j}++) {
    if (${i} * 3 + ${j} === ${stopA}) continue ${label};
    if (${i} + ${j} > ${stopB}) break ${label};
    ${target} += ${i} * ${j};
  }
}`;
}

function tryStatement(g, vars, depth) {
  const err = g.nextId();
  // catch 绑定只作为值整体传入 log：隐式转成字符串会带出宿主与 VM 不同的
  // 错误消息文本（快照只比较错误类型名），制造实现细节噪音。
  const lines = [];
  if (g.rng.chance(0.6)) lines.push(`log(${err});`);
  lines.push(...block(g, vars, depth + 1, 1 + g.rng.int(2)));
  const tryBody = [`if (${condition(g, vars)}) throw new TypeError("fuzz");`]
    .concat(block(g, vars, depth + 1, 1 + g.rng.int(2)))
    .join("\n");
  const catchBody = lines.join("\n");
  const finallyBody = g.rng.chance(0.7)
    ? `\nfinally {\n${nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2))}\n}`
    : "";
  return `try {\n${indentBlock(tryBody.split("\n"))}\n} catch (${err}) {\n${indentBlock(catchBody.split("\n"))}\n}${finallyBody}`;
}

function switchStatement(g, vars, depth) {
  const discriminant = `Math.abs(${expression(g, vars, 1)}) % 3`;
  const cases = [];
  const targets = [0, 1, 2];
  for (const value of targets) {
    const body = nestedBlock(g, vars, depth + 1, 1 + g.rng.int(2));
    if (value < 2) {
      const breaker = value === 1 && g.rng.chance(0.4) ? "" : "  break;";
      cases.push(
        `  case ${value}: {\n${body}\n  }${breaker ? `\n${breaker}` : ""}`,
      );
    } else {
      cases.push(`  default: {\n${body}\n  }`);
    }
  }
  return `switch (${discriminant}) {\n${cases.join("\n")}\n}`;
}

function closureStatement(g, vars) {
  const make = g.nextId();
  const acc = g.nextId();
  const fn = g.nextId();
  const closure = g.nextId();
  const target = assignable(g, vars);
  // 闭包句柄不放进表达式变量池：VM 句柄是宿主包装函数，Function#toString
  // 必然与原生源码不同，把它隐式转字符串只会制造实现细节噪音。
  return `function ${make}() {
  let ${acc} = ${expression(g, vars, 1)};
  return function ${fn}(x) {
    ${acc} += x + ${expression(g, vars, 1)};
    return ${acc};
  };
}
const ${closure} = ${make}();
${target} = ${closure}(${expression(g, vars, 1)}) + ${closure}(${expression(g, vars, 1)});`;
}

function callbackStatement(g, vars) {
  const arr = g.nextId();
  const mapped = g.nextId();
  const target = assignable(g, vars);
  const x = g.nextId();
  const i = g.nextId();
  const p = g.nextId();
  const q = g.nextId();
  const body = expression(g, vars, 1);
  vars.push({ name: arr, assignable: false });
  vars.push({ name: mapped, assignable: false });
  return `const ${arr} = [${expression(g, vars, 1)}, ${expression(g, vars, 1)}, ${expression(g, vars, 1)}];
const ${mapped} = ${arr}.map((${x}, ${i}) => ${x} + ${i} * ${expression(g, vars, 1)});
${target} += ${mapped}.reduce((${p}, ${q}) => ${p} + ${q}, ${body});`;
}

function logStatement(g, vars) {
  const count = 1 + g.rng.int(2);
  const args = Array.from({ length: count }, () => expression(g, vars, 1));
  return `log(${args.join(", ")});`;
}

function statement(g, vars, depth) {
  if (depth >= 3) {
    const kind = g.rng.int(4);
    if (kind === 0) return assignment(g, vars);
    if (kind === 1) return declaration(g, vars);
    if (kind === 2) return logStatement(g, vars);
    return update(g, vars);
  }
  const roll = g.rng.int(100);
  if (roll < 22) return declaration(g, vars);
  if (roll < 40) return assignment(g, vars);
  if (roll < 48) return update(g, vars);
  if (roll < 58) return ifStatement(g, vars, depth);
  if (roll < 68) return loopStatement(g, vars, depth);
  if (roll < 76) return destructuring(g, vars);
  if (roll < 84) return tryStatement(g, vars, depth);
  if (roll < 90) return switchStatement(g, vars, depth);
  if (roll < 94) return logStatement(g, vars);
  if (roll < 97) return labeledLoop(g, vars);
  return g.rng.chance(0.5)
    ? closureStatement(g, vars)
    : callbackStatement(g, vars);
}

function generalProgram(g) {
  const vars = [
    { name: "a", assignable: true },
    { name: "b", assignable: true },
  ];
  const s = g.nextId();
  vars.push({ name: s, assignable: true });
  const body = [`let ${s} = ${g.rng.pick(LITERALS)};`];
  const count = 3 + g.rng.int(4);
  for (let i = 0; i < count; i++) body.push(statement(g, vars, 0));
  body.push(`return ${expression(g, vars, 2)} + ${s};`);
  return body.join("\n");
}

function classProgram(g) {
  const base = g.nextId();
  const child = g.nextId();
  const secret = `#secret${g.nextId()}`;
  const hidden = `#hidden${g.nextId()}`;
  const count = g.nextId();
  const obj = g.nextId();
  const before = g.nextId();
  const expr = (depth = 1) =>
    expression(
      g,
      [
        { name: "a", assignable: false },
        { name: "b", assignable: false },
      ],
      depth,
    );
  return `class ${base} {
  constructor(x) {
    this.x = x;
    this.extra = ${expr()};
  }
  value() {
    return this.x + this.extra;
  }
  static tag() {
    return ${expr()};
  }
}
class ${child} extends ${base} {
  ${secret} = ${expr()};
  static ${count} = ${expr()};
  constructor(x, y) {
    super(x);
    this.y = y;
  }
  get total() {
    return this.value() * 2 + this.y;
  }
  set total(v) {
    this.y = v;
  }
  ${hidden}(z) {
    return this.${secret} + z;
  }
  compute(z) {
    return this.total + this.${hidden}(z) + ${child}.${count};
  }
  static {
    this.${count} += ${expr()};
  }
}
const ${obj} = new ${child}(a, b);
const ${before} = ${obj}.total;
${obj}.total = ${expr()};
return [
  ${before},
  ${obj}.total,
  ${obj}.compute(${expr()}),
  ${obj} instanceof ${child},
  ${obj} instanceof ${base},
  ${child}.tag(),
  ${child}.${count},
];`;
}

function generatorProgram(g) {
  const gen = g.nextId();
  const acc = g.nextId();
  const got = g.nextId();
  const it = g.nextId();
  const steps = g.nextId();
  const out = g.nextId();
  const expr = (depth = 1) =>
    expression(
      g,
      [
        { name: "a", assignable: false },
        { name: "b", assignable: false },
      ],
      depth,
    );
  return `function* ${gen}(n) {
  let ${acc} = n;
  yield ${acc};
  const ${got} = yield ${acc} + ${expr()};
  ${acc} += ${got} ?? 0;
  yield* [${acc}, ${acc} * 2];
  return ${acc} + ${expr()};
}
const ${it} = ${gen}(a + b);
const ${steps} = [
  ${it}.next(),
  ${it}.next(${expr()}),
  ${it}.next(),
  ${it}.next(),
  ${it}.next(),
];
const ${out} = [];
for (const step of ${steps}) {
  ${out}.push([step.value, step.done]);
}
return ${out};`;
}

function asyncProgram(g) {
  const helper = g.nextId();
  const caught = g.nextId();
  const expr = (depth = 1) =>
    expression(
      g,
      [
        { name: "a", assignable: false },
        { name: "b", assignable: false },
      ],
      depth,
    );
  return `async function ${helper}(x) {
  const p = await Promise.resolve(x + ${expr()});
  if (x < 0) throw new RangeError("neg");
  return p * 2;
}
let s = ${g.rng.pick(LITERALS)};
try {
  s += await ${helper}(a);
} catch (${caught}) {
  s += typeof ${caught} + ":" + ${caught}.name;
}
const vals = await Promise.all([${helper}(b), Promise.resolve(${expr()})]);
s += vals[0] + vals[1];
return s;`;
}

function resourceProgram(g) {
  const cls = g.nextId();
  const r = g.nextId();
  const expr = (depth = 1) =>
    expression(
      g,
      [
        { name: "a", assignable: false },
        { name: "b", assignable: false },
      ],
      depth,
    );
  return `class ${cls} {
  constructor(v) {
    this.v = v;
    log("open", v);
  }
  [Symbol.dispose]() {
    log("dispose", this.v);
  }
}
function f(a, b) {
  let s = 0;
  {
    using ${r} = new ${cls}(a);
    s += ${r}.v + ${expr()};
  }
  return s;
}`;
}

/**
 * 依据 seed 生成一条完整用例。
 * @param {number} seed
 */
export function generateCase(seed) {
  const rng = createRng(seed);
  const g = {
    rng,
    nextId: () => `v${id++}`,
  };
  let id = 0;
  const roll = rng.next();
  let kind;
  let body;
  if (roll < 0.58) {
    kind = "general";
    body = generalProgram(g);
  } else if (roll < 0.7) {
    kind = "class";
    body = classProgram(g);
  } else if (roll < 0.8) {
    kind = "generator";
    body = generatorProgram(g);
  } else if (roll < 0.9) {
    kind = "async";
    body = asyncProgram(g);
  } else if (roll < 0.95) {
    kind = "resource";
    body = resourceProgram(g);
  } else {
    kind = "general";
    body = generalProgram(g);
  }

  const strict = rng.chance(0.15);
  const header = strict ? '"use strict";\n' : "";
  const signature =
    kind === "async" ? "async function f(a, b)" : "function f(a, b)";
  const source = `${header}${signature} {\n${indentBlock(body.split("\n"))}\n}`;

  // 两组织入：数值为主，混入字符串 / 布尔 / null / undefined / 小数组与对象，
  // 覆盖 ToNumber / ToPrimitive / 属性访问等分支。
  const inputRng = createRng((seed ^ 0x85ebca6b) >>> 0);
  const inputsSets = [makeInputs(inputRng), makeInputs(inputRng)];
  return { seed, kind, source, inputsSets };
}

function makeInputs(rng) {
  const pick = () => {
    const roll = rng.next();
    if (roll < 0.55) return rng.int(11) - 3;
    if (roll < 0.68) return rng.int(200) / 10 - 5;
    if (roll < 0.76) return rng.pick([0, -0, 1, -1, 42]);
    if (roll < 0.84) return rng.pick(["", "3", "abc", "0"]);
    if (roll < 0.9) return rng.pick([true, false, null, undefined]);
    if (roll < 0.96) return [rng.int(5), rng.int(5)];
    return { p: rng.int(5), q: rng.int(5) };
  };
  return [pick(), pick()];
}
