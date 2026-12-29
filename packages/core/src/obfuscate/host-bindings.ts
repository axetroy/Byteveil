/**
 * 宿主绑定：宿主作用域分析 + 把绑定接回 VM 的初始化代码。
 *
 * 这一层不是完整的 JS 作用域模型，只关心「目标位置能看到哪些宿主声明」。
 * 与 `analysis/scope` 的 VM 作用域分析互不依赖：那边分析被虚拟化的函数，
 * 这边分析包住产物的宿主模块。
 */

import { childNodes } from "../frontend/ast/visitor.js";
import {
  asNode,
  field,
  type FunctionLikeNode,
  type Node,
  type ProgramNode,
} from "../frontend/parser/ast-types.js";

/** 生成把导入绑定注入 VM 全局对象的初始化代码（`hostBindings: "off"` 的旧路径）。 */
export function buildLegacyGlobalsInit(
  globalsVar: string,
  names: readonly string[],
): string {
  const lines = names.map(
    (name) => `${globalsVar}[${JSON.stringify(name)}] = ${name};`,
  );
  return `var ${globalsVar} = Object.create(globalThis);\n${lines.join("\n")}\n`;
}

/** 模块绑定重命名生成的不透明标识符（含碰撞回退添加的数字后缀）。 */
const OPAQUE_IDENTIFIER = /^_\$[0-9a-z_]+$/;

/**
 * 把绑定名按 `seed` 与 UTF-16 码元下标做字节级异或，再输出为可打印 ASCII 的
 * 十六进制字符串字面量。已被模块绑定改名成 `_$xxxx` 的不透明名不再是原始
 * 变量名，直接输出原样字符串最短；其余名字以 `~` 为前缀标记编码（标识符
 * 不能包含 `~`，不会与直接键混淆），ASCII 码元每字 2 位，出现高位码元时
 * 整体改用每字 4 位并加 `u` 标记。`seed` 为 0 时退回原样字符串字面量。
 */
function encodeKeyLiteral(value: string, seed: number): string {
  if (seed === 0 || OPAQUE_IDENTIFIER.test(value)) {
    return JSON.stringify(value);
  }
  let wide = false;
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xff) {
      wide = true;
      break;
    }
  }
  const width = wide ? 4 : 2;
  let out = wide ? '"~u' : '"~';
  for (let i = 0; i < value.length; i += 1) {
    const encoded =
      (value.charCodeAt(i) ^ ((seed + i) & 0xff)) & (wide ? 0xffff : 0xff);
    out += encoded.toString(16).padStart(width, "0");
  }
  return out + '"';
}

/**
 * 把标识符写成 Unicode 转义形式。JS 词法允许标识符使用转义，运行时解析到
 * 同一个宿主词法绑定，但产物源码里不再出现明文变量名。
 *
 * 这里不用「编码表 + 动态属性访问」：模块顶层词法绑定不是全局对象属性，
 * 无法用字符串键安全读写；标识符转义既保留活绑定与 TDZ，也不需要 eval。
 *
 * 已被模块绑定改名成 `_$xxxx` 不透明标识符的名字本身就是可见 ASCII，
 * 且不包含原始变量名，直接输出，避免回调代码变成难以阅读的转义序列。
 */
function encodeIdentifier(name: string): string {
  if (OPAQUE_IDENTIFIER.test(name)) return name;
  let out = "";
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    out +=
      cp <= 0xffff
        ? `\\u${cp.toString(16).padStart(4, "0")}`
        : `\\u{${cp.toString(16)}}`;
  }
  return out;
}

/** 需要模拟 TDZ 的顶层词法绑定信息。 */
export interface HostBridgeTdz {
  readonly sentinelVar: string;
  readonly names: ReadonlySet<string>;
  readonly constNames: ReadonlySet<string>;
}

/**
 * 生成宿主绑定的活桥接：每个名字一个 accessor，读写直达宿主作用域里的原绑定。
 *
 * 必须是 accessor，不能是取值拷贝：拷贝会让 `let` 的后续写入与 `import` 的活绑定
 * 全部失效。普通绑定的 `const` / `import` 写入报错由宿主引擎给出；模块体虚拟化中
 * 被改写成宿主 `var` 的顶层词法绑定使用哨兵值，通过 {@link HostBridgeTdz} 在读写时
 * 恢复 TDZ 的 ReferenceError。
 *
 * 重复的错误包装、TDZ 检查和 const 写入检查放进一个 `bridgeVar` 辅助函数，每个绑定
 * 只保留极短的 getter / setter 回调，避免每个名字展开一大段相同代码。读写都包一层
 * try：产物被搬到别的作用域后，绑定名在回调里会变成未解析名，`fail` 把它换成
 * ReferenceError（编码模式不拼明文键名）。无 TDZ 时 setter 只调用一次 write 回调，
 * 严格输出直接赋值，非严格输出在回调内先用 `void` 读一次防止静默创建全局属性；
 * `write` 传 `null` 表示 TDZ 里的 const 绑定，写入直接抛 TypeError。
 *
 * `seed` 非 0 时键名与回调里的宿主标识符也会保护：已重命名为 `_$xxxx` 的绑定
 * 直接把不透明名当作键名；其余名字复用常量池的异或掩码，以可打印 ASCII 的
 * 紧凑十六进制输出并在辅助函数内解码。回调标识符使用不透明名或 Unicode 转义，
 * 仍直接引用原绑定。
 */
export function buildHostBridge(
  globalsVar: string,
  names: readonly string[],
  bridgeVar: string,
  tdz?: HostBridgeTdz,
  seed = 0,
  strictAssignment = false,
): string {
  if (names.length === 0) return "";
  const lines = names.map((name) => {
    const key = encodeKeyLiteral(name, seed);
    // 回调里的宿主标识符只在开启编码后转义；编码模式里错误消息也不再拼接
    // 明文键名，避免错误路径泄露更名后的绑定。
    const ref = seed === 0 ? name : encodeIdentifier(name);
    // setter 回调参数只需避开当前这一个被桥接的绑定名：回调只引用自己的 name，
    // 同名会遮蔽它。
    const valueParam = name === "__bv_value" ? "__bv_value1" : "__bv_value";
    const read = `function () { return ${ref}; }`;
    const plainWrite = `function (${valueParam}) { ${ref} = ${valueParam}; }`;
    if (tdz?.names.has(name)) {
      return `${bridgeVar}(${globalsVar}, ${key}, ${read}, ${
        tdz.constNames.has(name) ? "null" : plainWrite
      });`;
    }
    // 非严格输出必须先用 `void` 读一次，否则产物被搬出声明作用域后，写入未解析
    // 绑定会在非严格模式下静默创建全局属性；严格输出（ESM）赋值本身就会抛
    // ReferenceError，可以省掉这次读取。两种路径都只有一个 write 回调调用。
    const write =
      tdz === undefined && !strictAssignment
        ? `function (${valueParam}) { void ${ref}; ${ref} = ${valueParam}; }`
        : plainWrite;
    return `${bridgeVar}(${globalsVar}, ${key}, ${read}, ${write});`;
  });
  // 接入转译后的产物时注入代码不会再被降级，局部声明统一用 var。
  // 哨兵变量要在访问器执行时才能读到初始化后的对象，所以直接引用模块作用域名字，
  // 不能在建桥时按值传入（那时 var 哨兵尚未赋值）。
  // 哨兵变量名是注入产物时生成的辅助名，源码里本来就有明文声明，无需再转义。
  const sentinelRef = tdz?.sentinelVar;
  const tdzCheck = (value: string): string =>
    tdz
      ? `if (${value} === ${sentinelRef}) throw new ReferenceError("Cannot access '" + key + "' before initialization"); `
      : "";
  // 以 `~` 开头的键名是十六进制编码：`~u` 表示每码元 4 位，`~` 表示 2 位；
  // 直接输出的不透明标识符键不进入解码分支。前缀长度恰为每码元位宽的一半
  // （`~` → 1，`~u` → 2），掩码基数先取 `seed & 255`，与编码端 `(seed + i) & 0xff`
  // 模 256 同余，避免在产物里保留完整 seed。所有绑定都已是不透明名时所有键都
  // 是原样输出，整个解码分支可以省略。
  const needsDecode =
    seed !== 0 && names.some((name) => !OPAQUE_IDENTIFIER.test(name));
  const maskSeed = seed & 0xff;
  const decodeKey = !needsDecode
    ? ""
    : `  if (key[0] === "~") {\n` +
      `    for (var step = key[1] === "u" ? 4 : 2, i = step >> 1, n = 0, k = ""; i < key.length; i += step, n++) k += String.fromCharCode(parseInt(key.slice(i, i + step), 16) ^ ((${maskSeed} + n) & 255));\n` +
      `    key = k;\n` +
      `  }\n`;
  const failBody =
    seed === 0
      ? `if (e && e.name === "ReferenceError") return new ReferenceError('byteveil: host binding "' + key + '" is unreachable from the bridge; the output is probably outside the module scope that declares it. ' + e.message); return e;`
      : `if (e && e.name === "ReferenceError") { if (e.message && e.message.indexOf("before initialization") !== -1) return new ReferenceError("Cannot access '" + key + "' before initialization"); return new ReferenceError("byteveil: host binding is unreachable from the bridge; the output is probably outside the module scope that declares it."); } return e;`;
  const helper =
    `function ${bridgeVar}(g, key, read, write) {\n` +
    decodeKey +
    `  function fail(e) { ${failBody} }\n` +
    `  Object.defineProperty(g, key, {\n` +
    (tdz === undefined
      ? // 无 TDZ 路径：getter / setter 各只调用一次回调，不重复做可达性读取与哨兵比较。
        `    get: function () { try { return read(); } catch (e) { throw fail(e); } },\n` +
        `    set: function (v) { try { write(v); } catch (e) { throw fail(e); } },\n`
      : `    get: function () { var v; try { v = read(); } catch (e) { throw fail(e); } ${tdzCheck("v")}return v; },\n` +
        `    set: function (v) { var cur; try { cur = read(); } catch (e) { throw fail(e); } ${tdzCheck("cur")}if (!write) throw new TypeError("Assignment to constant variable."); try { write(v); } catch (e) { throw fail(e); } },\n`) +
    `    configurable: true\n` +
    `  });\n` +
    `}\n`;
  return `var ${globalsVar} = Object.create(globalThis);\n${helper}${lines.join("\n")}\n`;
}

/**
 * 只读自引用的轻量桥接：目标函数名被自身递归引用时，不需要 getter/setter
 * 的完整样板——只需一个不可配置的 getter即可保持「读取当前绑定值」与
 * `delete name` 返回 false 的原生语义。
 *
 * 仅用于编译期已证明「未写入」的自引用场景；其余绑定仍走 {@link buildHostBridge}。
 */
export function buildReadonlyHostGlobals(
  globalsVar: string,
  names: readonly string[],
): string {
  if (names.length === 0) return "";
  const defs = names
    .map(
      (name) =>
        `Object.defineProperty(${globalsVar}, ${JSON.stringify(name)}, { get: function () { return ${name}; }, configurable: false });`,
    )
    .join("\n");
  return `var ${globalsVar} = Object.create(globalThis);\n${defs}\n`;
}

/**
 * 递归收集绑定模式中的标识符（支持解构模式）。
 *
 * 只收集绑定名：默认值、计算键里的表达式由遍历当引用处理。
 */
function collectBindingNames(node: Node, names: Set<string>): void {
  switch (node.type) {
    case "Identifier": {
      names.add(String(field(node, "name")));
      break;
    }
    case "ObjectPattern": {
      const properties = field(node, "properties");
      if (Array.isArray(properties)) {
        for (const prop of properties) {
          const p = asNode(prop);
          if (!p) continue;
          if (p.type === "RestElement") {
            const arg = asNode(field(p, "argument"));
            if (arg) collectBindingNames(arg, names);
          } else {
            const value = asNode(field(p, "value"));
            if (value) collectBindingNames(value, names);
          }
        }
      }
      break;
    }
    case "ArrayPattern": {
      const elements = field(node, "elements");
      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (!el) continue;
          const e = asNode(el);
          if (e) collectBindingNames(e, names);
        }
      }
      break;
    }
    case "AssignmentPattern": {
      const left = asNode(field(node, "left"));
      if (left) collectBindingNames(left, names);
      break;
    }
    // MemberExpression、Literal 等不是绑定目标，忽略
    default:
      break;
  }
}

/**
 * 产物层的宿主作用域树。
 *
 * 不是完整的 JS 作用域模型：只关心「目标位置能看到哪些宿主声明」，用于区分
 * 可桥接的模块顶层绑定与不可达的外层绑定。
 */
interface HostScope {
  readonly parent: HostScope | null;
  /** 函数作用域（`var` 提升目标）；模块作用域也算函数作用域。 */
  readonly isFunction: boolean;
  readonly names: Set<string>;
}

/** 一次遍历得到的宿主声明信息。 */
export interface HostScopeAnalysis {
  /** 模块顶层声明名。 */
  readonly topLevel: ReadonlySet<string>;
  /** 模块 `import` 的本地绑定名。 */
  readonly imported: ReadonlySet<string>;
  /** 整份源码里任意位置声明过的名字（含函数参数、块内声明）。 */
  readonly declared: ReadonlySet<string>;
  /**
   * 源码里引用到、但整份模块都没声明的名字（也就是最终落到全局的词法引用）。
   *
   * 产物在同一模块里注入的辅助变量会遮蔽同名的全局，所以命名时要一并避开。
   */
  readonly globalReferences: ReadonlySet<string>;
  /** 本次遍历发现的全部函数节点（源码顺序），供调用方推导编译候选。 */
  readonly functions: readonly FunctionLikeNode[];
  /** 源码中作为赋值 / 更新 / delete 目标出现的名字（与其余信息同一次遍历收集）。 */
  readonly written: ReadonlySet<string>;
  /**
   * 源码是否出现 eval / Function 引用或 with 语句。
   * 宿主代码里的直接 eval 可能改写模块绑定且无法静态追踪，据此保守关闭直连优化。
   */
  readonly hasDynamicCode: boolean;
  /** 目标所在位置确实可见的宿主绑定（不含模块顶层）。 */
  visibleAt(target: Node): ReadonlySet<string>;
}

/** 从当前作用域向上找到最近的函数作用域。 */
function functionScopeOf(scope: HostScope): HostScope {
  let current = scope;
  while (!current.isFunction && current.parent !== null) {
    current = current.parent;
  }
  return current;
}

/**
 * 单次遍历整个 AST，同时算出：顶层声明、全部声明、每个函数位置可见的绑定、
 * 以及全部函数节点列表。
 *
 * 合并成一次是因为三者需要同一套作用域信息：分别遍历时会各写一份「跳过位置
 * 字段」的递归，还容易对 `var` 提升、`for` 头部声明这类细节给出不一致的结论。
 * 名字先声明、后统一求并集，所以声明写在引用之后也能正确命中。
 *
 * 调用方无需再单独调用 {@link collectFunctions} 遍历 AST：本函数已在同一遍历
 * 中收集全部函数节点，并通过 {@link visibleAt} 提供每个函数位置的可见绑定。
 */
export function analyzeHostScopes(ast: ProgramNode): HostScopeAnalysis {
  const moduleScope: HostScope = {
    parent: null,
    isFunction: true,
    names: new Set(),
  };
  const declared = new Set<string>();
  const imported = new Set<string>();
  const referenced = new Set<string>();
  /** 函数节点 → 其定义所在的作用域链，供 visibleAt 查询。 */
  const chainByNode = new Map<Node, HostScope>();
  const visibleCache = new Map<HostScope, Set<string>>();
  /** 本次遍历发现的全部函数节点（按遇到顺序，后续按 start 排序）。 */
  const allFunctions: FunctionLikeNode[] = [];
  /** 作为赋值 / 更新 / delete 目标出现的名字，供自引用名能否走轻量桥接判定。 */
  const written = new Set<string>();
  let hasDynamicCode = false;

  const markWritten = (value: unknown): void => {
    const node = asNode(value);
    if (!node) return;
    const names = new Set<string>();
    collectBindingNames(node, names);
    for (const name of names) written.add(name);
  };

  /** 在既有遍历里顺带记录写入目标，不再为这一判定单独走一遍整棵树。 */
  const markWrittenTargets = (node: Node): void => {
    switch (node.type) {
      case "AssignmentExpression":
      case "ForInStatement":
      case "ForOfStatement":
        markWritten(field(node, "left"));
        break;
      case "UpdateExpression":
        markWritten(field(node, "argument"));
        break;
      case "UnaryExpression":
        if (field(node, "operator") === "delete") {
          markWritten(field(node, "argument"));
        }
        break;
    }
  };

  const addPattern = (
    value: unknown,
    scope: HostScope,
    record?: Set<string>,
  ): void => {
    const node = asNode(value);
    if (!node) return;
    const names = new Set<string>();
    collectBindingNames(node, names);
    for (const name of names) {
      scope.names.add(name);
      declared.add(name);
      record?.add(name);
    }
  };

  const blockScope = (parent: HostScope): HostScope => ({
    parent,
    isFunction: false,
    names: new Set(),
  });

  const visitFunction = (node: FunctionLikeNode, scope: HostScope): void => {
    // 记录函数节点，供调用方推导编译候选（省去单独调用 collectFunctions 遍历 AST）。
    allFunctions.push(node);
    // 记录该函数定义所在的作用域链，供 visibleAt 查询。
    chainByNode.set(node, scope);
    const inner: HostScope = {
      parent: scope,
      isFunction: true,
      names: new Set(),
    };
    if (node.type === "FunctionExpression")
      addPattern(field(node, "id"), inner);
    const params = field(node, "params");
    if (Array.isArray(params)) {
      for (const param of params) {
        addPattern(param, inner);
        // 参数默认值里可能有嵌套函数，它们的作用域在这层之内。
        const p = asNode(param);
        if (p) visitChildren(p, inner);
      }
    }
    const body = asNode(field(node, "body"));
    if (body) visit(body, inner);
  };

  const visitChildren = (node: Node, scope: HostScope): void => {
    for (const child of childNodes(node)) visit(child, scope);
  };

  const visit = (node: Node, scope: HostScope): void => {
    markWrittenTargets(node);
    if (node.type === "WithStatement") hasDynamicCode = true;
    switch (node.type) {
      case "FunctionDeclaration": {
        addPattern(field(node, "id"), scope);
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        visitFunction(node as FunctionLikeNode, scope);
        return;
      }
      case "VariableDeclaration": {
        // `var` 提升到最近的函数作用域；`let` / `const` 留在当前块。
        const isVar = String(field(node, "kind")) === "var";
        const owner = isVar ? functionScopeOf(scope) : scope;
        const declarations = field(node, "declarations");
        if (Array.isArray(declarations)) {
          for (const decl of declarations) {
            const d = asNode(decl);
            if (d) addPattern(field(d, "id"), owner);
          }
        }
        visitChildren(node, scope);
        return;
      }
      case "ImportDeclaration": {
        const specifiers = field(node, "specifiers");
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            const s = asNode(spec);
            if (s) addPattern(field(s, "local"), scope, imported);
          }
        }
        return;
      }
      case "ClassDeclaration": {
        addPattern(field(node, "id"), scope);
        visitChildren(node, scope);
        return;
      }
      case "ClassExpression": {
        // 类名只在类体内可见。
        const inner = blockScope(scope);
        addPattern(field(node, "id"), inner);
        visitChildren(node, inner);
        return;
      }
      case "CatchClause": {
        const inner = blockScope(scope);
        addPattern(field(node, "param"), inner);
        const body = asNode(field(node, "body"));
        if (body) visit(body, inner);
        return;
      }
      case "BlockStatement": {
        visitChildren(node, blockScope(scope));
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        // 头部声明只属于循环自己的作用域，循环之后不可见。
        const head = asNode(
          field(node, node.type === "ForStatement" ? "init" : "left"),
        );
        const inner =
          head !== undefined && head.type === "VariableDeclaration"
            ? blockScope(scope)
            : scope;
        visitChildren(node, inner);
        return;
      }
      case "SwitchStatement": {
        // 所有 case 共用 switch 自己的块级作用域：`case 1: let x` 在 `case 2:`
        // 里也可见（分支穿透共享一个作用域），但 switch 之后不可见。
        visitChildren(node, blockScope(scope));
        return;
      }
      case "StaticBlock": {
        // 类静态块的 `var` 不会提升到外层函数，它有自己的 var 作用域。
        const inner: HostScope = {
          parent: scope,
          isFunction: true,
          names: new Set(),
        };
        visitChildren(node, inner);
        return;
      }
      case "Identifier": {
        // 绑定位置的标识符也会走到这里，但它的名字已经进了 declared，
        // 求 globalReferences 时会被差掉，所以不必单独记节点。
        const identifier = String(field(node, "name"));
        if (identifier === "eval" || identifier === "Function") {
          hasDynamicCode = true;
        }
        referenced.add(identifier);
        return;
      }
      default:
        visitChildren(node, scope);
    }
  };

  const visibleFrom = (scope: HostScope | null): Set<string> => {
    // 模块作用域走 accessor 桥接，不算「不可达的宿主绑定」。
    if (scope === null || scope.parent === null) return new Set();
    const cached = visibleCache.get(scope);
    if (cached) return cached;
    const names = new Set(scope.names);
    for (const name of visibleFrom(scope.parent)) names.add(name);
    visibleCache.set(scope, names);
    return names;
  };

  visit(ast, moduleScope);

  // 先声明后引用都能命中：声明集合在这里才最终确定。
  const globalReferences = new Set<string>();
  for (const name of referenced) {
    if (!declared.has(name)) globalReferences.add(name);
  }

  return {
    topLevel: moduleScope.names,
    imported,
    declared,
    globalReferences,
    functions: allFunctions.sort((a, b) => a.start - b.start),
    written,
    hasDynamicCode,
    visibleAt(target: Node) {
      return visibleFrom(chainByNode.get(target) ?? null);
    },
  };
}
