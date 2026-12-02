function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function count() {
  return arguments.length;
}
assert(count(1, 2, 3) === 3, "arguments");
