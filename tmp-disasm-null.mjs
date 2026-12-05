import { compile } from './packages/core/dist/index.js';
import { disassemble } from './packages/core/dist/bytecode/disassembler.js';

const source = `
function main() {
  var f;
  f = async function*([[x]]) {
  };
  return f;
}
`;

const { module } = compile(source, { functionName: 'main', sourceType: 'script' });
console.log(disassemble(module));