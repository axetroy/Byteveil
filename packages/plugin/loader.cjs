"use strict";

/**
 * Webpack loader：在模块进入 webpack 依赖图之前完成虚拟化。
 *
 * 之所以用 CJS 包装并动态 import ESM 转换模块：webpack 仍按 CommonJS 方式
 * 加载 loader，而包本身是 ESM。
 */
module.exports = function byteveilLoader(source) {
  const callback = this.async();
  const options = this.getOptions() || {};

  import("./dist/transform.js").then(
    ({ transformSource }) => {
      try {
        const result = transformSource(String(source), options);
        callback(null, result.code, result.map);
      } catch (error) {
        callback(error);
      }
    },
    (error) => callback(error),
  );
};
