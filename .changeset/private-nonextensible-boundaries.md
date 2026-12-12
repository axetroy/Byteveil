---
"@byteveil/core": patch
"byteveil": patch
---

修复私有成员的两个不可扩展边界

- 新增 `init-priv-static` 指令：类定义时安装静态私有字段，显式把类对象压栈。
  静态字段初始化器里 `Object.preventExtensions(类)` 之后再写私有字段，现在按
  PrivateFieldAdd 抛 TypeError（此前运行帧拿不到类对象，检查被跳过）。
- 私有方法 / 访问器的品牌安装（`addBrand`）在对象不可扩展时抛 TypeError，
  覆盖实例与静态两侧（结果按品牌对象缓存，避免每次构造枚举键）。
- 派生类构造器返回外部对象（return override）时，实例可能不在声明类原型链上。
  读取私有方法 / 访问器改为回退到帧品牌定位声明位置，仍要求接收者持有该品牌。
