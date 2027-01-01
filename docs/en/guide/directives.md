# Compilation Directives

Compilation directives are markers written in source comments to explicitly specify which functions or files should be virtualized by Byteveil, and which should remain native. The compiler reads these markers during parsing, and together with options such as `selection` / `includeMode` / `functionName`, determines the final virtualization scope.

There are currently **3 directives**:

| Directive                | Scope          | Purpose                                                                                      |
| ------------------------ | -------------- | -------------------------------------------------------------------------------------------- |
| `/* @virtualize */`      | Function level | Virtualizes only the function immediately following the comment; other functions stay native |
| `/* @native */`          | Function level | Explicitly keeps the function immediately following the comment as native code               |
| `/* @virtualize-file */` | File level     | Virtualizes the entire file, unaffected by `includeMode`                                     |

Directives can be written as line comments `// @virtualize` or block comments `/* @virtualize */`.

## Function-level directives: `@virtualize` and `@native`

### `@virtualize`

Add a `// @virtualize` comment before a function. Only annotated functions are virtualized:

```js
// @virtualize
function checksum(input) {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

console.log(checksum("byteveil"));
```

### `@native`

The opposite of `@virtualize`, explicitly keeping the function as native code:

```js
/* @native */
function helper(x) {
  return x + 1; // This logic stays native and is not turned into bytecode
}
```

### Directive priority and selection modes

The compiler decides which functions enter virtualization using the following logic:

1. **`selection: "annotated"`**: Only functions marked with `@virtualize` are selected; functions marked `@native` or with no annotation stay native.
2. **`selection: "auto"` (default)**:
   - If the source contains any `@virtualize`, only functions marked `@virtualize` are selected;
   - If the source contains **no** `@virtualize`, all compilable top-level functions become candidates (in this case `@native` does not exclude functions, because none are selected in the first place).
3. **`functionName`**: Only processes the function with the given name; takes precedence over the `@virtualize` directive.

> The effect of `@native` is often equivalent to "not writing any directive". Its value lies in **explicit intent**: letting readers immediately see that "this function is intentionally kept native" rather than "the author forgot to add `@virtualize`".

## File-level directive: `@virtualize-file`

Files marked with `/* @virtualize-file */` are virtualized as a whole, unaffected by `includeMode`, without needing per-function annotations:

```js
/* @virtualize-file */
export const a = 1;
export const b = a + 1;
export function run() {
  return a + b;
}
```

`@virtualize-file` does not affect other files, and by default applies only to `.js` / `.mjs` (`node_modules` is always excluded).

## Combining with JSDoc

`@virtualize` / `@native` can be combined with JSDoc comments in **either order**, or placed inside the JSDoc block. As long as only whitespace or an `export` modifier separates the directive group from the function, and no other statement intervenes:

```js
// @virtualize
/**
 * Compute the checksum
 */
function checksum(input) {
  /* ... */
}
```

```js
/**
 * Compute the checksum
 * @virtualize
 */
function checksum(input) {
  /* ... */
}
```

```js
/**
 * Compute the checksum
 */
// @virtualize
function checksum(input) {
  /* ... */
}
```

If multiple comments carry directives, the one **closest to the function** takes effect. If real code (such as `const x = 1`) is interspersed between comments or between a comment and the function, the directive is broken and will not attach to that function.

## Interaction with build options

### `includeMode`

In build plugins, `includeMode` decides how files matched by `include` are virtualized:

| `includeMode`            | Meaning                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `"whole-file"` (default) | The whole file is virtualized, no annotation needed                                                        |
| `"annotated"`            | The file enters compilation, but only functions marked `@virtualize` are virtualized; the rest stay native |

`includeMode: "annotated"` **does not affect** file-level `@virtualize-file`: files with that marker are always virtualized as a whole file.

### Comment-stripping risk

Build plugins run after transpilation, receiving source code already lowered to standard ESM. If a preceding transpiler (such as Babel, ts-loader, or an esbuild setting) strips comments, both `@virtualize` and `@virtualize-file` are lost, and annotated mode is skipped.

Workarounds:

- Keep comments in preceding transforms;
- Or switch to the default `"whole-file"` `include` (optionally combined with `functionName`);
- TypeScript / JSX / Vue variant files are more likely to have comments stripped during transpilation, so prefer `include` whole-file mode for them.

## Frequently asked questions

| Question                                                              | Answer                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What is the difference between `@native` and no directive?            | When `selection: "auto"` and the source contains `@virtualize`, both have the same effect (neither is selected). When there is no `@virtualize` at all, functions without directives become full candidates, while `@native` does not exclude them (because no function is selected anyway). `@native` is mainly used to mark intent explicitly. |
| Can it be used on class methods?                                      | Yes, write it before the class method, but be aware the comment may or may not be preserved by the preceding transpiler.                                                                                                                                                                                                                         |
| Can it be used on arrow functions?                                    | Yes, write it before the arrow function assignment statement.                                                                                                                                                                                                                                                                                    |
| Can `/* @virtualize-file */` and `/* @virtualize */` appear together? | Yes, but their semantics differ: the file-level directive virtualizes the whole file, while the function-level directive selects only individual functions. They do not conflict, but there is no cumulative effect.                                                                                                                             |

## Related links

- [Getting Started](./getting-started.md) - Installation and the first virtualized output
- [Build Plugins](./plugin.md) - Vite / Rollup / Rolldown / Webpack / Rspack / esbuild integration
- [Programmatic API](./api.md) - `obfuscate()` options `selection` and `functionName`
- [FAQ](./faq.md) - Which code cannot be virtualized
