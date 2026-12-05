import { compile } from './packages/core/dist/index.js';

const source = `
function main() {
  var f;
  f = async function*([[x]]) {
  };
  return f;
}
`;

const { module } = compile(source, { functionName: 'main', sourceType: 'script' });
for (let i = 0; i < module.functions.length; i++) {
  const fn = module.functions[i];
  console.log(`[${i}] bodyOffset=${fn.bodyOffset} code=[${fn.codeOffset}, ${fn.codeOffset + fn.codeLength})`);
}