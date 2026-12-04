import { describe, expect, it } from "vitest";

import { native, runVM } from "./helpers.js";

describe("静态块 static { ... }", () => {
  it("基本静态块", () => {
    const src = `
      function f() {
        class C {
          static {
            C.ready = true;
          }
        }
        return C.ready;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("静态块引用静态字段（经类名）", () => {
    const src = `
      function f() {
        class C {
          static a = 10;
          static {
            C.b = C.a + 5;
          }
        }
        return C.b;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("多个静态块按声明序执行", () => {
    const src = `
      function f() {
        const out = [];
        class C {
          static { out.push(1); }
          static { out.push(2); }
          static v = out;
        }
        return C.v;
      }`;
    expect(runVM(src, "f")).toEqual(native(src, "f"));
  });

  it("静态块捕获外层变量", () => {
    const src = `
      function f() {
        var base = 100;
        class C {
          static {
            C.x = base * 2;
          }
        }
        return C.x;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("静态块内含条件 / 方法定义", () => {
    const src = `
      function f() {
        class C {
          static port = 0;
          static {
            if (C.port === 0) C.port = 8080;
          }
        }
        return C.port;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });

  it("静态字段与静态块混合（声明序）", () => {
    const src = `
      function f() {
        class C {
          static n = 1;
          static { C.n += 1; }
          static { C.n += 1; }
        }
        return C.n;
      }`;
    expect(runVM(src, "f")).toBe(native(src, "f"));
  });
});
