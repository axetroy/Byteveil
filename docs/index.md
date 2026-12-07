---
layout: home

hero:
  name: Byteveil
  text: JavaScript 字节码虚拟化引擎
  tagline: 把受限的 JS 函数编译为自定义字节码，在自包含的栈式 VM 中运行，提高静态分析成本。
  image:
    src: /logo.svg
    alt: Byteveil
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 在线 Playground
      link: /guide/playground
    - theme: alt
      text: GitHub
      link: https://github.com/axetroy/Byteveil

features:
  - title: 字节码虚拟化
    details: 受限函数 → 作用域分析 → 栈式 IR → 字节码，在运行时解释执行，而不只是标识符重命名。
  - title: 自包含产物
    details: 产物只引用运行时入口，虚拟化逻辑与字节码一起交付，支持模块与 IIFE 两种格式。
  - title: 语义优先
    details: 无法证明安全的语法会被拒绝或回退原生；差分测试对比原生与 VM 的返回值、异常和副作用。
  - title: 可复现混淆
    details: 种子化 Opcode 随机化、常量池扰动、指令融合与运行时特性裁剪，同一 seed 构建结果稳定。
  - title: 构建集成
    details: 提供 Vite / Rollup / Webpack 插件，在构建阶段自动虚拟化并注入所需的最小运行时。
  - title: 可观测
    details: 提供反汇编、诊断与运行时特性统计，开发构建保留定位信息，发布构建再裁剪。
---
