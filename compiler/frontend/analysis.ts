// analysis.ts — frontend analysis passes over a parsed program, shared by
// the wasm backend (tree-shaking, dead host-import elimination, op-table
// seeding) and the interpreter (unhandled-op fail-fast, env seeding).
// Nothing here emits bytecode or touches backend state: pure AST walks over
// the builtin surface tables declared in builtin_table.ts.
//
// Interpreter wiring (implemented):
// - Fail-fast unhandled ops: exec (eval.ts) rejects a program before
//   evaluating anything when a statically performed op has no matching
//   handler in its subtree, is not a builtin effect, and has no interp
//   override. The ops-minus-handled matching itself is NOT an AST walk
//   (one cannot see through `f()` performing an op) — it reuses the
//   checker's own bookkeeping: types.ts threads each top-level item's
//   residual effect row into Checked.unhandled, and exec filters it.
// - Env seeding: newCtx seeds an empty env; exec binds exactly
//   builtinRefs(prog) per call — a later REPL line referencing a previously
//   unused builtin gets it seeded on that line, and existing (user)
//   bindings are never overwritten. env.ts's globalEnv/seedBuiltins do the
//   binding.
// - CLI: `ef types <file>` prints the whole program's result type with the
//   residual top-level effect rows (types.ts Checked.unhandled) as its
//   final `_ : T ! { ops }` line — the same set exec's fail-fast
//   check rejects on, so it shows exactly what the runner must interpret
//   (or the run fails on).

import {type ExprID, type Program} from "./parser.ts";
import {exprChildren, forEachBinder, visitExprs} from "./walk.ts";
import {assertNever} from "../assert.ts";
import {BUILTINS, OPERATOR_OPS} from "../builtin_table.ts";

// The builtin-surface tables both backends agree on — pure data declared in
// builtin_table.ts (a leaf module, so both backends import them without
// pulling in the evaluator) and re-exported here for the analysis
// consumers.
export {BUILTINS, EFFECT_OPS, NATIVE_BUILTINS, OPERATOR_OPS} from "../builtin_table.ts";

// The set of bindable builtin names (the no-shadowing check in types.ts,
// the direct-call specialization check in cps.ts). One derivation for both
// consumers.
export const BUILTIN_NAMES: ReadonlySet<string> =
  new Set(BUILTINS.map(b => b.name));

// Ops the program performs or handles, in first-appearance AST order: a
// perform's op interns before its args, a handler's case ops before its
// body — the same order the wasm op table uses. Includes builtin op names
// (consumers filter already-seeded ones); `Return` is a pseudo-case, never
// an op.
//
// Note this is a SYNTACTIC listing — performs inside a handler that catches
// them still appear. For whole-program semantics (which ops escape to the
// runner), see types.ts's Checked.unhandled, computed by the checker's own
// ops-minus-handled tracking; `ef types` prints that instead.
// A handler can mention an op without performing it. Only a perform
// anywhere in the tree (including a handled one) needs the host import.
export function collectEffectOps(prog: Program): {ops: string[], hasPerform: boolean} {
  const ops = new Set<string>();
  let hasPerform = false;
  for (const e of visitExprs(prog)) {
    if (e.t === "perform") {
      hasPerform = true;
      ops.add(e.op);
    } else if (e.t === "handle") {
      for (const cse of e.cases)
        if (cse.op !== "Return")
          ops.add(cse.op);
    }
  }
  return {ops: [...ops], hasPerform};
}

// Wasm needs both sets. Direct calls need no closure, except for unstamped
// operators which dispatch through a dynamic trampoline.
export function classifyBuiltinRefs(
  prog: Program,
  numKinds?: readonly ({numKind?: string} | undefined)[],
): {refs: Set<string>, values: Set<string>} {
  type Sc = {names: Set<string>, parent: Sc | null};
  const bound = (sc: Sc, name: string): boolean => {
    for (let s: Sc | null = sc; s !== null; s = s.parent)
      if (s.names.has(name)) return true;
    return false;
  };
  const used = new Set<string>();
  const values = new Set<string>();
  const walk = (id: ExprID, sc: Sc, directCallee = false): void => {
    const e = prog.nodes[id];
    switch (e.t) {
      case "sym":
        if (BUILTIN_NAMES.has(e.v) && !bound(sc, e.v)) {
          used.add(e.v);
          if (!directCallee) values.add(e.v);
        }
        break;
      case "lambda": {
        const s: Sc = {names: new Set(), parent: sc};
        forEachBinder(e, prog.locs[id]?.start, n => s.names.add(n));
        walk(e.body, s);
        return;
      }
      case "block": {
        const s: Sc = {names: new Set(), parent: sc};
        for (const stmt of e.stmts)
          walk(stmt, s);
        return;
      }
      case "let": case "dlet":
        // The binding is already in sc before the value, mirroring emission:
        // `len :: len` reads the slot, not the builtin.
        forEachBinder(e, prog.locs[id]?.start, n => sc.names.add(n));
        break;
      case "assign": case "if": case "while": case "arr": case "field":
      case "as": case "perform":
        break; // children only — see exprChildren
      case "app": {
        const fn = prog.nodes[e.fn];
        const dynamic = fn.t === "sym" && OPERATOR_OPS.has(fn.v) && numKinds?.[id]?.numKind === undefined;
        walk(e.fn, sc, !dynamic);
        for (const a of e.args)
          walk(a, sc);
        return;
      }
      case "handle": {
        walk(e.body, sc);
        // Case bodies run over the handler's hframe scope: case params and
        // the resume binder shadow outer bindings.
        const hs: Sc = {names: new Set(), parent: sc};
        forEachBinder(e, prog.locs[id]?.start, n => hs.names.add(n));
        for (const cse of e.cases)
          walk(cse.body, hs);
        return;
      }
      case "num":
      case "str":
      case "bool":
      case "unit":
        break;
      default:
        assertNever(e);
    }
    for (const k of exprChildren(e)) walk(k, sc);
  };
  const root: Sc = {names: new Set(), parent: null};
  for (const it of prog.items)
    if ("e" in it)
      walk(it.e, root);
  return {refs: used, values};
}
