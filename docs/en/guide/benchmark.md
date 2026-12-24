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

- **VM Time**: Total time (ms) for the VM to execute 5000 iterations, lower is better.
- **Native Time**: Native JS execution time for the same logic (ms), as reference baseline.
- **Slowdown**: VM / Native slowdown multiplier, closer to 1 is better.
- **Output Size**: Virtualized product output size (bytes).

## Data Updates

Benchmark data is automatically updated by GitHub Actions after every push to the `main` branch, keeping only the last 100 commits.
