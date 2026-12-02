function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
/* @virtualize */
function count(n) {
  var s = 0;
  outer: for (var i = 0; i < n; i++) {
    for (var j = 0; j < n; j++) {
      if (i === 1) break outer;
      s++;
    }
  }
  return s;
}
assert(count(5) === 5, "labeled");
