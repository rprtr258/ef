// bench_inputs.ts — the parity-size program args for benchmarks/*.ef, one
// row per benchmark file. parity.test.ts's BENCHMARKS table must agree
// (asserted there), and compiler/scripts/time_benchmarks.ts times through
// these same inputs — one table, so adding a benchmark or changing an
// input lands once.
export const BENCH_ARGS: Record<string, string[]> = {
  "boy.ef": [],
  "countdown.ef": ["1000"],
  "fib.ef": [],
  "fib_recursive.ef": ["15"],
  "forward.ef": [],
  "generator.ef": ["10"],
  "handler_sieve.ef": ["500"],
  "handlers.ef": [],
  "iterator.ef": ["1000"],
  "loop.ef": ["100000"],
  "nqueens.ef": ["6"],
  "parsing_dollars.ef": ["100"],
  "product_early.ef": ["100"],
  "ray.ef": [],
  "resume_nontail.ef": ["50"],
  "sieve.ef": [],
  "tree_explore.ef": ["8"],
  "triples.ef": ["50", "50"],
};
