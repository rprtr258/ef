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

// Whether any subtree of the program contains a perform node (any op, even
// inside a handler's body or a case body — handlers don't prove
// non-performance). The wasm backend decides the ef_perform import's
// liveness with this.
export function performsAnyOp(prog: Program): boolean {
  let found = false;
  visitExprs(prog, (e) => {
    if (e.t === "perform") {
      found = true;
      return false; // stop: one perform settles the boolean
    }
    return true;
  });
  return found;
}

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
export function collectEffectOps(prog: Program): string[] {
  const ops: string[] = [];
  visitExprs(prog, (e) => {
    if (e.t === "perform") {
      if (!ops.includes(e.op))
        ops.push(e.op);
    } else if (e.t === "handle") {
      // Pre-order: the callback precedes the node's children, so case ops
      // intern before ops performed in the body or the case bodies.
      for (const cse of e.cases)
        if (cse.op !== "Return" && !ops.includes(cse.op))
          ops.push(cse.op);
    }
    return true;
  });
  return ops;
}

// Every builtin the program references as a value: a bare sym that resolves
// to no user binding and names a BUILTINS entry. Scope handling mirrors the
// checker's binding order (types.ts `let` — the name is in scope in its own
// value, so `len :: len` reads the binding's own value, not the builtin;
// dlet fields bind before their value, mirroring the backend's discovery) —
// a user let shadowing a builtin name keeps that builtin unreferenced. Any
// reference (call site, argument, lambda body) marks it used; user code is
// not dead-code-eliminated here.
export function builtinRefs(
  prog: Program,
  // The checker's stamps table (Checked.stamps): an operator app with a
  // numKind dispatches inline, not through the runtime trampoline.
  numKinds?: readonly ({numKind?: string} | undefined)[],
): Set<string> {
  return classifyBuiltinRefs(prog, numKinds).refs;
}
// The subset of builtinRefs referenced as VALUES — anywhere except the
// callee position of an app (a callee sym that names a builtin is a direct
// call site, not a value reference). The wasm backend emits $CLO pool
// closures only for these, and operator trampolines only for these (direct
// operator call sites compile the computation inline instead).
export function builtinValueUses(
  prog: Program,
  numKinds?: readonly ({numKind?: string} | undefined)[],
): Set<string> {
  return classifyBuiltinRefs(prog, numKinds).values;
}

function classifyBuiltinRefs(prog: Program, numKinds?: readonly ({numKind?: string} | undefined)[]): {refs: Set<string>, values: Set<string>} {
  type Sc = {names: Set<string>, parent: Sc | null};
  const bound = (sc: Sc, name: string): boolean => {
    for (let s: Sc | null = sc; s !== null; s = s.parent)
      if (s.names.has(name)) return true;
    return false;
  };
  const used = new Set<string>();
  const values = new Set<string>();
  // inCallee: the sym sits in an app's callee position — a direct call
  // site, not a value reference. Only non-callee positions are value uses.
  const walk = (id: ExprID, sc: Sc, inCallee = false): void => {
    const e = prog.nodes[id];
    switch (e.t) {
      case "sym":
        if (!bound(sc, e.v) && BUILTINS.some(b => b.name === e.v)) {
          used.add(e.v);
          if (!inCallee) values.add(e.v);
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
      case "let":
        // The binding is already in sc before the value, mirroring emission:
        // `len :: len` reads the slot, not the builtin.
        forEachBinder(e, prog.locs[id]?.start, n => sc.names.add(n));
        break;
      case "dlet":
        forEachBinder(e, prog.locs[id]?.start, n => sc.names.add(n));
        break;
      case "assign": case "if": case "while": case "arr": case "field":
      case "as": case "perform":
        break; // children only — see exprChildren
      case "app": {
        // A builtin sym in callee position is a direct call, not a value
        // use; any other callee shape (lambda, app, ...) walks normally.
        // Exception: an operator site the checker left unstamped (no
        // numKind in the stamps table — polymorphic operands via the escape
        // hatch). The interpreter dispatches those by value at runtime; the
        // wasm backend needs the operator's dynamic trampoline, which only
        // exists when the operator counts as a value use.
        const fn = prog.nodes[e.fn];
        if (fn.t === "sym") {
          if (OPERATOR_OPS.has(fn.v) && numKinds?.[id]?.numKind === undefined) values.add(fn.v);
          walk(e.fn, sc, true);
        } else {
          walk(e.fn, sc);
        }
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
