function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function hasDigits(s) {
  return /\d+/.test(s);
}
assert(hasDigits("a1") === true, "regex");
