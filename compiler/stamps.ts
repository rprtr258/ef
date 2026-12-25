// The checker writes backend metadata into Checked.stamps, indexed by
// ExprID. Both backends use these stamps for numeric representations,
// rounding and dispatch. Parsed expressions remain read-only.
// stampSuspension classifies every Expr variant so a new call-site form
// must specify its suspension behavior. Numeric widths come from unification.
// widthOf lowers unresolved int and float types to i64 and f64.

import {NATIVE_BUILTINS} from "./builtin_table.ts";
import {assertNever} from "./assert.ts";
import {STAMPED_OPS} from "./ops.ts";
import {
  type Unifier, widthOf,
  uniRes, uniResRow,
  type FunT, type NumName, type Type,
} from "./frontend/unify.ts";
import type {Expr, ExprID} from "./frontend/parser.ts";

// Per-node stamp slot (Checked.stamps, indexed by ExprID). `typ` carries the
// lambda's FunT (deep-resolved at its binding `let`) for the converter's
// direct-style decision and the IR's func.typ.
export type NodeStamps = {
  numKind?: string,
  adaptFrom?: NumName,
  div?: NumName,
  sus?: boolean,
  typ?: FunT,
  arrKind?: "arr" | "tup",
  fieldIdx?: number,
  asKind?: "trunc" | "boolnum",
};

// The node's stamp slot, created on first write (the table stays sparse).
function slot(stamps: (NodeStamps | undefined)[], id: ExprID): NodeStamps {
  return stamps[id] ?? (stamps[id] = {});
}

// Runtime shape stamp (mirrors numKind): the evaluator builds a slice for
// homogeneous literals and a tuple record otherwise.
export function stampArrKind(id: ExprID, kind: "arr" | "tup", stamps: (NodeStamps | undefined)[]): void {
  slot(stamps, id).arrKind = kind;
}

// Stamp an operator site's COMPUTE width (the operand width; the result type
// would be bool for comparisons). The operands' widths were resolved by
// unification itself (flexNum/resolveNums), so nothing is pinned here.
// No-op when the op's result carries no width (string `+`).
export function stampComputeWidth(uni: Unifier, id: ExprID, widened: Type, stamps: (NodeStamps | undefined)[]): void {
  const wo = widthOf(uniRes(uni, widened));
  if (wo !== null) slot(stamps, id).numKind = wo.w;
}

// Numeric equality is stamped with the compute width too (concrete side
// wins between a width and a num-type literal; float beats int between two
// num types) — the result type is bool, so the operand width is not
// derivable from the node's type. The operands' widths were resolved by the
// eq site's own unify (flexNum/resolveNums); the fallback pick only
// covers shared num-type singletons (e.g. `PI == 3` → f64).
export function stampEqWidth(uni: Unifier, id: ExprID, at: Type, bt: Type, stamps: (NodeStamps | undefined)[]): void {
  const ea = widthOf(uniRes(uni, at)), eb = widthOf(uniRes(uni, bt));
  if (ea !== null && eb !== null)
    slot(stamps, id).numKind = ea.concrete ? ea.w : eb.concrete ? eb.w : (ea.w === "f64" || eb.w === "f64") ? "f64" : "i64";
}

// The division's WIDTH goes on the node so the evaluator and the emitters
// pick truncation and the signed/unsigned op variants.
export function stampDivWidth(uni: Unifier, id: ExprID, widened: Type, stamps: (NodeStamps | undefined)[]): void {
  const rw = widthOf(uniRes(uni, widened));
  slot(stamps, id).div = rw !== null ? rw.w : "f64";
}

// Width stamps: stamp every node whose type resolved to a numeric width
// with `numKind`, lowering untyped num types to the defaults (int → i64,
// float → f64 — the branch covers fresh literal num types and the shared
// TINT/TFLOAT singletons alike). Unstamped nodes (type still an unbound var —
// polymorphic uses) compute by value-based dispatch at runtime.
export function stampNumKinds(
  uni: Unifier,
  nodeTypes: (Type | undefined)[],
  bindingTypes: (Type | undefined)[],
  stamps: (NodeStamps | undefined)[],
): void {
  for (let id = 0; id < nodeTypes.length; id++) {
    const t = nodeTypes[id];
    if (t === undefined) continue;
    const width = widthOf(uniRes(uni, t));
    if (width === null) continue;
    const stamp = slot(stamps, id);
    stamp.numKind = width.w;

    // An untyped binding can be read at several widths. Adapt the stored
    // value only where the read's resolved width differs from its box.
    const binding = bindingTypes[id];
    if (binding === undefined) continue;
    const stored = widthOf(uniRes(uni, binding));
    if (stored !== null && stored.w !== width.w) stamp.adaptFrom = stored.w;
  }
}

// Suspension stamps: after all items are checked, classify every generic
// call site by its callee's resolved FunT. `sus: false` — a dcall — requires
// positive evidence: a FunT with neither marker and a concrete empty row.
// Everything else (nonempty row, unbound row var, non-FunT callee including
// `any`, anyTaint, contCall) stays a suspending `call`; a callee with no
// recorded type defaults to suspending. Effect-polymorphic native builtins
// (map/each/flatmap) have effect-variable rows by construction, so the row
// test alone already keeps them suspending — the NATIVE_BUILTINS test below
// is a belt-and-braces guard. Operator apps the checker dispatched
// structurally (STAMPED_OPS, hosted in ops.ts) skip the callee lookup: their
// callees never reach `infer`, so they carry no callee type in nodeTypes and
// never get a suspension stamp — the converter's own fast paths dispatch
// them.
export function stampSuspension(nodes: Expr[], uni: Unifier, nodeTypes: (Type | undefined)[], stamps: (NodeStamps | undefined)[]): void {
  for (let id = 0; id < nodeTypes.length; id++) {
    if (nodeTypes[id] === undefined) continue;
    const e = nodes[id];
    // Compile-time coverage: `app` is the only call-site form; every other
    // variant is explicitly not-a-call-site, and a NEW variant fails here
    // (assertNever) until its suspension stamping is declared — a call-like
    // variant skipped by mistake would silently default to suspending.
    switch (e.t) {
      case "app":
        break;
      case "num": case "str": case "bool": case "unit": case "sym":
      case "lambda": case "let": case "dlet": case "assign": case "if":
      case "while": case "block": case "perform": case "handle":
      case "arr": case "as": case "field":
        continue;
      default:
        return assertNever(e);
    }
    const fn = nodes[e.fn];
    if (fn.t === "sym" && STAMPED_OPS.has(fn.v)) continue;
    let sus = true;
    const ct = nodeTypes[e.fn];
    if (ct !== undefined) {
      const rt = uniRes(uni, ct);
      if (rt.tag === "fun" && rt.contCall !== true && rt.anyTaint !== true &&
        !(fn.t === "sym" && NATIVE_BUILTINS.has(fn.v))) {
        // resRow flattens bound effect variables (propagated from
        // polymorphic callees, or self-referential bindings from direct
        // recursion) — a resolved empty row means the call cannot suspend;
        // an unbound variable or leftover op means it can.
        const rr = uniResRow(uni, rt.effs);
        if (rr.ops.size === 0 && rr.vars.size === 0) sus = false;
      }
    }
    slot(stamps, id).sus = sus;
  }
}
