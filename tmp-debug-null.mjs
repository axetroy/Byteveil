import { obfuscate } from './packages/core/dist/index.js';
import vm from 'node:vm';

const source = `
function testcase() {
  var f;
  f = async function*([[x]]) {
  };
  try {
    f([null]);
    console.log("NO ERROR");
  } catch (e) {
    console.log("CAUGHT:", e.constructor.name, "-", e.message);
  }
}
testcase();
`;

const { code } = obfuscate(source, {
  fallback: 'error',
  format: 'iife',
  sourceType: 'script',
  functionName: 'testcase',
});

const sandbox = { console, atob, btoa };
const context = vm.createContext(sandbox);
vm.runInContext(code, context, { timeout: 5000 });