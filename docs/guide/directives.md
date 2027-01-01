# 编译指令

编译指令是写在源码注释里的标记，用来显式指定哪些函数或文件要被 Byteveil 虚拟化，哪些要保持原生。编译器在解析阶段读取这些标记，配合 `selection` / `includeMode` / `functionName` 等选项共同决定最终虚拟化范围。

目前共有 **3 条** 指令：

| 指令                     | 作用域 | 作用                                        |
| ------------------------ | ------ | ------------------------------------------- |
| `/* @virtualize */`      | 函数级 | 只虚拟化紧邻该注释的函数，其余函数保持原生  |
| `/* @native */`          | 函数级 | 显式让紧邻该注释的函数保持原生，不被虚拟化  |
| `/* @virtualize-file */` | 文件级 | 整个文件全部虚拟化，不受 `includeMode` 影响 |

指令可以写为单行注释 `// @virtualize`，也可以写为块注释 `/* @virtualize */`。

## 函数级指令：`@virtualize` 与 `@native`

### `@virtualize`

在函数前添加 `// @virtualize` 注释，编译器只会虚拟化该函数：

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

console.log(checksum("byteveil"));
```

### `@native`

与 `@virtualize` 相反，显式保留函数为原生代码：

```js
/* @native */
function helper(x) {
  return x + 1; // 这段逻辑保持原生，不会进入字节码
}
```

### 指令优先级与选择模式

编译器按以下逻辑决定哪些函数进入虚拟化：

1. **`selection: "annotated"`**：只选中带 `@virtualize` 的函数；带 `@native` 或无标注的函数全部保持原生。
2. **`selection: "auto"`（默认）**：
   - 源码中存在任何 `@virtualize` 时，只选中带 `@virtualize` 的函数；
   - 源码中**没有任何** `@virtualize` 时，所有可编译的顶层函数都成为候选（此时 `@native` 不会排除函数，因为没有函数被选中）。
3. **`functionName`**：只处理指定名称的函数，优先级高于 `@virtualize` 注释。

> `@native` 的效果在大多数场景下等同于「不写任何指令」。它的价值在于**显式意图**：让代码读者一眼看出「这个函数是故意保持原生的」，而不是「作者忘了加 `@virtualize`」。

## 文件级指令：`@virtualize-file`

带 `/* @virtualize-file */` 的文件会被整体虚拟化，不受 `includeMode` 影响，也不需要对每个函数单独加标注：

```js
/* @virtualize-file */
export const a = 1;
export const b = a + 1;
export function run() {
  return a + b;
}
```

`@virtualize-file` 不影响其他文件，且默认只对 `.js` / `.mjs` 生效（`node_modules` 始终被排除）。

## 与 JSDoc 的组合使用

`@virtualize` / `@native` 可以与 JSDoc 注释组合使用，**顺序不限**，也可以写在 JSDoc 块内部。只要指令与函数之间只有空白或 `export` 修饰符，中间没有其他语句：

```js
// @virtualize
/**
 * 计算校验和
 */
function checksum(input) {
  /* ... */
}
```

```js
/**
 * 计算校验和
 * @virtualize
 */
function checksum(input) {
  /* ... */
}
```

```js
/**
 * 计算校验和
 */
// @virtualize
function checksum(input) {
  /* ... */
}
```

如果多条注释都带指令，**最靠近函数**的一条生效。若注释之间或注释与函数之间夹杂了真实代码（如 `const x = 1`），指令会断开，不会附到该函数上。

## 与构建选项的交互

### `includeMode`

构建插件中，`includeMode` 决定命中 `include` 的文件如何虚拟化：

| `includeMode`          | 含义                                                          |
| ---------------------- | ------------------------------------------------------------- |
| `"whole-file"`（默认） | 整个文件虚拟化，不需要写任何注释                              |
| `"annotated"`          | 文件进入编译，但只虚拟化带 `@virtualize` 的函数，其余保持原生 |

`includeMode: "annotated"` **不影响**文件级 `@virtualize-file`：带该标注的文件始终整文件虚拟化。

### 注释剥离风险

构建插件在转译之后运行，拿到的是已降级为标准 ESM 的源码。如果前置转译器（如 Babel、ts-loader、esbuild 配置）剥离了注释，`@virtualize` 和 `@virtualize-file` 都会丢失，`annotated` 模式会被跳过。

应对方式：

- 让前置转译保留注释；
- 或改用默认 `"whole-file"` 的 `include`（必要时配合 `functionName`）；
- TypeScript / JSX / Vue 等变体文件的注释更容易在转译时被剥离，建议优先使用 `include` 整文件模式。

## 常见问题

| 问题                                                           | 说明                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@native` 和不写指令有什么区别？                               | 在 `selection: "auto"` 且源码中有 `@virtualize` 时，两者效果相同（都不会被选中）。在没有任何 `@virtualize` 时，不写指令的函数会成为全量候选，而 `@native` 在这里不排除它（因为没有函数被选中）。`@native` 主要用于显式标记意图。 |
| 能在类方法上用吗？                                             | 可以，写在类方法前即可，但需注意注释是否被前置转译器保留。                                                                                                                                                                       |
| 能在箭头函数上用吗？                                           | 可以，写在箭头函数赋值语句的前面。                                                                                                                                                                                               |
| `/* @virtualize-file */` 和 `/* @virtualize */` 能同时出现吗？ | 可以，但语义不同：文件级指令让整个文件进入虚拟化，函数级指令只选中单个函数。两者不冲突，但没有叠加意义。                                                                                                                         |

## 相关链接

- [快速开始](./getting-started.md) - 安装与第一个虚拟化产物
- [构建插件](./plugin.md) - Vite / Rollup / Rolldown / Webpack / Rspack / esbuild 接入细节
- [编程式 API](./api.md) - `obfuscate()` 的 `selection`、`functionName` 选项
- [常见问题（FAQ）](./faq.md) - 哪些代码不能被虚拟化
