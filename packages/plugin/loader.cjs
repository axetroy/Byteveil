"use strict";

/**
 * Webpack loader：在模块进入 webpack 依赖图之前完成虚拟化。
 *
 * 之所以用 CJS 包装并动态 import ESM 转换模块：webpack 仍按 CommonJS 方式
 * 加载 loader，而包本身是 ESM。
 *
 * loader 选项由 `ByteveilWebpackPlugin` 写入（已收敛为 `ObfuscateOptions`），
 * 默认 `selection: "annotated"`、`format: "module"`；未标注的模块原样透传。
 */
module.exports = function byteveilLoader(source) {
  const callback = this.async();
  const options = this.getOptions() || {};

  import("./dist/transform.js").then(
    ({ transformSource }) => {
      try {
        const result = transformSource(String(source), options);
        // null：未标注的函数无需虚拟化，原样透传源码。
        callback(
          null,
          result ? result.code : source,
          result ? result.map : null,
        );
      } catch (error) {
        callback(error);
      }
    },
    (error) => callback(error),
  );
};
