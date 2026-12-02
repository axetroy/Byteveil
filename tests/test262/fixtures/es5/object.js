function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function add(p) {
  return p.x + p.y;
}
assert(add({ x: 1, y: 2 }) === 3, "object");
