---
title: Performance Benchmark
description: Byteveil VM execution performance trend across recent commits, last 100 commits.
---

# Performance Benchmark

This page shows the Byteveil VM execution performance trend across commits. CI automatically runs the benchmark suite after every push to the `main` branch, keeping the last 100 commits.

<BenchmarkTable />

## Usage

Select any scenarios to overlay them, with Featured / All / Clear shortcuts. Hovering a scenario name highlights its line; hovering the chart snaps to the nearest commit and summarizes all selected scenarios. Use the log scale toggle when values differ by orders of magnitude, and the tabs above to switch metrics.

## Metrics

- **Slowdown** (default): Generated wrapper and warm VM execution time / Native time, closer to 1 is better. The ratio may reduce some machine variance, but does not eliminate it.
- **VM Time**: Time (ms) for the VM to execute a nominal 5000 iterations, lower is better. Absolute values are sensitive to runner speed.
- **Native Time**: Native JS execution time for the same logic (ms), as reference baseline.
- **Output Size**: UTF-8 size of the generated wrapper and bytecode (bytes), excluding the runtime.

## Data reliability

- Each CI record carries a measurement protocol (`protocol`). Lines break with a "Protocol change" marker wherever the protocol changes, never connecting incomparable measurements.
- Single-point spikes several times higher than neighboring measurements of the same protocol are flagged as `outlier` and excluded from lines and Y-axis bounds; raw values remain visible on hover.
- These fixed-input microbenchmarks include result-consumption overhead and do not represent overall application performance. `ir-stack-flow` simulates stack-depth propagation, not the complete IR verifier.
- CI records environment details and individual samples, and uploads the complete result as the `benchmark-samples` artifact for 30 days. Benchmarks currently run only on main and are not an automatic regression gate.

## Data Updates

Benchmark data is automatically updated by GitHub Actions after every push to the `main` branch, keeping only the last 100 commits.
