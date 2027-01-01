import { describe, it, expect } from "vitest";
import { transformSource } from "../src/transform.js";

/** 构造指定体积（约 KB）的无指令源码，用于模拟大文件。 */
function makeLargeFile(sizeKB: number, uniqueSuffix = ""): string {
  const lines: string[] = [];
  const targetBytes = sizeKB * 1024;
  let current = 0;
  let i = 0;
  while (current < targetBytes) {
    const line = `// comment line ${i} - padding content for size simulation\n`;
    lines.push(line);
    current += Buffer.byteLength(line, "utf8");
    i++;
  }
  return lines.join("") + uniqueSuffix;
}

describe("transform 性能优化：合并扫描 + 大文件 null 不进缓存", () => {
  it("大文件（200 KB）且无需编译时返回 null，不进缓存", () => {
    const largeCode = makeLargeFile(200);
    const result = transformSource(largeCode, {}, "/src/large.js");
    expect(result).toBeNull();
  });

  it("大量不同大文件（缓存永不命中）的平均 transform 耗时应在合理范围内", () => {
    const N = 300;
    const sources = Array.from({ length: N }, (_, i) =>
      makeLargeFile(50, `\n// unique marker ${i}\n`),
    );
    const totalStart = performance.now();
    for (let i = 0; i < N; i++) {
      transformSource(sources[i]!, {}, `/src/unique-${i}.js`);
    }
    const totalMs = performance.now() - totalStart;
    const avgMs = totalMs / N;
    // eslint-disable-next-line no-console
    console.log(
      `大文件 null 结果平均耗时: ${avgMs.toFixed(4)} ms (x${N}, 总 ${totalMs.toFixed(2)} ms)`,
    );
    // 宽松阈值：仅计 transformSource 本身，全量并发时可能受 CPU 争抢影响。
    expect(avgMs).toBeLessThan(2.0);
  });

  it("已含产物标记的大文件直接返回 null，不进入缓存流程", () => {
    const largeCode = `/* byteveil:v1 */\n` + makeLargeFile(100);
    const result = transformSource(largeCode, {}, "/src/processed.js");
    expect(result).toBeNull();
  });

  it("带函数级指令的小文件仍正常进入编译（不被误判为 null）", () => {
    const code = `/* @virtualize */ export function f() { return 1; }`;
    const result = transformSource(code, {}, "/src/small.js");
    expect(result).not.toBeNull();
    expect(result!.code).toContain("createRuntime");
  });
});

describe("transform 性能优化：node_modules 不作用", () => {
  const NODE_MODULES_CODE = `
/* @virtualize */ export function lodashFn() {
  return "should not be virtualized";
}
export const VERSION = "4.17.21";
`;

  it("普通 node_modules 下的文件返回 null，不被虚拟化", () => {
    expect(
      transformSource(
        NODE_MODULES_CODE,
        {},
        "/app/node_modules/lodash/index.js",
      ),
    ).toBeNull();
    expect(
      transformSource(
        NODE_MODULES_CODE,
        {},
        "/app/node_modules/vue/dist/vue.esm-browser.js",
      ),
    ).toBeNull();
    expect(
      transformSource(
        NODE_MODULES_CODE,
        {},
        "/app/node_modules/@scope/pkg/index.mjs",
      ),
    ).toBeNull();
  });

  it("node_modules 下的文件即使带 @virtualize 指令也不被处理（exclude 优先于标记）", () => {
    const code = `/* @virtualize-file */\n/* @virtualize */ export function f() { return 1; }`;
    expect(
      transformSource(code, {}, "/app/node_modules/some-pkg/index.js"),
    ).toBeNull();
  });

  it("自定义 exclude 为空时，node_modules 路径仍按默认 exclude 排除", () => {
    // 不传 options 时默认 exclude 包含 /node_modules/
    expect(
      transformSource(NODE_MODULES_CODE, {}, "/app/node_modules/foo/index.js"),
    ).toBeNull();
  });

  it("大量不同 node_modules 文件（缓存永不命中）的平均 transform 耗时应极低", () => {
    const N = 500;
    const totalStart = performance.now();
    for (let i = 0; i < N; i++) {
      transformSource(
        NODE_MODULES_CODE,
        {},
        `/app/node_modules/pkg-${i}/index.js`,
      );
    }
    const totalMs = performance.now() - totalStart;
    const avgMs = totalMs / N;
    // eslint-disable-next-line no-console
    console.log(
      `node_modules 文件平均耗时: ${avgMs.toFixed(4)} ms (x${N}, 总 ${totalMs.toFixed(2)} ms)`,
    );
    // node_modules 文件在最早期被 isExcluded 拦截，不扫描标记、不算 md5 哈希、不进缓存，
    // 每次应远低于 0.1 ms
    expect(avgMs).toBeLessThan(0.1);
  });
});
