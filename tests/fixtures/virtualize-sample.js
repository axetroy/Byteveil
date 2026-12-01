/* @virtualize */
function calculateLicense(input) {
  const base = input.plan * 100;
  return base + input.expireDays;
}

/* @native */
function renderPage() {
  return "rendered";
}

function helper(value) {
  return value * 2;
}
