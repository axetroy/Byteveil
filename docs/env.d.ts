/// <reference types="vitepress/client" />

/** 生成期产出的运行时体积事实（由 scripts/bundle-runtime.mjs 写盘，不入仓）。 */
declare module "*.json" {
  const value: { bytes: number; gzipBytes: number };
  export default value;
}
