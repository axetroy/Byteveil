#!/usr/bin/env node
import { createProgram, reportError } from "./app.js";

createProgram()
  .parseAsync(process.argv)
  .catch((err: unknown) => {
    reportError(err);
    process.exitCode = 1;
  });
