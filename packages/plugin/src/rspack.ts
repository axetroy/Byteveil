/**
 * Rspack 插件：复用 Webpack 插件实现（Rspack 兼容 `compiler.options.module.rules`
 * 与 CJS loader 协议）。诊断、文件选择与运行时注入行为与 Webpack 插件一致。
 *
 * @example
 * ```js
 * // rspack.config.mjs
 * import { ByteveilRspackPlugin } from "@byteveil/plugin";
 *
 * export default { plugins: [new ByteveilRspackPlugin({ seed: 2026 })] };
 * ```
 */
export { ByteveilWebpackPlugin as ByteveilRspackPlugin } from "./webpack.js";
