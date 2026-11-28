// builtins: the runtime half of the builtin table — impls for the
// declarative rows in builtin_table.ts (values, plain fns, effect interps).
// The CPS natives (map/each/flatmap — they call ef closures) live in the
// interpreter instead, their only dependency being eval.ts's apply.
// Adding a builtin means one entry there plus one impl row here (natives:
// one impl row in eval.ts).
import {readFileSync, writeFileSync} from "node:fs";
import {BUILTIN_TABLE} from "./builtin_table.ts";
import {Env, OPS, num, show, asSlice, mkSlice, sliceElems, type Cont, type Native, type Outcome, type Value} from "./env.ts";
import {errIndexOOB, errSubRangeOOB, OP_NEG, OP_NOT} from "./ops.ts";
import {type Unifier, type Type} from "./frontend/unify.ts";
import type {EffectSig} from "./frontend/types.ts";

type Builtin =
  // A plain builtin: lifted to a runtime native as `k(fn(...args))`. `t` is its
  // checker signature — a thunk for polymorphic builtins (fresh vars per use).
  | {
    kind: "fn",
    name: string,
    t: Type | ((u: Unifier) => Type),
    pnames?: string[], // display-only param names — LSP hover text
    fn: (...args: Value[]) => Value,
  }
  // A builtin value: bound in the runtime env as the value itself (`fn()`),
  // not as a native fn. `t` is its non-function checker type.
  | {
    kind: "value",
    name: string,
    t: Type | ((u: Unifier) => Type),
    fn: Value,
  }
  // A run-scoped fn (RUN_FNS): its value closes over the run's program
  // args, so the merged entry carries the factory and builtinValue applies
  // it per seeding from the seeders' `args` parameter.
  | {
    kind: "run",
    name: string,
    t: Type | ((u: Unifier) => Type),
    pnames?: string[],
    fn: (argv: string[]) => Value,
  }
  // A builtin effect: declared to the checker via `sig`, and given a default
  // host interpretation used by `runTop` when left unhandled.
  | {
    kind: "effect",
    name: string,
    sig: EffectSig,
    interp: (args: Value[], k: Cont) => Outcome,
  }
;

function lift(fn: (...a: Value[]) => Value): Native {
  return {tag: "native", fn: (args, k) => k(fn(...args))};
}

// The runtime value for one non-effect builtin: `kind: "value"` binds as
// the value itself (PI), `kind: "fn"` lifts to a CPS native, `kind: "run"`
// closes over the run's args — so runtime binding matches the checker,
// which binds every non-effect builtin by its `t`.
function builtinValue(b: Exclude<(typeof builtins)[number], {kind: "effect"}>, args: string[]): Value {
  if (b.kind === "value") return b.fn;
  if (b.kind === "run") return lift(() => b.fn(args));
  return lift(b.fn);
}

export function globalEnv(refs?: Set<string>): Env {
  const g = new Env(null);
  for (const [s, f] of OPS) g.vars.set(s, lift(f));
  g.vars.set(OP_NEG, lift(a => typeof a === "bigint" ? -a : -num(a)));
  g.vars.set(OP_NOT, lift(a => a === false || a === null));
  // Named builtins and their impls come from the one table above.
  // With `refs`, only referenced builtins bind — exec seeds missing ones
  // incrementally per call, matching the wasm module's tree-shaken builtin
  // table; without, all bind.
  for (const b of builtins) {
    if (b.kind === "effect" || (refs !== undefined && !refs.has(b.name))) continue;
    // []: globalEnv's all-bindings path serves the table audit's name
    // comparison; per-run envs bind through seedBuiltins, which carries the
    // run's args for the run-scoped rows.
    g.vars.set(b.name, builtinValue(b, []));
  }
  return g;
}

// seedBuiltins: bind builtin names in `refs` that `env` doesn't define yet.
// exec calls this per program/REPL line so a later line can reference a
// builtin no earlier line used; existing bindings are never overwritten (a
// user `let` shadows the builtin for its whole lifetime). `args` is the
// run's program args, closing into the run-scoped rows' values.
export function seedBuiltins(env: Env, refs: Set<string>, args: string[] = []): void {
  for (const b of builtins) {
    if (b.kind === "effect" || !refs.has(b.name) || env.vars.has(b.name)) continue;
    env.vars.set(b.name, builtinValue(b, args));
  }
}

// Run-scoped fns: impls whose value depends on the run's program args, so
// they cannot be static rows like FN_IMPLS — globalEnv/seedBuiltins
// construct their values per runtime env from the `args` parameter.
const RUN_FNS: Record<string, (argv: string[]) => Value> = {
  args: (argv) => mkSlice(argv),
};

// Impls keyed by builtin name, one row per table entry (analysis.test.ts's
// IMPL_KEYS audit pins the name sets together per kind). Plain fns lift to
// runtime natives as `k(fn(...args))`; values bind as the value itself;
// effect interps are CPS functions.
const FN_IMPLS: Record<string, (...args: Value[]) => Value> = {
  sub: (xs, fv, tv) => {
    // Zero-copy view of [from, to): shares the backing, offset shifts.
    const s = asSlice(xs);
    const from = num(fv), to = num(tv);
    if (from < 0 || to < from || to > s.len)
      throw new Error(errSubRangeOOB(from, to, s.len));
    return mkSlice(s.data, s.off + from, to - from);
  },
  concat: (a, b) =>
    // Append: always a fresh backing — the only way a slice grows, and it
    // never aliases its operands.
    mkSlice([...sliceElems(asSlice(a)), ...sliceElems(asSlice(b))]),
  flat: xs => {
    const out: Value[] = [];
    for (const inner of sliceElems(asSlice(xs))) {
      // Scalar passthrough (JS flat parity — a resumed scalar can flow
      // back through a map-like land path); slices contribute their window.
      if (inner !== null && typeof inner === "object" && inner.tag === "slice")
        out.push(...sliceElems(inner));
      else out.push(inner);
    }
    return mkSlice(out);
  },
  len: xs => BigInt(asSlice(xs).len),
  // Strings are UTF-8: strlen counts bytes (the wasm $STR array's length).
  strlen: s => BigInt(Buffer.byteLength(s as string)),
  cos: a => Math.cos(num(a)),
  sin: a => Math.sin(num(a)),
  abs: a => Math.abs(num(a)),
  round: a => BigInt(Math.round(num(a))),
  sqrt: a => Math.sqrt(num(a)),
  range: (a, b, c) => {
    const s = num(a), e = num(b), st = num(c);
    const n = st === 0 ? 0 : Math.max(0, Math.ceil((e - s) / st));
    // Declared [TI64] — elements are BigInts like every i64 value.
    return mkSlice(Array.from({length: n}, (_, k) => BigInt(s + k * st)));
  },
  char: a => String.fromCodePoint(num(a) | 0),
  number: a => parseFloat(a as string),
  // Declared [TU8] — elements are plain JS numbers masked to a byte.
  bytes: a => mkSlice(Array.from(Buffer.from(a as string, "utf8"), b => b & 255)),
  get: (xs, i) => {
    const s = asSlice(xs);
    const idx = num(i);
    if (idx < 0 || idx >= s.len || !Number.isInteger(idx))
      throw new Error(errIndexOOB("get", idx, s.len));
    return s.data[s.off + idx]!;
  },
  set: (xs, i, v) => {
    // Strictly in-window write through the view into the shared backing —
    // growth is concat's job only.
    const s = asSlice(xs);
    const idx = num(i);
    if (idx < 0 || idx >= s.len || !Number.isInteger(idx))
      throw new Error(errIndexOOB("set", idx, s.len));
    s.data[s.off + idx] = v;
    return null;
  },
};

const VALUE_IMPLS: Record<string, Value> = {PI: Math.PI};

// The builtin effects' default CPS interpretations. eval.ts's runTop
// consumes these directly for unhandled effects; the host derivation below
// derives the wasm-side direct shape from them.
// Synchronous sleep for the `Wait` host, portable across runtimes.
// Atomics.wait blocks the thread without spinning on Node/Bun main threads;
// the Date.now spin covers environments where SharedArrayBuffer or
// main-thread Atomics.wait is unavailable (browser main threads).
function sleepSync(secs: number): void {
  const ms = secs * 1000;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

const INTERPS: Record<string, (args: Value[], k: Cont) => Outcome> = {
  Read: (args, k) => k(readFileSync(args[0] as string, "utf8")),
  Write: (args, k) => {
    const path = args[0] as string;
    // A [u8] slice is raw bytes (one per element) — the binary-write path
    // for formats like PNG; text goes through `bytes(s)`.
    const s = asSlice(args[1]);
    const bytes = Buffer.alloc(s.len);
    for (let i = 0; i < s.len; i++) bytes[i] = num(s.data[s.off + i]);
    writeFileSync(path, bytes);
    return k(null);
  },
  Println: (args, k) => {
    console.log(show(args[0] ?? null));
    return k(null);
  },
  Out: (args, k) => {
    process.stdout.write(args[0] as string);
    return k(null);
  },
  Exit: args => process.exit(num(args[0])),
  Wait: (args, k) => {
    sleepSync(num(args[0]) * 1000);
    return k(null);
  },
  Random: (_args, k) => k(Math.random()),
};

// Audit surface for analysis.test.ts: the impl keys per kind, so the test
// can catch an impl row whose key has no matching table row — orphaned
// dead code the lookups in `builtins` would never reach. The reverse gap
// (a table row with no impl row) throws at init in `builtins` below.
// (CPS natives audit against eval.ts's NATIVE_IMPLS instead; the fn keys
// union the static FN_IMPLS rows and the run-scoped RUN_FNS rows.)
export const IMPL_KEYS: {
  fn: string[], value: string[], effect: string[],
} = {
  fn: [...Object.keys(FN_IMPLS), ...Object.keys(RUN_FNS)],
  value: Object.keys(VALUE_IMPLS),
  effect: Object.keys(INTERPS),
};

// An impl lookup must resolve: a table row with no impl row throws here at
// module init, so adding a builtin cannot forget its host row.
function impl<T>(row: T | undefined, name: string): T {
  if (row === undefined) throw new Error(`builtin ${name}: missing impl row in builtins.ts`);
  return row;
}

// The one shared runtime table: declarative rows from builtin_table.ts plus
// the impls above, keyed by name. Polymorphic `t` thunks instantiate fresh
// vars per use, so entries are immutable and safe to share across programs.
// Native rows are skipped: they call ef closures, so their impls (and env
// binding, per exec) live in backend/interpreter/eval.ts. Run-scoped fn
// rows (RUN_FNS) merge as `kind: "run"` entries — their values construct
// per seeding.
const builtins: Builtin[] = BUILTIN_TABLE.flatMap((d): Builtin[] => {
  switch (d.kind) {
    case "fn": return d.name in RUN_FNS
      ? [{...d, kind: "run", fn: impl(RUN_FNS[d.name], d.name)}]
      : [{...d, fn: impl(FN_IMPLS[d.name], d.name)}];
    case "value": return [{...d, fn: impl(VALUE_IMPLS[d.name], d.name)}];
    case "native": return [];
    case "effect": return [{...d, interp: impl(INTERPS[d.name], d.name)}];
  }
});

// The builtin effects' two host shapes, derived here from the effect rows
// of `builtins` (table rows × the INTERPS impls above): `builtinInterps` is
// the CPS shape eval.ts's runTop consumes for unhandled effects;
// `builtinEffectHosts` is the direct shape wasm_run.ts's hostFor adapter
// wraps into deliveries ((args, k) => k(bi(args))). Soundness of the direct
// shape: every INTERPS interp calls k exactly once and synchronously (Exit
// terminates the process instead of calling k), so the wrapper only ever
// unwraps an already-delivered outcome. Both consts are entry-order safe
// because they live in the same module as the `builtins` array they read
// (deriving them in eval.ts instead would be TDZ-sensitive there, since
// builtins.ts imports eval.ts back).
const effectRows = builtins.filter(b => b.kind === "effect");
export const builtinInterps: Record<string, (args: Value[], k: Cont) => Outcome> =
  Object.fromEntries(effectRows.map(b => [b.name, b.interp]));
export const builtinEffectHosts: Record<string, (args: Value[]) => Value> =
  Object.fromEntries(effectRows.map(b => [b.name, (args: Value[]): Value => {
    const out = b.interp(args, v => ({tag: "done", value: v}));
    if (out.tag !== "done")
      throw new Error(`builtin effect ${b.name} suspended`);
    return out.value;
  }]));

// Display-only param names for a builtin fn (LSP hover), read off the
// declarative table rows so every kind resolves — including the natives
// whose impls live in eval.ts. Adding a builtin stays a one-entry change
// in builtin_table.ts; this is just the name → names lookup.
// Value/effect rows have no `pnames`.
export function builtinParamNames(name: string): string[] | undefined {
  const d = BUILTIN_TABLE.find(d => d.name === name);
  return d !== undefined && "pnames" in d ? d.pnames : undefined;
}
