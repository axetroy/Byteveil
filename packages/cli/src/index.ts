/**
 * Public `byteveil` package entry point.
 *
 * The CLI lives in `./cli.js` (exposed via the `byteveil` bin). The programmatic
 * API is re-exported from `@byteveil/core` so consumers can `import { obfuscate }
 * from "byteveil"`.
 */
export * from "@byteveil/core";
