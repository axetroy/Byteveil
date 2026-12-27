/**
 * 参数模式与循环目标的降级：默认值、rest、解构、for-in/of 的每轮绑定。
 *
 * 这类逻辑都要「先求值再写入」——解构到临时槽后按顺序 init/store，
 * 与表达式降级共用同一套发射原语。
 */

import type { ParamPattern } from "../../analysis/scope.js";
import type { BindingId } from "../../analysis/binding.js";
import { asNode, field, type Node } from "../../frontend/parser/ast-types.js";
import { isAnonymousFunctionLike } from "./helpers.js";
import { BuilderBase } from "./base.js";

export abstract class PatternBuilder extends BuilderBase {
  // —— 参数初始化（默认 / rest / 解构）——
  compilePrologue(): void {
    const patterns = this.analyzed.paramPatterns;
    const temps = this.analyzed.paramTemps;
    const fixed = this.analyzed.fixedParamCount;

    // arguments 对象在参数初始化之前创建：默认参数初始化器可以引用它。
    if (
      this.analyzed.argumentsBinding !== undefined &&
      this.analyzed.bindings.get(this.analyzed.argumentsBinding)?.referenced ===
        true
    ) {
      this.emit({ op: "load-arguments" });
      this.emit({
        op: "store-local",
        binding: this.analyzed.argumentsBinding,
      });
    }

    for (let i = 0; i < patterns.length; i++) {
      const pattern = patterns[i]!;
      if (pattern.kind === "rest") {
        // rest：从固定参数之后收集实参为数组。
        this.emit({ op: "rest", start: fixed });
        this.initPattern(pattern.argument, true);
      } else {
        const temp = temps[i];
        if (temp === undefined) {
          throw new Error("IR build error: fixed parameter missing temp slot");
        }
        // 普通标识符形参已与实参临时槽合并：无需拷贝。
        if (pattern.kind === "identifier" && pattern.binding === temp) {
          continue;
        }
        this.emit({ op: "load-local", binding: temp });
        this.initPattern(pattern, true);
      }
    }

    // 词法 this / arguments：非箭头函数把帧的 this 与 arguments 存入隐藏绑定，
    // 供本函数及嵌套箭头函数经 up-scope 读取（跨 callSync 边界也正确）。
    // 派生类构造器在 super() 之前不写 @this：绑定保持未初始化，使任何 this
    // 读取（含嵌套箭头）都触发 TDZ ReferenceError，super() 之后才由调用点写入。
    // 未被引用的 @this/@arguments/@newTarget 不必初始化，直接省去 prologue 指令。
    if (this.analyzed.thisBinding !== undefined) {
      const referenced = (binding: BindingId | undefined): boolean =>
        binding !== undefined &&
        this.analyzed.bindings.get(binding)?.referenced === true;

      if (!this.analyzed.isDerivedConstructor) {
        if (referenced(this.analyzed.thisBinding)) {
          this.emit({ op: "load-this" });
          this.emit({ op: "store-local", binding: this.analyzed.thisBinding });
        }
        // 基类构造器：初始化实例品牌（私有成员访问凭此区分多次求值）。
        // 类子树内无私有名 / super / 动态计算键时，编译器已判定无需品牌。
        if (
          this.analyzed.classInfo?.ctor === this.analyzed.id &&
          this.analyzed.classInfo.noBrand !== true
        ) {
          this.emit({ op: "init-brand" });
        }
      }
      if (referenced(this.analyzed.newTargetBinding)) {
        this.emit({ op: "load-new-target" });
        this.emit({
          op: "store-local",
          binding: this.analyzed.newTargetBinding!,
        });
      }
    }
  }

  /** 栈顶为待初始化的值，按模式写入绑定（可能创建基本块）。 */
  /** 数组解构：在 IteratorStep 之前求值成员目标的引用（lref）。
   *  规范要求先求值 DestructuringAssignmentTarget，再取下一个迭代值；这样
   *  目标求值抛错时迭代器尚未前进，IteratorClose 的行为才能与原生一致。 */
  prepareMemberRef(pattern: ParamPattern | undefined): void {
    let target = pattern;
    if (target?.kind === "default") target = target.left;
    if (target?.kind === "rest") target = target.argument;
    if (target?.kind !== "member") return;
    const propNode = target.property;
    // 私有成员写回（#x）不能当普通属性处理，交由 initPattern 的品牌安全路径。
    if (propNode.type === "PrivateIdentifier") return;
    const objTemp = this.newTemp();
    const keyTemp = this.newTemp();
    const valueTemp = this.newTemp();
    this.compileExpression(asNode(field(target.object, "object"))!);
    this.emit({ op: "store-local", binding: objTemp });
    if (target.computed) {
      // 计算属性键只求值一次；ToPropertyKey 延后到 PutValue（set-property），
      // 这样对象的副作用顺序与规范一致。
      this.compileExpression(target.property);
    } else {
      this.emit({
        op: "push-const",
        value:
          target.property.type === "Identifier"
            ? String(field(target.property, "name"))
            : (field(target.property, "value") as never),
      });
    }
    this.emit({ op: "store-local", binding: keyTemp });
    this.preparedMemberRefs.set(target, { objTemp, keyTemp, valueTemp });
  }

  initPattern(pattern: ParamPattern, isDeclaration = false): void {
    switch (pattern.kind) {
      case "identifier":
        this.storeBinding(pattern.binding, pattern.depth ?? 0, isDeclaration);
        return;

      case "global":
        // 未绑定标识符：写全局对象。严格模式下必须先确认全局属性已存在，
        // 否则 PutValue 应抛 ReferenceError；解构目标需要消费栈顶值。
        if (this.analyzed.strict) {
          const value = this.newTemp();
          const throwBlock = this.newBlock();
          const assignBlock = this.newBlock();
          const endBlock = this.newBlock();
          this.emit({ op: "store-local", binding: value });
          // 与普通赋值一致，用 resolve-global 同时识别全局属性、入口函数与
          // 宿主桥接（runtime globals / 宿主词法绑定）。
          this.emit({ op: "resolve-global", name: pattern.name });
          this.terminate({
            op: "branch",
            then: assignBlock.id,
            else: throwBlock.id,
          });
          this.start(throwBlock.id);
          this.emit({ op: "load-global", name: "ReferenceError" });
          this.emit({
            op: "push-const",
            value: `cannot assign to unresolvable reference '${pattern.name}'`,
          });
          this.emit({ op: "construct", argc: 1 });
          this.terminate({ op: "throw" });
          this.start(assignBlock.id);
          this.emit({ op: "load-local", binding: value });
          this.emitWriteGlobal(pattern.name);
          this.emit({ op: "pop" });
          this.terminate({ op: "jump", target: endBlock.id });
          this.start(endBlock.id);
          return;
        }
        // emitWriteGlobal 保留赋值结果（赋值表达式语义），解构目标需要消费它。
        this.emitWriteGlobal(pattern.name);
        this.emit({ op: "pop" });
        return;

      case "const-write":
        this.emit({ op: "pop" });
        this.emitThrowExpression(
          `Assignment to constant variable '${pattern.name}'`,
        );
        return;

      case "member": {
        const prepared = this.preparedMemberRefs.get(pattern);
        if (prepared) {
          // 引用已在 IteratorStep 之前求值：此处只写入值并清理缓存。
          this.emit({ op: "store-local", binding: prepared.valueTemp });
          this.emit({ op: "load-local", binding: prepared.objTemp });
          this.emit({ op: "load-local", binding: prepared.keyTemp });
          this.emit({ op: "load-local", binding: prepared.valueTemp });
          this.emit({ op: "set-property" });
          this.preparedMemberRefs.delete(pattern);
          return;
        }
        // 解构目标 obj.#x：私有字段 / 方法 / 访问器必须按品牌安全写入，
        // 不能当普通属性处理（否则会用错误键静默写失败）。
        const propNode = pattern.property;
        if (propNode.type === "PrivateIdentifier") {
          const p = this.resolvePriv(String(field(propNode, "name")));
          const privValueTemp = this.newTemp();
          this.emit({ op: "store-local", binding: privValueTemp });
          this.compileExpression(asNode(field(pattern.object, "object"))!);
          if (p.kind === "accessor" || p.kind === "method") {
            const privKey = this.privMethodKey(p.privId);
            if (p.setFnId === undefined) {
              // 私有方法 / 只有 getter 的访问器不可写：PutValue 抛 TypeError。
              this.emit({ op: "pop" });
              this.emitThrowExpression(
                "Byteveil VM: cannot set private accessor without a setter",
              );
              // 抛错块不可达；丢弃其表达式结果以恢复净零栈效应。
              this.emit({ op: "pop" });
              return;
            }
            this.emitPrivateBrandCheck(p.isStatic, p.fromOuter);
            this.emit({ op: "push-const", value: privKey });
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-property" });
          } else if (p.kind === "static") {
            // 静态字段与接收者无关：丢弃接收者，直接写模块槽。
            this.emit({ op: "pop" });
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-priv-static", priv: p.privId });
          } else {
            this.emit({ op: "load-local", binding: privValueTemp });
            this.emit({ op: "set-priv", priv: p.privId, depth: p.depth ?? 0 });
          }
          return;
        }
        // 解构赋值目标 obj.x / obj[k]：先暂存待写入的值（消费栈顶），
        // 再求值对象与键，set-property 消费 [obj, key, value]，净效应 0。
        const valueTemp = this.newTemp();
        this.emit({ op: "store-local", binding: valueTemp });
        this.compileExpression(asNode(field(pattern.object, "object"))!);
        if (pattern.computed) this.compileExpression(pattern.property);
        else
          this.emit({
            op: "push-const",
            value:
              pattern.property.type === "Identifier"
                ? String(field(pattern.property, "name"))
                : (field(pattern.property, "value") as never),
          });
        this.emit({ op: "load-local", binding: valueTemp });
        this.emit({ op: "set-property" });
        return;
      }

      case "default": {
        // [v] → 若 v === undefined 则用默认值
        this.emit({ op: "dup" });
        this.emit({ op: "push-undefined" });
        this.emit({ op: "binary", operator: "===" });
        const defaultBlock = this.newBlock();
        const endBlock = this.newBlock();
        this.terminate({
          op: "branch",
          then: defaultBlock.id,
          else: endBlock.id,
        });
        this.start(defaultBlock.id);
        this.emit({ op: "pop" }); // 丢弃条件
        this.compileNamedExpression(
          pattern.defaultExpr,
          pattern.left.kind === "identifier" &&
            pattern.left.name !== undefined &&
            isAnonymousFunctionLike(pattern.defaultExpr)
            ? pattern.left.name
            : undefined,
        );
        this.terminate({ op: "jump", target: endBlock.id });
        this.start(endBlock.id);
        this.initPattern(pattern.left, isDeclaration);
        return;
      }

      case "rest":
        // rest 只能出现在末尾，其 argument 为标识符或模式
        this.initPattern(pattern.argument, isDeclaration);
        return;

      case "object": {
        const objTemp = this.newTemp();
        this.emit({ op: "store-local", binding: objTemp });
        // RequireObjectCoercible：若值为 null 或 undefined 则抛 TypeError。
        const throwBlock = this.newBlock();
        const continueBlock = this.newBlock();
        this.emit({ op: "load-local", binding: objTemp });
        this.emit({ op: "push-const", value: null });
        this.emit({ op: "binary", operator: "==" });
        this.terminate({
          op: "branch",
          then: throwBlock.id,
          else: continueBlock.id,
        });
        this.start(throwBlock.id);
        this.emit({ op: "load-global", name: "TypeError" });
        this.emit({
          op: "push-const",
          value: "Cannot destructure value as it is null or undefined",
        });
        this.emit({ op: "construct", argc: 1 });
        this.terminate({ op: "throw" });
        this.start(continueBlock.id);
        // 已消费属性键：静态键在编译期确定，计算键在求值时暂存，供 rest 时排除。
        const excludedKeys: { name?: string; binding?: BindingId }[] = [];
        for (const prop of pattern.properties) {
          if (prop.computed) {
            // 计算键必须先于源对象求值，与规范求值顺序一致。
            // 栈需保持 [obj, key] 供 GET_PROPERTY 使用，故将键暂存在临时槽。
            this.compileExpression(prop.key);
            this.emit({ op: "to-property-key" });
            const keyTemp = this.newTemp();
            this.emit({ op: "store-local", binding: keyTemp });
            if (pattern.rest) excludedKeys.push({ binding: keyTemp });
            this.prepareMemberRef(prop.value);
            this.emit({ op: "load-local", binding: objTemp });
            this.emit({ op: "load-local", binding: keyTemp });
            this.emit({ op: "get-property" });
          } else {
            // 对象解构的赋值目标引用先于取值求值；成员目标的键在 PutValue 时
            // 才做 ToPropertyKey，与规范求值顺序一致。
            this.prepareMemberRef(prop.value);
            this.emit({ op: "load-local", binding: objTemp });
            const key = prop.key;
            const name =
              key.type === "Identifier"
                ? String(field(key, "name"))
                : (field(key, "value") as string);
            // 非计算键直接用 GET_PROPERTY_CONST，省掉每个属性的键临时槽与
            // PUSH_CONST / STORE_LOCAL / LOAD_LOCAL 往返。
            this.emit({ op: "get-property-const", key: name });
            // 排除集合按字符串比较：数字字面量键（`{0: x, ...r}`）要转成 "0"，
            // 否则与 [[OwnPropertyKeys]] 给出的字符串键对不上。
            if (pattern.rest) excludedKeys.push({ name: String(name) });
          }
          this.initPattern(prop.value, isDeclaration);
        }
        // 对象 rest：CopyDataProperties(target, source, excludedNames)。
        // 必须先 [[OwnPropertyKeys]] 再按顺序对「未被排除」的键取
        // [[GetOwnProperty]]：用 Object.assign 再 delete 会对排除键也调用
        // gopd / Get（Proxy 陷阱次数与顺序都不符合规范）。
        if (pattern.rest) {
          const restTemp = this.newTemp();
          this.emit({ op: "load-local", binding: objTemp });
          for (const key of excludedKeys) {
            if (key.binding !== undefined) {
              this.emit({ op: "load-local", binding: key.binding });
            } else {
              this.emit({ op: "push-const", value: key.name! });
            }
          }
          this.emit({ op: "copy-data-excluded", count: excludedKeys.length });
          this.emit({ op: "store-local", binding: restTemp });
          this.emit({ op: "load-local", binding: restTemp });
          this.initPattern(pattern.rest, isDeclaration);
        }
        return;
      }

      case "array": {
        const arrTemp = this.newTemp();
        this.emit({ op: "store-local", binding: arrTemp });
        // GetIterator：调用 arr[Symbol.iterator]()，若抛错则传播，不需要 IteratorClose。
        const iterTemp = this.newTemp();
        this.emit({ op: "load-local", binding: arrTemp });
        this.emit({ op: "get-iterator" });
        this.emit({ op: "store-local", binding: iterTemp });
        // 迭代器尚未推进时 done 为 false：目标求值抛错仍需 IteratorClose。
        const doneTemp = this.newTemp();
        this.emit({ op: "push-const", value: false });
        this.emit({ op: "store-local", binding: doneTemp });
        // 为 abrupt completion 设置 IteratorClose 处理器。注意受保护区域必须
        // 从成功取得迭代器之后开始：GetIterator 本身抛错时没有可关闭的迭代器。
        const closeHandlerBlock = this.newBlock();
        this.markFinallyHandler(closeHandlerBlock.id);
        const endBlock = this.newBlock();
        const protectedBlock = this.newBlock();
        const prevHandler = this.current.handler;
        this.terminate({ op: "jump", target: protectedBlock.id });
        this.start(protectedBlock.id);
        this.setHandler(this.current, closeHandlerBlock.id);
        // done 在 IteratorStep 时读取一次并缓存：闭包检查不能再触发 done getter，
        // 也保证嵌套解构抛错时能判断迭代器是否已耗尽（已耗尽不调用 return）。
        pattern.elements.forEach((element) => {
          // 先求值元素的成员目标引用（若有），再调用 next()：规范顺序要求
          // DestructuringAssignmentTarget 的求值早于 IteratorStep。
          this.prepareMemberRef(element ?? undefined);
          // IteratorStep：调用 iter.next()
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-step" });
          const resultTemp = this.newTemp();
          this.emit({ op: "store-local", binding: resultTemp });
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "push-const", value: "done" });
          this.emit({ op: "get-property" });
          this.emit({ op: "store-local", binding: doneTemp });
          if (element?.kind === "rest") {
            // rest：收集剩余元素到数组
            const restArrTemp = this.newTemp();
            this.emit({ op: "new-array", length: 0 });
            this.emit({ op: "store-local", binding: restArrTemp });
            const loopBlock = this.newBlock();
            const loopBodyBlock = this.newBlock();
            const endLoopBlock = this.newBlock();
            this.terminate({ op: "jump", target: loopBlock.id });
            this.start(loopBlock.id);
            this.emit({ op: "load-local", binding: doneTemp });
            this.terminate({
              op: "branch",
              then: endLoopBlock.id,
              else: loopBodyBlock.id,
            });
            this.start(loopBodyBlock.id);
            // restArr[restArr.length] = result.value
            this.emit({ op: "load-local", binding: restArrTemp });
            this.emit({ op: "dup" });
            this.emit({ op: "push-const", value: "length" });
            this.emit({ op: "get-property" });
            this.emit({ op: "load-local", binding: resultTemp });
            this.emit({ op: "push-const", value: "value" });
            this.emit({ op: "get-property" });
            this.emit({ op: "set-property" });
            // result = iter.next()，并同步缓存 done
            this.emit({ op: "load-local", binding: iterTemp });
            this.emit({ op: "iterator-step" });
            this.emit({ op: "store-local", binding: resultTemp });
            this.emit({ op: "load-local", binding: resultTemp });
            this.emit({ op: "push-const", value: "done" });
            this.emit({ op: "get-property" });
            this.emit({ op: "store-local", binding: doneTemp });
            this.terminate({ op: "jump", target: loopBlock.id });
            this.start(endLoopBlock.id);
            this.emit({ op: "load-local", binding: restArrTemp });
            this.initPattern(element.argument, isDeclaration);
            return;
          }
          // 非 rest：根据缓存的 done 决定值
          this.emit({ op: "load-local", binding: doneTemp });
          const doneBlock = this.newBlock();
          const notDoneBlock = this.newBlock();
          const assignBlock = this.newBlock();
          this.terminate({
            op: "branch",
            then: doneBlock.id,
            else: notDoneBlock.id,
          });
          this.start(doneBlock.id);
          this.emit({ op: "push-undefined" });
          this.terminate({ op: "jump", target: assignBlock.id });
          this.start(notDoneBlock.id);
          this.emit({ op: "load-local", binding: resultTemp });
          this.emit({ op: "push-const", value: "value" });
          this.emit({ op: "get-property" });
          this.terminate({ op: "jump", target: assignBlock.id });
          this.start(assignBlock.id);
          if (element) this.initPattern(element, isDeclaration);
          else this.emit({ op: "pop" });
        });
        // 受保护区域到此结束：正常完成路径（含 IteratorClose 检查）必须放到
        // 不受 close handler 保护的块，避免 return() 抛错时被再次 close。
        const savedHandler = this.current.handler;
        const savedHandlerKind = this.current.handlerKind;
        this.setHandler(this.current, prevHandler);
        const afterProtectedBlock = this.newBlock();
        this.current.handler = savedHandler;
        this.current.handlerKind = savedHandlerKind;
        if (!this.isClosed(this.current.id)) {
          this.terminate({ op: "jump", target: afterProtectedBlock.id });
        }
        this.start(afterProtectedBlock.id);
        // IteratorClose：若未耗尽则调用 iter.return()
        {
          this.emit({ op: "load-local", binding: doneTemp });
          const closeBlock = this.newBlock();
          const endCloseBlock = this.newBlock();
          this.terminate({
            op: "branch",
            then: endCloseBlock.id,
            else: closeBlock.id,
          });
          this.start(closeBlock.id);
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-close" });
          this.terminate({ op: "jump", target: endCloseBlock.id });
          this.start(endCloseBlock.id);
        }
        // 正常完成：跳到 end。
        if (!this.isClosed(this.current.id))
          this.terminate({ op: "jump", target: endBlock.id });
        // closeHandler 块：throw 完成时调用 IteratorClose 后重新抛出原始异常。
        // 必须使用 ITERATOR_CLOSE_THROW：规范要求以 throw 完成关闭迭代器时，
        // 忽略 GetMethod / Call / 返回值检查过程中的所有错误，保留原始异常。
        this.start(closeHandlerBlock.id);
        this.setHandler(closeHandlerBlock, prevHandler);
        // 迭代器已耗尽（含嵌套解构抛错的场景）时不调用 return，直接重抛。
        {
          const skipCloseBlock = this.newBlock();
          const closeThrowBlock = this.newBlock();
          this.emit({ op: "load-local", binding: doneTemp });
          this.terminate({
            op: "branch",
            then: skipCloseBlock.id,
            else: closeThrowBlock.id,
          });
          this.start(closeThrowBlock.id);
          this.emit({ op: "load-local", binding: iterTemp });
          this.emit({ op: "iterator-close-throw" });
          this.terminate({ op: "throw" });
          this.start(skipCloseBlock.id);
          this.terminate({ op: "throw" });
        }
        // end 块。
        this.start(endBlock.id);
        this.setHandler(endBlock, prevHandler);
        return;
      }
    }
  }

  /** 递归收集模式中位于本函数环境的绑定（用于每轮迭代换 Cell）。 */
  collectPatternBindings(
    pattern: ParamPattern | undefined,
    add: (binding: BindingId) => void,
  ): void {
    if (!pattern) return;
    switch (pattern.kind) {
      case "identifier":
        if (pattern.depth === undefined || pattern.depth === 0)
          add(pattern.binding);
        return;
      case "default":
        this.collectPatternBindings(pattern.left, add);
        return;
      case "rest":
        this.collectPatternBindings(pattern.argument, add);
        return;
      case "object":
        for (const p of pattern.properties)
          this.collectPatternBindings(p.value, add);
        if (pattern.rest) this.collectPatternBindings(pattern.rest, add);
        return;
      case "array":
        for (const element of pattern.elements)
          if (element) this.collectPatternBindings(element, add);
        return;
      default:
        return;
    }
  }

  /** 收集 let/const 循环声明的绑定；var 是函数作用域，不需要每轮换 Cell。 */
  loopFreshBindings(left: Node): BindingId[] {
    if (left.type !== "VariableDeclaration") return [];
    const kind = field(left, "kind");
    // using / await using 与 let 一样是词法绑定，for-of 每轮迭代都要换新单元，
    // 否则闭包捕获的是同一个槽位，拿到的永远是最后一轮的值。
    if (
      kind !== "let" &&
      kind !== "const" &&
      kind !== "using" &&
      kind !== "await using"
    )
      return [];
    const declarations = field(left, "declarations");
    const out: BindingId[] = [];
    const seen = new Set<BindingId>();
    const add = (binding: BindingId) => {
      if (!seen.has(binding)) {
        seen.add(binding);
        out.push(binding);
      }
    };
    for (const declaration of Array.isArray(declarations) ? declarations : []) {
      const id = asNode(field(asNode(declaration)!, "id"));
      if (!id) continue;
      const pattern = this.analyzed.declarationPatterns.get(id);
      if (pattern) this.collectPatternBindings(pattern, add);
      else {
        const ref = this.analyzed.references.get(id);
        if (ref && (ref.depth === undefined || ref.depth === 0))
          add(ref.binding);
      }
    }
    return out;
  }

  /**
   * 判断 using 声明是否可折叠为「运行时守卫 + 空操作」：
   * 同步 using、单个未引用标识符绑定，且资源是只含 `[Symbol.dispose]() {}`
   * （或 `[Symbol.dispose]: () => {}`）空方法的对象字面量。守卫为假时仍按原
   * using 路径执行，因此语义不受全局 Symbol 被改写等情形影响。
   */
  isEliminableUsingDeclaration(node: Node): boolean {
    if (node.type !== "VariableDeclaration") return false;
    if (field(node, "kind") !== "using") return false;
    const declarations = field(node, "declarations");
    if (!Array.isArray(declarations) || declarations.length !== 1) return false;
    const declarator = asNode(declarations[0]);
    if (!declarator || declarator.type !== "VariableDeclarator") return false;
    const id = asNode(field(declarator, "id"));
    if (!id || id.type !== "Identifier") return false;
    const init = asNode(field(declarator, "init"));
    if (!init || init.type !== "ObjectExpression") return false;
    const ref = this.analyzed.references.get(id);
    if (!ref) return false;
    const binding = this.analyzed.bindings.get(ref.binding);
    if (!binding) return false;
    if (binding.kind !== "using" || binding.referenced || binding.captured)
      return false;
    const properties = field(init, "properties");
    if (!Array.isArray(properties) || properties.length !== 1) return false;
    const property = asNode(properties[0]);
    if (!property || property.type !== "Property") return false;
    if (field(property, "kind") !== "init") return false;
    if (field(property, "computed") !== true) return false;
    const key = asNode(field(property, "key"));
    if (!key || key.type !== "MemberExpression") return false;
    if (field(key, "computed") !== false || field(key, "optional") === true)
      return false;
    const object = asNode(field(key, "object"));
    const name = asNode(field(key, "property"));
    if (
      !object ||
      object.type !== "Identifier" ||
      field(object, "name") !== "Symbol"
    )
      return false;
    if (
      !name ||
      name.type !== "Identifier" ||
      field(name, "name") !== "dispose"
    )
      return false;
    // 词法遮蔽的 Symbol 在分析里有引用记录，只有未记录的全局名才可折叠。
    if (this.analyzed.references.get(object)) return false;
    const value = asNode(field(property, "value"));
    if (!value) return false;
    if (
      value.type !== "FunctionExpression" &&
      value.type !== "ArrowFunctionExpression"
    )
      return false;
    if (field(value, "async") === true || field(value, "generator") === true)
      return false;
    const params = field(value, "params");
    if (!Array.isArray(params) || params.length !== 0) return false;
    const body = asNode(field(value, "body"));
    if (!body || body.type !== "BlockStatement") return false;
    const bodyStatements = field(body, "body");
    if (!Array.isArray(bodyStatements) || bodyStatements.length !== 0)
      return false;
    return true;
  }

  /**
   * 收集语句列表中**直接声明**的 let / const / using / class 绑定。
   *
   * 用于块每次动态进入时重置 TDZ：JS 每次进入块都创建新的词法环境，
   * 循环体 / switch 块内的声明在下一轮迭代中重新回到未初始化状态。
   */
  blockLexicalBindings(statements: unknown): BindingId[] {
    const out: BindingId[] = [];
    const seen = new Set<BindingId>();
    const add = (binding: BindingId) => {
      if (!seen.has(binding)) {
        seen.add(binding);
        out.push(binding);
      }
    };
    const addTarget = (id: Node | undefined) => {
      if (!id) return;
      const pattern = this.analyzed.declarationPatterns.get(id);
      if (pattern) {
        this.collectPatternBindings(pattern, add);
        return;
      }
      const ref = this.analyzed.references.get(id);
      if (ref && (ref.depth === undefined || ref.depth === 0)) add(ref.binding);
    };
    for (const raw of Array.isArray(statements) ? statements : []) {
      const node = asNode(raw);
      if (!node) continue;
      if (node.type === "VariableDeclaration") {
        // 折叠为空操作的 using 绑定不再被引用，无需保留块级 TDZ 标记。
        if (this.isEliminableUsingDeclaration(node)) continue;
        const kind = field(node, "kind");
        if (
          kind !== "let" &&
          kind !== "const" &&
          kind !== "using" &&
          kind !== "await using"
        ) {
          continue;
        }
        const declarations = field(node, "declarations");
        for (const declaration of Array.isArray(declarations)
          ? declarations
          : []) {
          addTarget(asNode(field(asNode(declaration)!, "id")));
        }
      } else if (node.type === "ClassDeclaration") {
        addTarget(asNode(field(node, "id")));
      }
    }
    return out;
  }

  /** 进入块级词法作用域：其直接声明的词法绑定重新进入 TDZ。 */
  emitBlockTdz(statements: unknown): void {
    for (const binding of this.blockLexicalBindings(statements)) {
      this.emit({ op: "mark-tdz", binding });
    }
  }

  /**
   * 收集循环体块内直接声明、且被嵌套函数捕获的 let/const 绑定。
   *
   * JS 语义：每次进入块都创建新的 Environment Record，块内的 `let x` 每轮
   * 迭代都是新绑定；闭包捕获各自那一轮的值。VM 的 Cell 按帧一次性分配，
   * 需要在循环体入口用 REFRESH_BINDING 给这些绑定换新 Cell。
   * 不进入嵌套函数体（那些是独立的帧，有自己的 Cell）。
   */
  blockFreshBindings(body: Node): BindingId[] {
    const out: BindingId[] = [];
    const seen = new Set<BindingId>();
    const addById = (b: BindingId) => {
      if (this.analyzed.bindings.get(b)?.captured && !seen.has(b)) {
        seen.add(b);
        out.push(b);
      }
    };
    const add = (id: Node) => {
      const ref = this.analyzed.references.get(id);
      if (ref) addById(ref.binding);
    };
    const visit = (node: Node | undefined) => {
      if (!node || typeof node !== "object") return;
      switch (node.type) {
        case "BlockStatement": {
          const stmts = field(node, "body");
          if (Array.isArray(stmts)) for (const s of stmts) visit(asNode(s));
          return;
        }
        case "VariableDeclaration": {
          const kind = field(node, "kind");
          if (
            kind !== "let" &&
            kind !== "const" &&
            kind !== "using" &&
            kind !== "await using"
          ) {
            return;
          }
          const decls = field(node, "declarations");
          if (Array.isArray(decls)) {
            for (const d of decls) {
              const id = asNode(field(asNode(d)!, "id"));
              if (!id) continue;
              const pattern = this.analyzed.declarationPatterns.get(id);
              if (pattern) this.collectPatternBindings(pattern, addById);
              else add(id);
            }
          }
          return;
        }
        case "ClassDeclaration": {
          const id = asNode(field(node, "id"));
          if (id) add(id);
          return;
        }
        // 嵌套函数 / 类表达式有独立帧，不扫描其内部声明。
        case "FunctionDeclaration":
        case "FunctionExpression":
        case "ArrowFunctionExpression":
        case "ClassExpression":
          return;
        default:
          return;
      }
    };
    visit(body);
    return out;
  }

  /**
   * 在循环体入口刷新 let/const 循环变量绑定。
   *
   * 换新 Cell 的唯一目的是让**此前创建的闭包**各自捕获本轮的值；没有嵌套函数
   * 引用该绑定时，槽位身份不可观察，刷新纯属浪费。而运行时的一条
   * `REFRESH_BINDING` 要复制整张 cells 数组并新建一枚 Cell，是循环热路径上最贵
   * 的指令（`sum(n)` 基准里占约 25% 的执行时间）。所以只对捕获到的绑定发射。
   */
  emitLoopFreshBindings(left: Node): void {
    for (const binding of this.loopFreshBindings(left)) {
      if (!this.analyzed.bindings.get(binding)?.captured) continue;
      this.emit({ op: "refresh-binding", binding });
    }
  }

  /** 对给定的绑定集合发射 REFRESH_BINDING（调用方保证只含被捕获者）。 */
  emitFreshBindings(bindings: readonly BindingId[]): void {
    for (const binding of bindings) {
      this.emit({ op: "refresh-binding", binding });
    }
  }

  /** 把栈顶值赋给 for-in/of 的循环变量。 */
  assignLoopTarget(left: Node, isDeclaration = false): void {
    let idNode: Node | undefined;
    if (left.type === "VariableDeclaration") {
      const declarations = field(left, "declarations");
      const declarator = asNode(
        Array.isArray(declarations) ? declarations[0] : undefined,
      );
      idNode = declarator ? asNode(field(declarator, "id")) : undefined;
    } else if (
      left.type === "Identifier" ||
      left.type === "MemberExpression" ||
      left.type === "ObjectPattern" ||
      left.type === "ArrayPattern"
    ) {
      idNode = left;
    }

    // 解构 / 成员循环目标：按模式初始化（复用变量声明的绑定分析）。
    const pattern = idNode
      ? this.analyzed.declarationPatterns.get(idNode)
      : undefined;
    if (pattern) {
      // 模式会消费迭代值；循环目标不产生表达式结果。
      this.initPattern(pattern, isDeclaration);
      return;
    }

    const ref = idNode ? this.analyzed.references.get(idNode) : undefined;
    if (!ref) {
      // 未声明标识符（隐式全局）：写全局对象。
      if (idNode?.type === "Identifier") {
        this.emitWriteGlobal(String(field(idNode, "name")));
        this.emit({ op: "pop" });
        return;
      }
      throw new Error("IR build error: loop variable missing binding");
    }
    const loopKind =
      isDeclaration && left.type === "VariableDeclaration"
        ? String(field(left, "kind"))
        : "";
    if (loopKind === "using" || loopKind === "await using") {
      // for (using x of ...)：每轮的迭代值都是独立资源，需在**本轮**结束时释放。
      // 栈顶是迭代值：先解析释放方法，再写入（全新的）绑定，最后登记到
      // 循环体包裹的 using 作用域，由该作用域的 finally 逆序释放。
      const resourceTemp = this.newTemp();
      const methodTemp = this.newTemp();
      this.emit({ op: "store-local", binding: resourceTemp });
      this.emit({ op: "load-local", binding: resourceTemp });
      this.emit({ op: "using", isAsync: loopKind === "await using" });
      this.emit({ op: "store-local", binding: methodTemp });
      this.emit({ op: "load-local", binding: resourceTemp });
      this.storeBinding(ref.binding, ref.depth, isDeclaration);
      this.emit({ op: "mark-const", binding: ref.binding });
      const scope = this.usingScopeStack[this.usingScopeStack.length - 1];
      scope?.push({
        resource: resourceTemp,
        method: methodTemp,
        isAsync: loopKind === "await using",
      });
      return;
    }
    this.storeBinding(ref.binding, ref.depth, isDeclaration);
  }
}
