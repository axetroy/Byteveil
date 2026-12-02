function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function t(n) {
  try {
    if (n < 0) throw "neg";
    return n;
  } catch (e) {
    return -n;
  }
}
assert(t(-5) === 5, "trycatch");
