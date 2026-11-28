// cps_walk: the shared CPS IR walks — rewriteChildren (in-place child
// rewrite), freeVars (free value variables with runtime-accurate binder
// scopes), and mapPrimAtoms (value-atom rewrite over one prim). A leaf over
// cps_ir.ts: no compiler imports beyond the IR and assertNever, so the CPS
// stages (cps.ts, cps_opt.ts, cps_inline.ts) share one implementation of
// each walk instead of carrying per-stage copies.
import {assertNever} from "../assert.ts";
import {type CAtom, type CPrim, type CTerm} from "./cps_ir.ts";

// Rewrite every sub-term of one node in place through `rw`.
export function rewriteChildren(t: CTerm, rw: (c: CTerm) => CTerm): void {
  switch (t.t) {
    case "letk": t.body = rw(t.body); t.rest = rw(t.rest); return;
    case "let": case "bind": case "mkfn": case "dlet": case "assign": case "scope":
      t.rest = rw(t.rest); return;
    case "dcall": t.rest = rw(t.rest); return;
    case "if": t.a = rw(t.a); t.b = rw(t.b); return;
    case "handle":
      t.body = rw(t.body);
      for (const c of t.cases) c.body = rw(c.body);
      return;
    case "call": case "perform": case "jump": case "halt": case "dret": return;
    default: assertNever(t);
  }
}

// Rewrite every value-position atom of one prim in place through `f`.
export function mapPrimAtoms(p: CPrim, f: (a: CAtom) => CAtom): void {
  switch (p.t) {
    case "op": case "arr": p.args = p.args.map(f); return;
    case "as": p.arg = f(p.arg); return;
    case "field": p.obj = f(p.obj); return;
    default: assertNever(p);
  }
}

// Free value variables of a term (wasm's captured-frame-slot set; the
// closure interpreter just uses env chains). Continuation names count as
// bound only where the runtime binds them: letk names, `$ret`, handle
// ret/exit, case params/resumes.
export function freeVars(t: CTerm, bound: Set<string>): string[] {
  const free = new Set<string>();
  const walk = (t: CTerm, bound: Set<string>): void => {
    const atom = (a: CAtom): void => {
      if (a.t === "var" && !bound.has(a.name)) free.add(a.name);
    };
    const withB = (names: string[]): Set<string> => {
      const b = new Set(bound);
      for (const nm of names) b.add(nm);
      return b;
    };
    switch (t.t) {
      case "letk":
        walk(t.body, withB([t.name, t.param]));
        walk(t.rest, withB([t.name]));
        return;
      case "let":
        mapPrimAtoms(t.rhs, (a) => { atom(a); return a; });
        walk(t.rest, withB([t.name]));
        return;
      case "bind":
        atom(t.val);
        walk(t.rest, withB([t.name]));
        return;
      case "mkfn":
        walk(t.rest, withB([t.name]));
        return;
      case "call":
        atom(t.fn);
        for (const a of t.args) atom(a);
        atom(t.k);
        return;
      case "dcall":
        atom(t.fn);
        for (const a of t.args) atom(a);
        walk(t.rest, withB([t.name]));
        return;
      case "perform":
        for (const a of t.args) atom(a);
        atom(t.k);
        return;
      case "handle": {
        walk(t.body, withB([t.ret]));
        for (const c of t.cases)
          walk(c.body, withB([t.exit, c.resume, ...c.params]));
        return;
      }
      case "if":
        atom(t.c);
        walk(t.a, bound);
        walk(t.b, bound);
        return;
      case "scope":
        walk(t.rest, bound);
        return;
      case "dlet":
        atom(t.val);
        walk(t.rest, withB(t.fields));
        return;
      case "assign":
        atom(t.val);
        walk(t.rest, bound);
        return;
      case "jump":
        atom(t.k);
        atom(t.arg);
        return;
      case "halt":
        atom(t.v);
        return;
      case "dret":
        atom(t.v);
        return;
      default: assertNever(t);
    }
  };
  walk(t, bound);
  return [...free];
}
