// benches.ts — the one table describing the compare harness's benchmarks:
// the ef file stem, the upstream suite's name for the same benchmark, and
// the three input levels (wasm input = Table B's ef-wasm row and every
// compiled system's Table A row; interp input = ef-int's row, rescaled by
// report.ts; std input = Table A's suite-standard level). compare.ts and
// report.ts both consume it — adding a benchmark is one entry here plus the
// .ef file and a README row.
//
// Effekt lacks generator/handler_sieve; its triples takes a single
// argument. Both quirks live here so the runners stay table-driven.

export type Bench = {
  /** ef file stem under benchmarks/ */
  name: string,
  /** effect-handlers-bench's name for the same benchmark */
  suite: string,
  /** Table B / ef-wasm input, as program args */
  wasmIn: string,
  /** ef-int's smaller input (report.ts rescales its column) */
  interpIn: string,
  /** Table A's suite-standard input */
  stdIn: string,
  /** Effekt ships this benchmark */
  hasEffekt: boolean,
};

const bench = (name: string, suite: string, wasmIn: string, interpIn: string, stdIn: string,
  hasEffekt = true): Bench => ({name, suite, wasmIn, interpIn, stdIn, hasEffekt});

export const BENCHES: Bench[] = [
  bench("countdown", "countdown", "10000000", "1000000", "200000000"),
  // the suite calls it fibonacci_recursive
  bench("fib_recursive", "fibonacci_recursive", "36", "24", "42"),
  bench("product_early", "product_early", "20000", "1000", "100000"),
  bench("iterator", "iterator", "8000000", "1000000", "40000000"),
  bench("nqueens", "nqueens", "10", "8", "12"),
  bench("generator", "generator", "23", "17", "25", false),
  bench("tree_explore", "tree_explore", "12", "10", "16"),
  bench("triples", "triples", "300 300", "150 150", "300 300"),
  bench("parsing_dollars", "parsing_dollars", "5000", "1000", "20000"),
  bench("resume_nontail", "resume_nontail", "2000", "400", "20000"),
  bench("handler_sieve", "handler_sieve", "20000", "5000", "60000", false),
];

// Effekt's triples runner takes one argument (the bound, both dims).
export const isEffektSingleArg = (b: Bench): boolean => b.name === "triples";

// The system's input for one benchmark, split into argv words.
export const argvOf = (b: Bench, level: "wasm" | "interp" | "std"): string[] =>
  (level === "wasm" ? b.wasmIn : level === "interp" ? b.interpIn : b.stdIn).split(" ");
