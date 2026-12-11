#!/usr/bin/env node
/* eslint-disable no-regex-spaces */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const FILE = resolve("packages/core/src/runtime/vm/interpreter.ts");
const WRITE = process.argv.includes("--write");

function transform(src) {
  let t = src.replace("export function* run(\n", "export function runSync(\n");
  t = t.replace("): Generator<unknown, unknown, unknown> {\n", "): Value {\n");
  t = t.replace(
    "    if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {\n      return;\n    }",
    '    if (frame.pauseAt !== undefined && r.pos === frame.pauseAt) {\n      throw new Error(\n        "Byteveil VM: synchronous function suspended unexpectedly",\n      );\n    }',
  );
  t = t.replace(
    /              case 42: \{\n[\s\S]*?              case 61: \{/,
    '              case 42: {\n                throw new Error(\n                  "Byteveil VM: synchronous function suspended unexpectedly",\n                );\n              }\n              case 61: {',
  );
  t = t.replace(
    /              case 61: \{\n[\s\S]*?              case 74: \{/,
    '              case 61: {\n                throw new Error(\n                  "Byteveil VM: synchronous function suspended unexpectedly",\n                );\n              }\n              case 74: {',
  );
  t = t.replace(
    /              case 74: \{\n[\s\S]*?              case 71: \{/,
    '              case 74: {\n                throw new Error(\n                  "Byteveil VM: synchronous function suspended unexpectedly",\n                );\n              }\n              case 71: {',
  );
  t = t.replace(
    "                    yield dres71;\n",
    '                    throw new Error(\n                      "Byteveil VM: synchronous function suspended unexpectedly",\n                    );\n',
  );
  t = t.replace(
    '                  if (isAsync71) {\n                    throw new Error(\n                      "Byteveil VM: synchronous function suspended unexpectedly",\n                    );\n                  }\n',
    '                  if (isAsync71) {\n                    throw new Error(\n                      "Byteveil VM: synchronous function suspended unexpectedly",\n                    );\n                  }\n                  void dres71;\n',
  );
  // update export keyword
  t = t.replace("export function* run(\n", "export function runSync(\n");
  return t;
}

const rawContent = readFileSync(FILE, "utf8");
const content = rawContent.replace(/\r\n/g, "\n");

const runStart = content.indexOf("export function* run(");
const syncStart = content.indexOf("export function runSync(");
if (runStart < 0) {
  console.error("run not found");
  process.exit(2);
}
if (syncStart < 0) {
  console.error("runSync not found");
  process.exit(2);
}

const runMatch = [content.slice(runStart, syncStart).trimEnd() + "\n"];
const syncMatch = [content.slice(syncStart).trimEnd() + "\n"];

const expected = transform(runMatch[0]);

if (WRITE) {
  const next = content.slice(0, syncStart) + expected;
  writeFileSync(FILE, next);
  console.log("rewrote runSync");
  process.exit(0);
}

if (expected !== syncMatch[0]) {
  const a = expected.split("\n");
  const b = syncMatch[0].split("\n");
  console.error("DRIFT detected");
  console.error("expected lines:", a.length, "actual lines:", b.length);
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) {
      console.error("first diff at line", i + 1);
      console.error("expected:", a[i]);
      console.error("actual  :", b[i]);
      break;
    }
  }
  process.exit(1);
}
console.log("runSync is in sync with run");
