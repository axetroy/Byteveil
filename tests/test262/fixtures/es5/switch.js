function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function sw(n) {
  switch (n) {
    case 1:
      return "a";
    default:
      return "b";
  }
}
assert(sw(1) === "a" && sw(9) === "b", "switch");
