function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function calc(a, b) {
  return (a + b) * 2 - (a - b);
}
assert(calc(3, 4) === 15, "calc");
