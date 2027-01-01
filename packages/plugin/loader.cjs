"use strict";

/**
 * Webpack loader：在模块进入 webpack 依赖图之前完成虚拟化。
 *
 * 之所以用 CJS 包装并动态 import ESM 转换模块：webpack 仍按 CommonJS 方式
 * 加载 loader，而包本身是 ESM。
 *
 * loader 选项由 `ByteveilWebpackPlugin` 写入（已收敛为 `ObfuscateOptions`），
 * 默认 `format: "module"`；命中 `include` 或带 `@virtualize-file` 时
 * 整文件虚拟化，只带函数级 `@virtualize` 时只虚拟化那些函数，未标注的模块
 * 原样透传。
 * 规则以 `enforce: "post"` 注册，因此在 babel / ts-loader 等普通 loader 之后
 * 执行，拿到的是转译完成的 ESM 源码。
 */
module.exports = function byteveilLoader(source) {
  // 产物只取决于源码和选项，可安全缓存：源码未变时 webpack 直接复用上次结果，
  // 跳过 acorn 解析与编译。
  this.cacheable?.(true);

  const callback = this.async();
  const options = this.getOptions() || {};

  import("./dist/transform.js").then(
    ({ transformSource }) => {
      try {
        const result = transformSource(
          String(source),
          options,
          this.resourcePath || "<unknown>",
        );

        // null：未标注或已处理过，原样透传源码。
        if (!result) return callback(null, source, null);

        // 用户自定义的 onDiagnostic 优先：所有诊断（含 info）都通过回调发出。
        if (options.onDiagnostic) {
          for (const diagnostic of result.diagnostics) {
            options.onDiagnostic(diagnostic);
          }
        } else {
          // 未配置时，warning 级别诊断转成 webpack warning。
          for (const diagnostic of result.diagnostics) {
            if (diagnostic.severity === "info") continue;
            this.emitWarning?.(
              new Error(`[${diagnostic.code}] ${diagnostic.message}`),
            );
          }
        }

        callback(null, result.code, result.map);
      } catch (error) {
        callback(error);
      }
    },
    (error) => callback(error),
  );
};
