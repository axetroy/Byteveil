function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function keys(o) {
  var s = "";
  for (var k in o) {
    s += k;
  }
  return s;
}
assert(keys({ a: 1, b: 2 }) === "ab", "forin");
