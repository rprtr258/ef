#!/usr/bin/env bun
// Benchmark timing over benchmarks/*.ef at the parity-test inputs, through
// the CLI (run + runwasm), one measured repetition each. The inputs are
// bench_inputs.ts's table (the same one parity.test.ts asserts against).
import {readdirSync} from "node:fs";
import {join} from "node:path";
import {BENCH_ARGS} from "../backend/bench_inputs.ts";

const dir = process.argv[2] ?? "benchmarks";
const cli = join(import.meta.dir, "../cli.ts");
const root = process.cwd();

function time(args: string[]): number {
  const t0 = performance.now();
  const p = Bun.spawnSync(["bun", cli, ...args], {cwd: root, stdout: "ignore", stderr: "ignore"});
  const dt = performance.now() - t0;
  return p.exitCode === 0 ? dt : -1;
}

for (const f of readdirSync(dir).sort()) {
  if (!f.endsWith(".ef")) continue;
  const args = BENCH_ARGS[f] ?? [];
  const path = join(dir, f);
  const tR = time(["run", path, ...args]);
  const tW = time(["runwasm", path, ...args]);
  console.log(`${f}\tinterp=${tR.toFixed(0)}ms\twasm=${tW.toFixed(0)}ms`);
}
