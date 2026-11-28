#!/usr/bin/env bun
// compare.ts — ef vs effect-handlers-bench (OCaml/Koka/Effekt) benchmark harness.
//
// Reproduces the 2026-11-15 comparison from the repo: builds the suite's
// docker images and compiled binaries, precompiles ef wasm modules from the
// repo benchmarks, runs hyperfine, and prints the comparison tables.
//
// Usage:
//   compare.ts                 # full run: Table B (same inputs) + Table A (suite inputs)
//   compare.ts --quick         # 3 runs instead of 10, Table B only
//   compare.ts --no-docker     # skip compiled systems; ef backends only
//   compare.ts --std           # Table A only
//   compare.ts --bench a b ..  # subset of benchmarks
//
// Environment:
//   EFBENCH_HOME  work dir for clone/images/builds (default /tmp/efbench)
//
// Notes:
//   - Effekt's Dockerfile installs openjdk-19-jre, which Ubuntu 22.04 never
//     shipped (apt exits 100) — auto-patched to openjdk-17-jre on clone.
//   - Koka's resume_nontail at n=20000 segfaults under an 8 MB stack; std
//     runs execute hyperfine under `ulimit -s unlimited`.
//   - Suite benchmark names differ: ef's fib_recursive is the suite's
//     fibonacci_recursive. Effekt lacks generator/handler_sieve.
//   - ef-int runs at smaller "interp" inputs; report.ts rescales its column
//     using ocaml's measured scaling factor between the two input levels.
import {copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {BENCHES, argvOf, isEffektSingleArg, type Bench} from "./benches.ts";

const REPO = join(import.meta.dir, "../..");
const EB = process.env["EFBENCH_HOME"] ?? "/tmp/efbench";
const HF_VERSION = "1.19.0";
const IMG = "effecthandlers/effect-handlers";

let runs = 10;
let mode: "full" | "quick" | "std" = "full";
let docker = true;
let benches: Bench[] = BENCHES;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--quick") { runs = 3; mode = "quick"; } 
  else if (a === "--std") mode = "std";
  else if (a === "--no-docker") docker = false;
  else if (a === "--bench") {
    benches = [];
    for (i++; i < argv.length && !argv[i].startsWith("--"); i++) {
      const b = BENCHES.find((x) => x.name === argv[i]);
      if (b === undefined) { console.error(`unknown bench: ${argv[i]}`); process.exit(2); }
      benches.push(b);
    }
    i--;
  } else if (a === "-h" || a === "--help") {
    console.log(readFileSync(import.meta.path, "utf8").match(/\/\/ Usage:[\s\S]*?(?=\nimport )/)![0]);
    process.exit(0);
  } else { console.error(`unknown option: ${a}`); process.exit(2); }
}

const log = (m: string) => console.log(`== ${m}`);
const die = (m: string): never => { console.error(`error: ${m}`); process.exit(1); };

function sh(cmd: string[], quiet = false): number {
  const r = Bun.spawnSync({cmd, stdout: quiet ? "pipe" : "inherit", stderr: quiet ? "pipe" : "inherit"});
  return r.exitCode;
}
const shOut = (cmd: string[]): string | null => {
  const r = Bun.spawnSync({cmd, stdout: "pipe", stderr: "pipe"});
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};

// ---------------------------------------------------------------- deps
for (const tool of ["git", "python3"]) {
  if (shOut(["which", tool]) === null) die(`${tool} not found`);
}
if (docker && shOut(["which", "docker"]) === null) die("docker not found (or rerun with --no-docker)");
for (const d of ["bin", "pre", "results"]) mkdirSync(join(EB, d), {recursive: true});

let HF: string;
if (shOut(["which", "hyperfine"]) !== null) {
  HF = "hyperfine";
} else {
  HF = join(EB, "hyperfine");
  if (!existsSync(HF)) {
    log(`downloading hyperfine ${HF_VERSION}`);
    sh(["bash", "-c",
      `curl -sL "https://github.com/sharkdp/hyperfine/releases/download/v${HF_VERSION}/hyperfine-v${HF_VERSION}-x86_64-unknown-linux-gnu.tar.gz" | tar xz -C "${EB}" --strip-components=1 "hyperfine-v${HF_VERSION}-x86_64-unknown-linux-gnu/hyperfine"`]);
  }
  if (!existsSync(HF)) die("failed to obtain hyperfine");
}

// ---------------------------------------------------------------- suite clone
const EH = join(EB, "ehb");
if (!existsSync(join(EH, "systems"))) {
  log("cloning effect-handlers-bench");
  if (sh(["git", "clone", "--depth", "1", "https://github.com/effect-handlers/effect-handlers-bench", EH]) !== 0) {
    die("clone failed");
  }
}
const effektDockerfile = join(EH, "systems/effekt/Dockerfile");
if (existsSync(effektDockerfile)) {
  const df = readFileSync(effektDockerfile, "utf8");
  if (df.includes("openjdk-19-jre")) {
    writeFileSync(effektDockerfile, df.replaceAll("openjdk-19-jre", "openjdk-17-jre"));
    log("patched effekt Dockerfile (openjdk-19-jre is not in ubuntu 22.04)");
  }
}

// ---------------------------------------------------------------- docker images + binaries
const haveImg = (tag: string) => sh(["docker", "image", "inspect", tag], true) === 0;

if (docker) {
  if (!haveImg(`${IMG}:base`)) {
    log("building docker image base");
    sh(["docker", "build", "--build-arg", `UID=${process.getuid?.() ?? 1000}`,
        "--build-arg", `GID=${process.getgid?.() ?? 1000}`, "-t", `${IMG}:base`, join(EH, "systems")]);
  }
  for (const sys of ["ocaml", "koka", "effekt"]) {
    if (!haveImg(`${IMG}:${sys}`)) {
      log(`building docker image ${sys}`);
      sh(["docker", "build", "-t", `${IMG}:${sys}`, join(EH, "systems", sys)]);
    }
    for (const b of benches) {
      if (sys === "effekt" && !b.hasEffekt) continue;
      const dst = join(EB, "bin", `${sys}-${b.suite}`);
      if (!existsSync(dst)) {
        log(`building ${sys}/${b.suite}`);
        if (sh(["docker", "run", "--rm", "-v", `${EH}:/source`, `${IMG}:${sys}`,
                "make", "-C", `/source/benchmarks/${sys}/${b.suite}`, "build"]) !== 0) {
          die(`${sys}/${b.suite} build failed`);
        }
        copyFileSync(join(EH, "benchmarks", sys, b.suite, "main"), dst);
      }
    }
  }
}

// ---------------------------------------------------------------- ef sources + wasm
// ef benchmark files read their input from args() (program args) with the
// suite's large input as the hardcoded default. The table's input levels
// pass as program args: wasm inputs (ef-wasm rows) and interp inputs
// (ef-int rows).

log("precompiling ef wasm modules (ef wasm: self-contained binaries)");
for (const b of benches) {
  if (sh(["bun", join(REPO, "compiler/cli.ts"), "wasm",
          join(REPO, "benchmarks", `${b.name}.ef`), join(EB, "pre", `${b.name}.wasm`)]) !== 0) {
    die(`precompile failed: ${b.name}`);
  }
}

// Cross-check ef's output against the ocaml reference at the same input
// (skipped under --no-docker). Mismatch aborts the run.
if (docker) {
  for (const b of benches) {
    const oc = shOut([join(EB, "bin", `ocaml-${b.suite}`), ...argvOf(b, "wasm")]);
    // ef runwasm on the prebuilt module: compiles nothing (binaryen never
    // loads), so the cross-check exercises only the runtime host.
    const ef = shOut(["bun", join(REPO, "compiler/cli.ts"), "runwasm", join(EB, "pre", `${b.name}.wasm`),
      ...argvOf(b, "wasm")]);
    if (oc !== ef) die(`output mismatch on ${b.name}: ocaml='${oc}' ef='${ef}'`);
  }
  log("output cross-check vs ocaml: all match");
}

// ---------------------------------------------------------------- hyperfine
function hb(csv: string, cmds: string[], unlimitedStack = false): boolean {
  const args = ["--warmup", "1", "--runs", String(runs), "--style", "none", "--export-csv", csv, ...cmds];
  const r = unlimitedStack
    // koka's resume_nontail at n=20000 overflows an 8 MB stack
    ? Bun.spawnSync({cmd: ["bash", "-c", "ulimit -s unlimited 2>/dev/null || true; exec \"$0\" \"$@\"", HF, ...args],
                     stdout: "ignore", stderr: "inherit"})
    : Bun.spawnSync({cmd: [HF, ...args], stdout: "ignore", stderr: "inherit"});
  return r.exitCode === 0;
}

if (mode !== "std") {
  for (const b of benches) {
    const w = argvOf(b, "wasm");
    // effekt triples takes a single argument
    const effW = isEffektSingleArg(b) ? [w[0]] : w;
    const cmds: string[] = [];
    if (docker) {
      cmds.push(`${join(EB, "bin", `ocaml-${b.suite}`)} ${b.wasmIn}`,
                `${join(EB, "bin", `koka-${b.suite}`)} ${b.wasmIn}`);
      if (b.hasEffekt) cmds.push(`${join(EB, "bin", `effekt-${b.suite}`)} ${effW.join(" ")}`);
    }
    // The level's input is passed as program args to the repo file.
    cmds.push(`bun ${join(REPO, "compiler/cli.ts")} runwasm ${join(EB, "pre", `${b.name}.wasm`)} ${b.wasmIn}`,
      `bun ${join(REPO, "compiler/cli.ts")} run ${join(REPO, "benchmarks", `${b.name}.ef`)} ${b.interpIn}`);
    log(`bench ${b.name} (wasm input: ${b.wasmIn})`);
    if (!hb(join(EB, "results", `${b.suite}.csv`), cmds)) {
      log(`WARN: ${b.name} partially failed (see results/${b.name}.csv rows)`);
    }
    if (docker) { // ocaml at the interp input, for rescaling ef-int
      hb(join(EB, "results", `interp-${b.suite}.csv`), [`${join(EB, "bin", `ocaml-${b.suite}`)} ${b.interpIn}`]);
    }
  }
}

if (mode !== "quick") {
  if (!docker) {
    log("skipping Table A (--no-docker)");
  } else for (const b of benches) {
    const s = argvOf(b, "std");
    const effS = isEffektSingleArg(b) ? [s[0]] : s;
    log(`bench ${b.name} (suite input: ${b.stdIn})`);
    if (!hb(join(EB, "results", `std-${b.suite}.csv`),
            [`${join(EB, "bin", `ocaml-${b.suite}`)} ${b.stdIn}`,
             `${join(EB, "bin", `koka-${b.suite}`)} ${b.stdIn}`,
             ...(b.hasEffekt ? [`effekt-${b.suite} ${effS.join(" ")}`] : [])], true)) {
      log(`WARN: std-${b.name} partially failed`);
    }
  }
}

// ---------------------------------------------------------------- report
console.log();
const {report} = await import("./report.ts");
report(join(EB, "results"));
console.log(`\nCSVs: ${join(EB, "results")}/`);
