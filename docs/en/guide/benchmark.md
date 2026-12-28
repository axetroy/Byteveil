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

- **Slowdown** (default): VM / Native slowdown multiplier, closer to 1 is better. Shared CI runners affect both VM and native timings equally; the ratio cancels machine variance and better reflects real performance trends.
- **VM Time**: Time (ms) for the VM to execute a nominal 5000 iterations, lower is better. Absolute values are sensitive to runner speed.
- **Native Time**: Native JS execution time for the same logic (ms), as reference baseline.
- **Output Size**: Virtualized product output size (bytes).

## Data reliability

- Each CI record carries a measurement protocol (`protocol`). Lines break with a "Protocol change" marker wherever the protocol changes, never connecting incomparable measurements.
- Single-point spikes several times higher than both neighboring measurements are flagged as `outlier` and excluded from lines and Y-axis bounds; raw values remain visible on hover. Sustained regressions are not hidden.

## Data Updates

Benchmark data is automatically updated by GitHub Actions after every push to the `main` branch, keeping only the last 100 commits.
