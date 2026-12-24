/**
 * 类降级：类定义、成员定义、私有品牌检查、静态初始化。
 *
 * 类的求值顺序被规范钉得很死（heritage → 构造器 → 原型方法 → 静态元素），
 * 这里的每一段 emit 序列都对应规范里的一步。
 */

import type { ClassInfo, StaticInit } from "../../analysis/scope.js";
import type { BindingId } from "../../analysis/binding.js";
import { NO_NAME } from "../../bytecode/container.js";
import { asNode, field, type Node } from "../../frontend/parser/ast-types.js";
import { isAnonymousFunctionLike } from "./helpers.js";
import { ExpressionBuilder } from "./expressions.js";

export abstract class ClassBuilder extends ExpressionBuilder {
  /**
   * 若当前函数是某个类的私有访问器（#x 的 getter/setter），返回其 isStatic 标志；
   * 否则返回 undefined。用于在函数体入口注入品牌校验。
   */
  privateAccessorStaticFlag(): boolean | undefined {
    const info = this.analyzed.classInfo;

    if (!info) return undefined;
    for (const priv of info.privates) {
      if (priv.kind !== "accessor") continue;
      if (
        priv.getFnId === this.analyzed.id ||
        priv.setFnId === this.analyzed.id
      ) {
        return priv.isStatic === true;
      }
    }
    return undefined;
  }

  /** 解析 #name：沿词法类链查找（嵌套函数 / 嵌套类可访问外层私有名）。 */
  override resolvePriv(name: string): ClassInfo["privates"][number] {
    let info = this.analyzed.classInfo;
    let depth = 0;
    while (info) {
      const p = info.privates.find((pp) => pp.name === name);
      if (p) return depth === 0 ? p : { ...p, fromOuter: true };
      info = info.parent;
      depth++;
    }
    throw new Error(`IR build error: unknown private #${name}`);
  }

  /** 私有方法在原型 / 类句柄上的 mangled 键（编译器层隐私，非运行时强制）。 */
  override privMethodKey(privId: number): string {
    return `__bvP${privId}`;
  }

  override compileClass(node: Node, binding?: BindingId, depth = 0): void {
    const info = this.analyzed.classByNode.get(node);
    if (!info) throw new Error("IR build error: missing class info");
    // 类体内（静态块 / 静态字段 / 计算键）需要本类的私有名上下文。
    const prevClassInfo = this.analyzed.classInfo;
    // 推断名属于本类，必须在入口取走：heritage / 计算键 / 方法体里还可能
    // 出现其它匿名类表达式，留给它们就会把名字错配给内层类。
    const inferredName = this.classNameInfer;
    this.classNameInfer = undefined;
    this.analyzed.classInfo = info;
    try {
      this.compileClassBody(node, info, binding, depth, inferredName);
    } finally {
      this.analyzed.classInfo = prevClassInfo;
    }
  }

  compileClassBody(
    node: Node,
    info: ClassInfo,
    binding: BindingId | undefined,
    depth: number,
    inferredName: string | undefined,
  ): void {
    const superNode = info.superClass;
    const hasSuper = superNode !== undefined;

    // 命名类的内部类名绑定在整段类定义求值期间未初始化：heritage 里读取它
    // （如 `class x extends x {}`）必须抛 ReferenceError，闭包也只会在初始化后
    // 才读到类句柄。初始化在建类句柄之后由 init-binding 完成。
    if (info.classNameBinding !== undefined) {
      this.emit({ op: "mark-tdz", binding: info.classNameBinding });
    }

    // 1. 先求值父构造（若有），存入临时槽，供创建原型与静态继承复用。
    let superTemp: BindingId | undefined;
    if (hasSuper) {
      this.compileExpression(superNode!);
      superTemp = this.newTemp();
      this.emit({ op: "store-local", binding: superTemp });
      // IsConstructor 检查必须早于访问 `superclass.prototype`（规范步骤 5.f），
      // 否则被投毒的 prototype getter 会先于 TypeError 被触发。
      this.emit({ op: "load-local", binding: superTemp });
      this.emit({ op: "check-constructor" });
    }

    // 1b. 计算成员名（`[k]`）按声明序求值，存入类定义作用域的临时绑定
    // （实例字段初始化在构造器中经 up-scope 读取这些绑定）。
    for (const computed of info.computedKeys) {
      // 计算属性名在类定义时立即做 ToPropertyKey（规范在 ClassElementName
      // 求值阶段完成），保证 @@toPrimitive 抛错不会被推迟到实例化时。
      this.compileExpression(computed.key);
      this.emit({ op: "to-property-key" });
      this.storeBinding(computed.binding, 0, true);
    }

    // 2. 创建原型对象：派生类用 Object.create(父.prototype)，基类用字面量对象。
    if (hasSuper) {
      this.emit({ op: "load-global", name: "Object" });
      this.emit({ op: "dup" });
      this.emit({ op: "push-const", value: "create" });
      this.emit({ op: "get-property" });
      // `extends null` 时父原型为 null，需用 Object.create(null)；否则取
      // 父构造的 prototype。用分支在运行时区分，避免对 null 取 `.prototype`。
      const nullProtoBlock = this.newBlock();
      const nonNullProtoBlock = this.newBlock();
      const afterProtoBlock = this.newBlock();
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "push-const", value: null });
      this.emit({ op: "binary", operator: "===" });
      this.terminate({
        op: "branch",
        then: nullProtoBlock.id,
        else: nonNullProtoBlock.id,
      });

      this.start(nullProtoBlock.id);
      this.emit({ op: "push-const", value: null });
      this.terminate({ op: "jump", target: afterProtoBlock.id });

      this.start(nonNullProtoBlock.id);
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "push-const", value: "prototype" });
      this.emit({ op: "get-property" });
      this.terminate({ op: "jump", target: afterProtoBlock.id });

      this.start(afterProtoBlock.id);
      this.emit({ op: "call", argc: 1 });
    } else {
      this.emit({ op: "new-object" });
    }
    const protoTemp = this.newTemp();
    this.emit({ op: "store-local", binding: protoTemp });

    // 3. superProto = 原型的上级（实例方法的 super 目标）。
    this.emit({ op: "load-local", binding: protoTemp });
    this.emit({ op: "get-proto" });
    const superProtoTemp = this.newTemp();
    this.emit({ op: "store-local", binding: superProtoTemp });

    // 3b. 预先定义原型上的 constructor 占位（不可枚举），确保随后按声明序定义
    // 实例方法时 constructor 仍是最先创建的属性，与原生 class 的属性顺序一致。
    this.emitConstructorPlaceholder(protoTemp);

    // 4. 实例方法：home = superProto，挂到原型上。
    for (const method of info.methods) {
      const computedKey =
        method.computedIndex !== undefined
          ? info.computedKeys[method.computedIndex]!.binding
          : undefined;
      this.emitDefineClassMethod(
        protoTemp,
        () => this.emitKeyName(info, method.name, method.computedIndex),
        () => {
          this.emit({ op: "load-local", binding: superProtoTemp });
          if (computedKey !== undefined) {
            this.emit({
              op: "make-method",
              function: method.id,
              nameKey: computedKey,
            });
          } else {
            this.emit({ op: "make-method", function: method.id });
          }
          // 方法句柄品牌：实例方法取声明类原型，用于私有品牌检查。
          this.emit({ op: "load-local", binding: protoTemp });
          this.emit({ op: "set-handle-brand" });
        },
      );
    }

    // 4b. 实例访问器（get/set）：经 Object.defineProperty 安装到原型，
    // 值为宿主可调用闭包（MAKE_CLOSURE），宿主原生属性访问即可触发。
    for (const accessor of info.accessors) {
      if (accessor.static) continue;
      this.emitAccessor(
        protoTemp,
        accessor.name,
        accessor.kind,
        accessor.id,
        accessor.computedIndex !== undefined
          ? info.computedKeys[accessor.computedIndex]!.binding
          : undefined,
        superProtoTemp,
        protoTemp,
      );
    }

    // 4c. 实例私有方法：以 mangled 键挂到原型（this.#m() 经原型链查找）。
    for (const priv of info.privates) {
      if (priv.kind !== "method" || priv.isStatic) continue;
      this.emitDefineClassMethod(
        protoTemp,
        () => {
          this.emit({
            op: "push-const",
            value: this.privMethodKey(priv.privId),
          });
        },
        () => {
          this.emit({ op: "load-local", binding: superProtoTemp });
          this.emit({ op: "make-method", function: priv.fnId! });
          // 方法句柄品牌：实例私有方法取声明类原型。
          this.emit({ op: "load-local", binding: protoTemp });
          this.emit({ op: "set-handle-brand" });
          // 私有方法名按 SetFunctionName 取 `#name`（mangled 键仅用于属性查找）。
          this.emitSetFunctionName(`#${priv.name}`);
        },
      );
    }

    // 4d. 实例私有访问器（get/set #x）：经 Object.defineProperty 安装到原型，
    // 值为宿主可调用闭包，宿主原生属性访问即可触发。
    for (const priv of info.privates) {
      if (priv.kind !== "accessor" || priv.isStatic) continue;
      const key = this.privMethodKey(priv.privId);
      if (priv.getFnId !== undefined)
        this.emitAccessor(
          protoTemp,
          key,
          "get",
          priv.getFnId,
          undefined,
          superProtoTemp,
          protoTemp,
        );
      if (priv.setFnId !== undefined)
        this.emitAccessor(
          protoTemp,
          key,
          "set",
          priv.setFnId,
          undefined,
          superProtoTemp,
          protoTemp,
        );
    }

    // 5. 生成类句柄（派生类额外传入父构造以建立静态继承）。
    this.emit({ op: "load-local", binding: protoTemp });
    if (hasSuper) {
      this.emit({ op: "load-local", binding: superTemp! });
      this.emit({ op: "make-derived-class", ctor: info.ctor ?? NO_NAME });
    } else {
      this.emit({ op: "make-class", ctor: info.ctor ?? NO_NAME });
    }
    const classTemp = this.newTemp();
    this.emit({ op: "store-local", binding: classTemp });

    // 类的 name：命名类用类名，匿名类用 NamedEvaluation 推断出的名字，都没有
    // 则为空串。必须在静态元素求值之前设置：静态字段初始化器里的 `this.name`
    // 已经能看到推断名（`var C = class { static f = this.name }`）。
    {
      const idNode = asNode(field(node, "id"));
      const className =
        idNode && typeof field(idNode, "name") === "string"
          ? String(field(idNode, "name"))
          : (inferredName ?? "");
      this.emit({ op: "load-local", binding: classTemp });
      this.emitSetFunctionName(className);
      this.emit({ op: "pop" });
    }

    // 命名类：把类句柄写入类作用域的内部类名绑定（方法 / 静态块读取类名），
    // 并标记为不可变（类体内再次赋值抛 TypeError）。
    if (info.classNameBinding !== undefined) {
      this.emit({ op: "load-local", binding: classTemp });
      this.storeBinding(info.classNameBinding, 0, true);
      this.emit({ op: "mark-const", binding: info.classNameBinding });
    }

    // 类声明：把类句柄写入外部绑定，供类名在类外引用。
    if (binding !== undefined) {
      this.emit({ op: "load-local", binding: classTemp });
      this.storeBinding(binding, depth, true);
    }

    // 6. 静态方法：home = 类句柄的上级（静态 super 目标）。
    this.emit({ op: "load-local", binding: classTemp });
    this.emit({ op: "get-proto" });
    const staticHomeTemp = this.newTemp();
    this.emit({ op: "store-local", binding: staticHomeTemp });
    for (const method of info.staticMethods) {
      const computedKey =
        method.computedIndex !== undefined
          ? info.computedKeys[method.computedIndex]!.binding
          : undefined;
      this.emitDefineClassMethod(
        classTemp,
        () => this.emitKeyName(info, method.name, method.computedIndex),
        () => {
          this.emit({ op: "load-local", binding: staticHomeTemp });
          if (computedKey !== undefined) {
            this.emit({
              op: "make-method",
              function: method.id,
              nameKey: computedKey,
            });
          } else {
            this.emit({ op: "make-method", function: method.id });
          }
          // 静态方法品牌为类句柄。
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "set-handle-brand" });
        },
      );
    }

    // 6b. 静态访问器：经 defineProperty 安装到类句柄（home = 类句柄的上级）。
    for (const accessor of info.accessors) {
      if (!accessor.static) continue;
      this.emitAccessor(
        classTemp,
        accessor.name,
        accessor.kind,
        accessor.id,
        accessor.computedIndex !== undefined
          ? info.computedKeys[accessor.computedIndex]!.binding
          : undefined,
        staticHomeTemp,
        classTemp,
      );
    }

    // 7. 静态初始化（类定义时按声明序执行）：静态字段求值挂到类句柄，
    // 私有静态字段写入模块级私有槽，静态块调用其独立函数。
    // 静态字段初始化器中的 this 应绑定到类句柄；先保存原 this，循环结束后恢复，
    // 避免影响类声明之后的 this 读取。
    const hasThisBinding = this.analyzed.thisBinding !== undefined;
    if (hasThisBinding) {
      const savedThis = this.newTemp();
      this.emit({ op: "load-this" });
      this.emit({ op: "store-local", binding: savedThis });
      for (const init of info.staticInits) {
        // 静态字段初始化器的 this 是类（含私有静态字段）：set-priv-static 的
        // 不可扩展检查需要拿到类对象，初始化器里 Object.preventExtensions(C)
        // 之后写私有字段必须抛 TypeError。
        if (init.type === "field") {
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "store-local", binding: this.analyzed.thisBinding! });
        }
        this.compileStaticInit(init, info, classTemp);
      }
      this.emit({ op: "load-local", binding: savedThis });
      this.emit({ op: "store-local", binding: this.analyzed.thisBinding! });
    } else {
      for (const init of info.staticInits)
        this.compileStaticInit(init, info, classTemp);
    }

    // 7b. 静态私有方法：以 mangled 键挂到类句柄（C.#m() 经类句柄查找）。
    for (const priv of info.privates) {
      if (priv.kind !== "method" || !priv.isStatic) continue;
      this.emitDefineClassMethod(
        classTemp,
        () => {
          this.emit({
            op: "push-const",
            value: this.privMethodKey(priv.privId),
          });
        },
        () => {
          this.emit({ op: "load-local", binding: staticHomeTemp });
          this.emit({ op: "make-method", function: priv.fnId! });
          // 静态私有方法品牌为类句柄。
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "set-handle-brand" });
          this.emitSetFunctionName(`#${priv.name}`);
        },
      );
    }

    // 7d. 静态私有访问器：经 Object.defineProperty 安装到类句柄。
    for (const priv of info.privates) {
      if (priv.kind !== "accessor" || !priv.isStatic) continue;
      const key = this.privMethodKey(priv.privId);
      if (priv.getFnId !== undefined)
        this.emitAccessor(
          classTemp,
          key,
          "get",
          priv.getFnId,
          undefined,
          staticHomeTemp,
          classTemp,
        );
      if (priv.setFnId !== undefined)
        this.emitAccessor(
          classTemp,
          key,
          "set",
          priv.setFnId,
          undefined,
          staticHomeTemp,
          classTemp,
        );
    }

    // 类句柄作为表达式结果留在栈顶。
    this.emit({ op: "load-local", binding: classTemp });
  }

  /**
   * 私有成员品牌检查：接收者必须携带声明该私有成员的类的品牌。
   * `isStatic` 决定期望品牌是类句柄（静态）还是原型（实例）。
   * 栈约定：进入时栈顶为接收者，检查后接收者仍留在栈顶。
   */
  override emitPrivateBrandCheck(
    isStatic: boolean | undefined,
    fromOuter = false,
  ): void {
    const objTemp = this.newTemp();
    this.emit({ op: "store-local", binding: objTemp }); // 暂存接收者
    // 外层类的私有名：当前帧品牌属于嵌套类，无法用于校验；改用 mangled 键查找。
    if (!fromOuter) {
      this.emit({ op: "load-local", binding: objTemp });
      // 私有品牌检查：接收者必须已附加正确品牌（实例为原型 / 静态为类句柄）。
      this.emit({ op: "brand-check", static: isStatic === true });
    }
    this.emit({ op: "load-local", binding: objTemp }); // 恢复接收者
  }

  /**
   * 在目标对象上安装类方法：原生 class 方法不可枚举、可写、可配置。
   *
   * 先求值键与方法值（保持声明顺序），再用 defineProperty 安装；
   * 直接用 set-property 会创建可枚举属性，与原生 class 语义不符。
   */
  emitDefineClassMethod(
    target: BindingId,
    emitKey: () => void,
    emitValue: () => void,
  ): void {
    emitKey();
    const keyTemp = this.newTemp();
    this.emit({ op: "store-local", binding: keyTemp });

    emitValue();
    const valueTemp = this.newTemp();
    this.emit({ op: "store-local", binding: valueTemp });

    const desc = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    const fields: Array<[string, boolean | BindingId]> = [
      ["value", valueTemp],
      ["writable", true],
      ["enumerable", false],
      ["configurable", true],
    ];
    for (const [name, value] of fields) {
      this.emit({ op: "load-local", binding: desc });
      this.emit({ op: "push-const", value: name });
      if (typeof value === "boolean") this.emit({ op: "push-const", value });
      else this.emit({ op: "load-local", binding: value });
      this.emit({ op: "set-property" });
    }

    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    this.emit({ op: "load-local", binding: keyTemp });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /**
   * 在目标对象上安装访问器（get/set）。
   *
   * 访问器函数经 MAKE_CLOSURE 生成宿主可调用闭包，宿主原生属性访问
   * （obj.x / obj.x = v）即可触发；this 绑定到接收者。栈约定：不残留。
   */
  emitAccessor(
    target: BindingId,
    name: string,
    kind: "get" | "set",
    fnId: number,
    keyBinding?: BindingId,
    home?: BindingId,
    brandBinding?: BindingId,
  ): void {
    const desc = this.newTemp();
    // 构造描述符 { kind: closure, enumerable: false, configurable: true }。
    // 与原生 class 一致：原型上的访问器不可枚举（对象字面量访问器才可枚举，
    // 由 compileObject 单独处理）。
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: kind });
    let accessorNamed = false;
    if (home !== undefined) {
      // 访问器需要 home（父原型/父类）以支持 super。
      this.emit({ op: "load-local", binding: home });
      if (keyBinding !== undefined) {
        // 计算键访问器创建时直接带 `get `/`set ` 名称。
        this.emit({
          op: "make-method",
          function: fnId,
          nameKey: keyBinding,
          namePrefix: kind,
        });
        accessorNamed = true;
      } else {
        this.emit({ op: "make-accessor", function: fnId });
      }
    } else {
      this.emit({ op: "make-closure", function: fnId });
    }
    // 访问器函数句柄品牌。
    if (brandBinding !== undefined) {
      this.emit({ op: "load-local", binding: brandBinding });
      this.emit({ op: "set-handle-brand" });
    }
    // 非命名创建路径按运行时键推导 `get `/`set ` 名称。
    if (keyBinding !== undefined && !accessorNamed) {
      this.emitSetFunctionNameFromKey(keyBinding, kind);
    }
    this.emit({ op: "set-property" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "enumerable" });
    this.emit({ op: "push-const", value: false });
    this.emit({ op: "set-property" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "push-const", value: "configurable" });
    this.emit({ op: "push-const", value: true });
    this.emit({ op: "set-property" });
    // Object.defineProperty(target, name, desc)
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    if (keyBinding !== undefined) this.loadBinding(keyBinding, 0);
    else this.emit({ op: "push-const", value: name });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /**
   * 在类原型上预先定义不可枚举的 constructor 占位（value=undefined）。
   *
   * 原生 class 的 `prototype.constructor` 总是最先创建的属性；本实现先建原型
   * 再逐个定义方法，若等 make-class 最后写入 constructor 会排到方法之后。
   * 预置占位可固定属性顺序，随后 buildClassFunction 会以真实类句柄覆盖它。
   */
  emitConstructorPlaceholder(target: BindingId): void {
    const desc = this.newTemp();
    this.emit({ op: "new-object" });
    this.emit({ op: "store-local", binding: desc });
    const fields: Array<[string, boolean | undefined]> = [
      ["value", undefined],
      ["enumerable", false],
      ["configurable", true],
      ["writable", true],
    ];
    for (const [name, value] of fields) {
      this.emit({ op: "load-local", binding: desc });
      this.emit({ op: "push-const", value: name });
      if (value === undefined) this.emit({ op: "push-undefined" });
      else this.emit({ op: "push-const", value });
      this.emit({ op: "set-property" });
    }
    this.emit({ op: "load-global", name: "Object" });
    this.emit({ op: "dup" });
    this.emit({ op: "push-const", value: "defineProperty" });
    this.emit({ op: "get-property" });
    this.emit({ op: "load-local", binding: target });
    this.emit({ op: "push-const", value: "constructor" });
    this.emit({ op: "load-local", binding: desc });
    this.emit({ op: "call", argc: 3 });
    this.emit({ op: "pop" });
  }

  /** 编译一个静态初始化项（字段或静态块），在 this 已绑定到类句柄的前提下求值。 */
  compileStaticInit(
    init: StaticInit,
    info: ClassInfo,
    classTemp: BindingId,
  ): void {
    if (init.type === "field") {
      if (init.fnId !== undefined) {
        // 以类句柄为 this 调用初始化函数：静态字段里的 this 就是类本身。
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "make-method", function: init.fnId });
        this.emit({ op: "push-undefined" });
        this.emit({ op: "call", argc: 1 });
        if (init.privId !== undefined) {
          if (isAnonymousFunctionLike(init.value)) {
            this.emitSetFunctionName(`#${init.name}`);
          }
          const valueTemp = this.newTemp();
          this.emit({ op: "store-local", binding: valueTemp });
          this.emit({ op: "load-local", binding: classTemp });
          this.emit({ op: "load-local", binding: valueTemp });
          this.emit({ op: "init-priv-static", priv: init.privId });
          return;
        }
        if (
          init.computedIndex === undefined &&
          isAnonymousFunctionLike(init.value)
        ) {
          this.emitSetFunctionName(init.name);
        }
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        this.emit({ op: "load-local", binding: classTemp });
        this.emitKeyName(info, init.name, init.computedIndex);
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "define-field" });
        return;
      }
      if (init.privId !== undefined) {
        // 静态私有字段：求值后写入模块级槽。
        if (init.value) this.compileExpression(init.value);
        else this.emit({ op: "push-undefined" });
        if (isAnonymousFunctionLike(init.value)) {
          this.emitSetFunctionName(`#${init.name}`);
        }
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        // 初始化表达式里可能已经 preventExtensions(类)：PrivateFieldAdd 必须抛。
        this.emit({ op: "load-local", binding: classTemp });
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "init-priv-static", priv: init.privId });
        return;
      }
      this.emit({ op: "load-local", binding: classTemp });
      this.emitKeyName(info, init.name, init.computedIndex);
      if (init.value) this.compileExpression(init.value);
      else this.emit({ op: "push-undefined" });
      // 静态字段的匿名函数按字段名推断 name（公共字段）。
      if (
        init.computedIndex === undefined &&
        isAnonymousFunctionLike(init.value)
      ) {
        this.emitSetFunctionName(init.name);
      }
      // 静态字段用 CreateDataPropertyOrThrow 语义定义（不触发 setter，
      // 且定义 prototype 等不可重定义属性时必须抛 TypeError）。
      this.emit({ op: "define-field" });
    } else {
      // 静态块：以类句柄为 home 创建方法并调用（持有本类私有名上下文）。
      this.emit({ op: "load-local", binding: classTemp });
      this.emit({ op: "load-local", binding: classTemp });
      this.emit({ op: "make-method", function: init.fnId });
      this.emit({ op: "push-undefined" });
      this.emit({ op: "call", argc: 1 });
      this.emit({ op: "pop" });
    }
  }
}
