function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function mix(x, y) {
  return (x & y) | (x ^ y);
}
assert(mix(6, 3) === 7, "bitwise");
