---
title: Performance Benchmark
description: Byteveil VM execution performance trend across recent commits, last 100 commits.
---

# Performance Benchmark

This page shows the Byteveil VM execution performance trend across commits. CI automatically runs the benchmark suite after every push to the `main` branch, keeping the last 100 commits.

<BenchmarkTable />

## Benchmark Scenarios

| Scenario                 | Description                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `arithmetic-sum`         | Simple integer accumulation loop (`s += i`), primary beneficiary of accumulator architecture |
| `object-property-access` | Nested object property access, beneficiary of GET_PROPERTY inlining                          |
| `array-sum`              | Array index traversal accumulation                                                           |
| `nested-loop`            | Nested loop multiplication accumulation (matrix multiplication shape)                        |
| `string-concat`          | String concatenation in loop                                                                 |
| `recursive-fib`          | Recursive Fibonacci, frame creation / operand stack overhead                                 |
| `conditional-branch`     | Conditional branch (if-else)                                                                 |
| `logical-ops`            | Logical operations (&&,                                                                      |        | , !) |
| `closure-capture`        | Closure capture, environment chain / Cell allocation                                         |
| `exception-throw`        | throw/catch/finally in loop, exception table handlers                                        |
| `deep-recursion`         | Deep recursive calls                                                                         |
| `array-iteration`        | for...of iterator protocol                                                                   |
| `for-in-keys`            | for-in object key enumeration                                                                |
| `for-of-destructure`     | for-of destructuring assignment                                                              |
| `generator-sum`          | Generator function + for...of                                                                |
| `custom-iterator`        | Custom iterator                                                                              |
| `switch-dispatch`        | switch statement branching                                                                   |
| `labeled-break`          | Labeled break                                                                                |
| `do-while-sum`           | do-while loop                                                                                |
| `try-finally`            | try-finally block                                                                            |
| `template-string`        | Template literal                                                                             |
| `regex-match`            | Regular expression matching                                                                  |
| `optional-chain`         | Optional chaining (?.) and nullish coalescing (??)                                           |
| `class-basic`            | Class instance fields / methods                                                              |
| `class-inherit`          | Class inheritance with super                                                                 |
| `class-private`          | Private fields (#count)                                                                      |
| `bitwise-ops`            | Bitwise operations (&                                                                        | ^ >>>) |
| `exponentiation`         | Exponentiation operator (**)                                                                 |
| `default-params`         | Default parameters                                                                           |
| `rest-params`            | Rest parameters (...args)                                                                    |
| `destructuring-param`    | Destructuring parameters                                                                     |
| `arrow-fn`               | Arrow function closure                                                                       |
| `bigint-ops`             | BigInt operations                                                                            |
| `object-spread`          | Object spread {...}                                                                          |
| `array-spread`           | Array spread [...]                                                                           |
| `using-resource`         | using explicit resource management                                                           |
| `arguments-obj`          | arguments object                                                                             |
| `nullish-coalescing`     | Nullish coalescing (??)                                                                      |

## Metrics

- **VM Time**: Total time (ms) for the VM to execute 5000 iterations, lower is better.
- **Native Time**: Native JS execution time for the same logic (ms), as reference baseline.
- **Slowdown**: VM / Native slowdown multiplier, closer to 1 is better.
- **Output Size**: Virtualized product output size (bytes).

## Data Updates

Benchmark data is automatically updated by GitHub Actions after every push to the `main` branch, keeping only the last 100 commits.
