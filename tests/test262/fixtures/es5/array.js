function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function sum(xs) {
  var s = 0;
  for (var i = 0; i < xs.length; i++) {
    s += xs[i];
  }
  return s;
}
assert(sum([1, 2, 3]) === 6, "array");
