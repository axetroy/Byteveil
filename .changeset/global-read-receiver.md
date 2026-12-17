---
"@byteveil/core": patch
"byteveil": patch
---

修复浏览器中使用 `window` 等全局对象属性时抛 `TypeError: Illegal invocation` 的问题。

产物把 VM 的全局对象建成 `Object.create(globalThis)`，此前 VM 读取全局绑定时直接用这个派生对象作 receiver；浏览器的 `window` / `document` / `location` 等属性是全局对象上的原生 accessor，拿派生对象当 `this` 会触发非法调用。现在沿原型链识别真正的全局对象并把它作为读取 receiver，虚拟化函数读取浏览器全局的行为与原生一致。
