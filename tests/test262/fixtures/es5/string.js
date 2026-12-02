function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function s(name) {
  return "hi " + name + "!";
}
assert(s("bob") === "hi bob!", "string");
