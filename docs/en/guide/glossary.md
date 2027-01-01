# Glossary

This page explains common terms used in Byteveil documentation, in plain English that JavaScript developers can understand. If you're new to bytecode virtualization, start here.

For usage and troubleshooting questions, see [FAQ](./faq.md).

## What is Byteveil?

Simply put, Byteveil is a **JavaScript bytecode virtualization engine**. It compiles your JavaScript functions into custom bytecode, then generates a small virtual machine to run that bytecode.

The output is still a normal `.js` file that runs in browsers or Node.js, but the logic inside is no longer raw JavaScript source—it's a sequence of bytecode instructions that static analysis tools struggle to read directly.

> **Note**: Byteveil is not an encryption tool and does not provide cryptographic secrecy. Its goal is to **raise the cost of static analysis**, making attackers spend more time understanding your logic.

## Common Terms

### Virtualization

Translating JavaScript code into bytecode, then executing it through a small virtual machine instead of letting the JavaScript engine run the original source directly.

Think of it like this: original code is like instructions written in Chinese. After virtualization, those instructions are translated into a "code table" that only a specific machine can read, and that "machine" (the virtual machine) executes them.

### Bytecode

Bytecode is an intermediate compiled form—neither machine code (which the CPU executes directly) nor original JavaScript source. It's a compact sequence of numbers representing low-level operations like "push a number", "add", "jump".

In Byteveil, bytecode is embedded in the output file and executed by the Runtime.

### Stack VM

A virtual machine architecture that works like a stack: push data onto the top of the stack, pop data from the top for calculation, then push the result back.

For example, calculating `1 + 2`:

1. Push `1` onto the stack
2. Push `2` onto the stack
3. Execute "add": pop the top two numbers, add them, push result `3` back onto the stack

Byteveil's VM is stack-based—all operations pass data through the stack.

### IR (Intermediate Representation)

Source Code → IR → Bytecode is the middle step. IR is an abstract, machine-independent representation that makes it easier for the compiler to optimize and check.

In Byteveil, source code is first converted to IR, optimized, then compiled to bytecode. IR lets the compiler check and optimize code at separate stages without dealing with complex bytecode directly.

### Basic Block / CFG

IR splits a function into **basic blocks**: straight-line instruction sequences with no jumps entering or leaving in the middle, ending in a terminator such as a jump, branch, return, or throw. Blocks form a control-flow graph (CFG) that includes not only normal edges but also exception-handler and `finally` cleanup edges, which data-flow analyses and optimization passes traverse.

### Scope Analysis

Analyzing where variables are defined and their visibility range. For example, knowing that `let x` is declared inside which curly braces `{}`, and which code can access that `x`.

Byteveil needs accurate scope analysis to compile code into bytecode correctly, avoiding variable name confusion.

### Binding Analysis

Analyzing the mapping between variable names and their actual storage locations (bindings). For example, knowing that `x` points to which memory location or stack slot.

This is crucial for virtualization because bytecode no longer uses variable names—it uses slot indices (e.g., "slot 3") instead.

### Eligibility Analysis

Determining whether a function can be safely virtualized. Not all JavaScript code can be handled by Byteveil, for example:

- `eval()`, `new Function()`: dynamic code that can't be pre-compiled
- `with` statement: changes scope, hard to analyze statically

Eligibility analysis rejects syntax that can't be proven safe, or falls back to native execution.

### Runtime Guard

The second line of defense against dynamic code: compile-time checks first reject statically visible `eval` / `Function` references. If an entry point is only obtained dynamically at runtime (for example `globalThis["ev" + "al"]`), the VM intercepts the call by built-in function identity and throws an `EvalError`. The guard covers common reflection paths identifiable by identity and is not a guarantee against every possible bypass.

### Annotation Directives

Directives written in comments that specify which code to virtualize:

- `/* @virtualize */`: virtualize only the adjacent function
- `/* @virtualize-file */`: virtualize the whole file
- `/* @native */`: keep the function as native code

### Selection

How target functions are chosen for virtualization. `selection: "auto"` (default) selects only annotated functions when the source has annotations, otherwise all functions; `"annotated"` selects only annotated functions. The build plugin does not use this option—its scope comes from `include` and annotations.

### Fallback

What happens when a target function fails to compile. `fallback: "error"` (default) throws an error; `"native"` skips the function, keeps its original JavaScript, and reports a diagnostic.

### Module Body

With `moduleBody: true`, `import` / `export` statements are kept, and the rest of the module's top-level statements are compiled as one target. Useful for protecting the whole top-level logic of a module.

### Host Bindings

Module top-level bindings (variables, functions, etc.) referenced by a virtualized function. With the default `hostBindings: "bridge"`, getter / setter accessors are generated in module scope so bytecode can read and write these bindings; `"off"` disables the bridge, and `"error"` rejects such references. Local variables of an outer function cannot be bridged.

### Aggregate

With `aggregate: "module"`, multiple target functions in the same file are compiled into one bytecode container that shares a constant pool and a single runtime instance; the default `"function"` compiles each function separately.

### Instruction Fusion

Merging multiple simple bytecode instructions into one complex instruction, to reduce bytecode size and execution overhead.

For example, merging "load constant 1", "load constant 2", "add" into a single "load constant 3" instruction.

### Peephole Optimization

Local equivalence rewrites over a small window of adjacent instructions, such as merging `load-local a; store-local b` into a copy instruction, or `push-const k; return` into `RETURN_CONST`. Compared with instruction fusion: fusion is the general idea of combining several simple instructions into one complex instruction, while peephole optimization specifically refers to this kind of local window matching. It runs both on IR and during bytecode emission.

### Constant Folding

Evaluating constant operations at compile time and replacing several instructions with a single `push-const`. For example, `push-const 1; push-const 2; add` folds into `push-const 3`. Folding happens only when JavaScript semantics can be reproduced exactly; operations involving object identity, possible throws, or user code are skipped.

### Constant Propagation

A forward data-flow analysis across basic blocks that tracks whether a slot holds the same literal value on every reaching path, providing facts for constant folding and dead store elimination. Captured bindings, parameters of functions with mapped `arguments` in sloppy mode, object constants with identity, and exception-handler entries are never treated as constants.

### Dead Store Elimination

Removing writes to a slot whose value is never read afterwards (turning `store-local` into a stack-only `pop`), usually paired with constant propagation to clean up redundant writes left after folding.

### Scalar Replacement

When compile-time analysis proves a local object or array literal cannot escape (not captured by a closure, only read through fixed constant properties or indices), its allocation is removed and its fields are placed directly into separate temporary slots. Array spreads such as `[...[...]]` also keep a runtime guard in case built-in iterators have been tampered with.

### Function Inlining

Expanding a small callee's body directly at the call site, saving call overhead and allowing optimizations like constant propagation to continue across function boundaries. Besides ordinary small functions, this includes one-level self-recursive expansion with constant-argument specialization.

### Loop-Invariant Code Motion (LICM)

Moving pure expressions whose results do not change across iterations out of a loop into its preheader, avoiding repeated computation. Only shapes whose semantics—including throw timing—can be proven unchanged are hoisted, using versioned guards when necessary.

### Loop Plan (`LOOP_PLAN`)

Whole-loop fusion for simple counted loops (`for`, `do...while`, fast-path array `for...of`, etc.): at compile time, the loop header condition and step are encoded as a plan string in the constant pool. At runtime, a single opcode dispatch enters a tight JS `while` loop that runs all iterations without per-iteration dispatch or operand decoding. Straight-line loop bodies are further encoded as a **program plan** made of mini instructions. A plan stores only physical slot numbers and inlined constants, never constant-pool indices, so constant pool shuffle cannot invalidate it; execution still uses ordinary JS code and does not rely on `eval` / `new Function`.

### Constant Pool

Constants used by bytecode (strings, numbers, function names, etc.) are stored in one table, and instructions access them by index. Keeping them separate shrinks instructions and makes reordering or compression easier.

### Constant Pool Shuffle

Reordering the constants (strings, numbers, etc.) used in bytecode, scrambling their original order to make reverse engineering harder. Enabled by default with a reproducible permutation derived from `seed`; disable with `obfuscation.constantPoolShuffle: false`.

### Logical / Physical Opcode

A logical Opcode is the readable instruction number emitted by the compiler, used for disassembly, validation and debugging. A physical Opcode is the actual number written to the output after mapping with `seed`. The same bytecode can map to different physical numbers.

### Opcode Randomization

Remapping instruction codes (Opcodes) based on a seed, so different builds produce different instruction sets, making it harder for attackers to recognize instruction meanings.

### Runtime

The code that interprets and executes bytecode. It contains the stack VM and feature processors.

By default a `module` output imports the runtime via `import { createRuntime } from "byteveil/runtime"`, which the bundler resolves. You can also pass runtime source explicitly (`runtime: { mode: "inline", source }`) to embed it in the output, making the product self-contained with no additional dependencies.

### Inline Runtime

With `runtime: { mode: "inline", source }`, the bundled runtime source is written directly into the output. The output no longer imports an external runtime and can run on its own; the caller must supply `source`—`obfuscate()` does not bundle it.

### Runtime Feature

Runtime modules that handle specific syntax features, such as classes, iterators and methods.

The default runtime is a single complete entry with all features assembled together; no trimmed variant is produced per output. The `usedOpcodes` set returned by `obfuscate()` can be used to generate a trimmed prototype.

### Feature Handler

A runtime code module responsible for handling specific language features. For example, the iterator feature processor handles `for...of` loops, and the private member feature processor handles `#x` private fields.

### Output / Product

The final file generated after compilation, usually a `.js` file. It contains:

- Virtualized bytecode
- Source patches (replacing original functions with calls to the VM runtime)
- An `import` of the runtime entry, or runtime code when the runtime is embedded explicitly (`inline`)

### Compression (LZSS)

With `compression: true`, the bytecode container payload is compressed with LZSS. It is used only when the result is actually smaller; otherwise the raw payload is kept.

### Source Patch

Replacing the virtualized function body in the original source code with code that calls the VM runtime. For example:

```js
// Original code
function add(a, b) {
  return a + b;
}

// Virtualized code
function add(a, b) {
  return __byteveil.call(0, [a, b], this);
}
```

### IIFE / ESM Output

Two output packaging formats:

- **IIFE (Immediately Invoked Function Expression)**: suitable for direct use in `<script>` tags
- **ESM (ES Module)**: ES module format, suitable for modern build tools (Vite, Webpack, Rollup)

### Named Function Expression (NFE)

A function expression with a name. For example:

```js
const f = function foo() {
  return foo; // The function body can refer to itself via foo
};
```

The NFE name binding is only visible inside the function's own scope; the outside cannot access it by name. In strict mode, assigning to the name throws a `TypeError`; in sloppy mode it is silently ignored.

Byteveil creates a separate binding slot for the NFE name at compile time, and emits an `INIT_FUNCTION_NAME` instruction at function entry to write the current function handle into that slot, implementing name-reference semantics consistent with native JavaScript.

### Disassembly

Turning bytecode back into a readable instruction list that shows logical Opcodes, the constant pool, the function table and jump targets. The CLI `inspect` command and the API `disassemble()` both use the disassembler for development checks and differential testing.

### Differential Testing

A testing method: executing the same code with both "native JavaScript engine" and "Byteveil VM", comparing return values, exceptions, and side effects. If they differ, the virtualization has a semantic error.

Byteveil relies heavily on differential testing to ensure semantic correctness.

### Fuzz Testing

Generating random programs inside the supported subset and comparing native execution with VM execution. Byteveil uses it to find semantic differences in bulk and saves a reproducible case when a mismatch appears.

### Slot

A numbered position in bytecode used to store local variables and parameters. At compile time, each binding (such as `let x` or function parameters) is assigned a fixed slot index. At runtime, `load-local` / `store-local` instructions read and write that slot by index. Bytecode no longer uses variable names—it accesses them via numeric slot indices directly.

### Temporal Dead Zone (TDZ)

The region where `let`, `const`, and `class` declarations cannot be accessed before initialization. For example:

```js
console.log(x); // throws: x is in TDZ
let x = 1;
```

Byteveil marks bindings with a `tdz` flag, and the runtime throws a `ReferenceError` when reading an uninitialized slot, keeping semantics consistent with native JavaScript.

### Protection Flags / Guards

Runtime markers that check whether a binding is still in TDZ or is `const` (corresponding to the `MARK_TEMPORAL_DEAD_ZONE` / `MARK_CONSTANT_BINDING` instructions), keeping read/write timing consistent with native semantics. When compile-time analysis proves a handler path cannot touch an uninitialized or read-only binding, these markers can be omitted to reduce overhead.

### Brand (Private Brand)

An internal marker used for private field (`#x`) access control. When a class defines private fields, the VM stamps instances with the class's "brand". Accessing a private field checks whether the target object carries the corresponding brand. If not (e.g., accessing `#x` on a non-instance object), a `TypeError` is thrown, preventing private members from leaking to objects outside the class.

### Environment Record / Cell

A data structure in the VM representing a scope environment. Each function call creates an environment record containing a set of `Cell`s, each storing a variable's value and initialization state. When closures capture variables, multiple functions can share the same environment record, enabling variable sharing and modification visibility.

### Closure

A combination of a function and its referenced outer variable environment. When a function references variables from an outer scope, and the outer function has already returned, the function can still access those variables. Byteveil creates closures via the `make-closure` instruction and resolves captured variables at runtime through the environment record chain (upvalues).

### VM Frame

The execution context created by the VM when executing a function. A frame contains the operand stack, local slots, instruction pointer (ip), `this` value, environment record, etc. When a function is called, a new frame is pushed; when it returns, the frame is popped. Nested calls form a call stack of frames.

### Exception Table

A table in the bytecode container mapping code ranges `[start, end)` within a function to their exception-handler entries. Handlers are divided into `catch` (normal exceptions) and `finally` (which also receives completion signals). `try/catch/finally`, `using` resource disposal, and iterator closing are all expressed at the bytecode level through this table.

### Completion Signal

An internal VM signal representing an abrupt completion that JS `catch` blocks cannot intercept, typically from a generator's `.return()`. It propagates along the exception table, skips `catch` blocks, triggers only cleanup handlers such as `finally` and iterator closing, and is finally converted by the driver into `{ value, done: true }`.

### Iterator Close

When `for...of` or destructuring exits early (`break`, `return`, `throw`), the specification requires calling `.return()` on an iterator that is not yet exhausted to release resources. Byteveil inserts the corresponding cleanup handlers in IR and bytecode rather than relying on the host engine's unwinding.

### Test262

The official JavaScript language test suite maintained by ECMA International. Byteveil uses a subset of Test262 to verify VM support for various language features.

---

## Related Links

- [Getting Started](./getting-started.md) - Quick start with Byteveil
- [FAQ](./faq.md) - Usage and troubleshooting questions
- [Syntax Support](./supported-syntax.md) - See which syntax can be virtualized
- [Architecture](./architecture.md) - Deep dive into compiler pipeline and runtime architecture
- [Command Line (CLI)](./cli.md) - CLI tool usage
- [Programmatic API](./api.md) - Use Byteveil via Node.js API
