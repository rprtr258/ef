# Benchmark baseline methodology

The dated result table lives in the root [README](../../README.md#benchmarks);
this file is the reference for how those numbers are produced and how
`report.ts` consumes them.

## Pipeline

1. `compare.ts <bench>` runs one benchmark through every system with
   [hyperfine](https://github.com/sharkdp/hyperfine) (10 runs, warmup) and
   writes `results/<bench>.csv` (ef-wasm + ef-int at ef-wasm's input) and
   `results/std-<bench>.csv` (ocaml/koka/effekt at the suite-standard input).
   Inputs per row come from the table in `compare.ts`; OCaml 5.3 + multicont,
   Koka 2.4, Effekt 0.2.1/mlton (see the upstream
   [effect-handlers-bench](https://github.com/effect-handlers/effect-handlers-bench)).
2. `report.ts <results-dir>` aggregates the CSVs:
   - **Table B** (`results/<bench>.csv`): every system at the ef-wasm input.
   - **Table A** (`results/std-<bench>.csv`): compiled systems at the
     suite-standard input.
   - `results/interp-<bench>.csv` holds ocaml at the ef-interp input, from
     which the ef-int column is rescaled to the wasm input (no linearity
     assumed — OCaml's own measured scaling factor between the two inputs is
     the multiplier). Rescaled ef-interp values are marked `~` in the README.

## Conventions

- One x86_64 Linux host, mean seconds over 10 hyperfine runs, dated in the
  README table. Re-runs replace the table and the date together.
- ef's wasm backend is precompiled ahead of time; only instantiation +
  execution are timed (~0.1 s bun host startup included). ef-int runs the
  interpreter directly.
- Adding a benchmark means adding its row to the input table in
  `compare.ts`, the `BENCHES`/`STD_IN` tables in `report.ts`, and a README
  row — the inputs mirror the parity suite's per-benchmark args.
