import * as w from "./wasm_consts.ts";
import {BUILTINS} from "../../frontend/analysis.ts";
import {mapLikeFrameWords, numSig} from "./wasm_tables.ts";
import {type CTerm, type CAtom, type CFn} from "../../frontend/cps_ir.ts";
import {Fn, anyref, i32, newFn, pushRef, register, unboxSlice} from "./wasm_body.ts";
import {type Emit, boxShapeOf} from "./wasm_emit.ts";
import {type DcallP, type CallP} from "./wasm_plan.ts";
import {type Walk, resolveT, atomRef, storeAt, typedLocal} from "./wasm_term_walk.ts";

// ---------------------------------------------------------------------------
// Direct/devirt call specialization: unbound callee names that resolve to a
// used builtin trampoline, devirt-annotated static calls (wasm_devirt.ts
// provenance), the numeric-entry signature matchers, the raw-atom pushers
// feeding the T_DABI call paths, and the dlet field-walk.

// Direct builtin specialization: an unbound callee name that names a used
// builtin trampoline.
export function directBuiltin(wk: Walk, fnAtom: CAtom): {idx: number, fsize: number} | undefined {
  if (fnAtom.t !== "var") return undefined;
  if (resolveT(wk.ts, fnAtom.name) !== null) return undefined;
  const name = fnAtom.name;
  if (!wk.em.o.usedBuiltins.has(name)) return undefined;
  if (!BUILTINS.some(bb => bb.name === name)) return undefined;
  const idx = wk.em.ix.builtinFnIdx.get(name);
  if (idx === undefined) return undefined;
  // Trampoline frame: args + the map-like result window (0 for plain
  // builtins) — mapLikeFrameWords is the single table for these extras.
  return {idx, fsize: mapLikeFrameWords(name) + argcOf(name)};
  function argcOf(n: string): number {
    return n === "map" || n === "each" || n === "flatmap" ? 2 : 0;
  }
}

// Static direct-entry descriptor for a devirt-annotated callee: the CFn's
// registered funcref, base frame size from the planned mkfn-site scope.
export function devirtSt(em: Emit, d: {fun: number, noEnv?: true}): {idx: number, fsize: number, noEnv?: true} {
  return d.noEnv === true
    ? {idx: em.ix.cfnFns[d.fun].idx, fsize: em.plan.cfnBase.get(d.fun)![0].size, noEnv: true}
    : {idx: em.ix.cfnFns[d.fun].idx, fsize: em.plan.cfnBase.get(d.fun)![0].size};
}

// The site's numeric signature when every arg carries a stamp and the
// result does too: null anywhere else (an unstamped operand could hold any
// numeric shape — the boxed paths adapt through the runtime helpers).
export function siteNumericSig(t: CTerm & {t: "dcall"} | CTerm & {t: "call"}): {sig: number, ws: string[], r: string} | null {
  const r = t.t === "dcall" ? t.norm : t.rstamp;
  if (r === undefined) return null;
  const ws: string[] = [];
  for (const a of t.args) {
    if (a.stamp === undefined) return null;
    ws.push(a.stamp);
  }
  return {sig: numSig(ws, r), ws, r};
}

// Push atom k's value RAW at its stamp width — the numeric-entry call
// ABI. Literals const directly (i64/u64 materialize from the raw lexeme
// like the statics builder); vars read the raw param local or unbox the
// boxed source (slot/chain/static — the shape follows the stamp, which the
// site's match check pinned to the callee's param width).
export function pushRawAtom(wk: Walk, a: CAtom): void {
  const f = wk.f, b = f.body;
  if (a.t === "lit") {
    const st = a.stamp ?? "f64";
    // A stamped UNIT literal boxes zero bits at the stamp's shape (unit
    // carries no payload) — its raw JS null never reaches the consts.
    if (a.v === null) {
      if (st === "i64" || st === "u64") b.i64Const(0n);
      else if (st === "f64") b.f64Const(0);
      else b.i32Const(0);
      return;
    }
    if (st === "f64") b.f64Const(a.v as number);
    else if (st === "f32") b.f32Const(a.v as number);
    // i64/u64 materialize from the raw lexeme (a JS number loses bits
    // beyond 2^53) — the converter keeps raw on every stamped 64-bit literal.
    else if (st === "i64" || st === "u64") b.i64Const(BigInt(a.raw!));
    else b.i32Const(a.v as number); // i32/u32 — low 32 bits, like the statics
    return;
  }
  const r = resolveT(wk.ts, a.name);
  if (r !== null && r.raw !== undefined) {
    b.localGet(r.local!); // the caller's match check pinned the widths equal
    return;
  }
  {
    // Typed slot: the unboxed value rides the walk's tloc local — the
    // caller's match check pinned the widths equal (a.stamp), so take it
    // raw.
    for (const l of wk.ts) {
      const tw = l.typed?.get(a.name);
      if (tw === undefined) continue;
      b.localGet(typedLocal(wk, l, a.name, tw));
      return;
    }
  }
  pushRef(f, atomRef(wk, a));
  b.readBoxPayload(boxShapeOf(a.stamp ?? "f64"));
}

// Raw-operand call of the closure's numeric entry through the funcref
// table (generic sites read the entry index off the $CLO): the frame
// operand (the closure's env — the entry extends it into its activation
// frame), the raw args, then the dynamic table index + the site's numeric
// signature immediate. Leaves the raw result on the operand stack.
export function rawIndirectCall(wk: Walk, fc: number, args: CAtom[], numfn: number, expected: number): void {
  const f = wk.f, b = f.body;
  b.localGet(fc);
  b.refCast(6, true);
  b.structGet(6, 1); // (ref null $FRAME) — the entry's frame operand
  for (const a of args) pushRawAtom(wk, a);
  b.localGet(numfn);
  b.callIndirect(expected, false);
}

// Numeric-entry tag test over a closure value: numfn (table index + 1)
// non-zero and numsig equal to the site's expected signature. Leaves the
// condition on the operand stack; side-effects numfn/numsig locals.
export function pushNumericMatch(f: Fn, fc: number, expected: number): {numfn: number} {
  const b = f.body;
  const numfn = i32(f), numsig = i32(f);
  b.localGet(fc); b.refCast(6, true); b.structGet(6, 4); b.i31Get(); b.localSet(numfn);
  b.localGet(fc); b.refCast(6, true); b.structGet(6, 5); b.i31Get(); b.localSet(numsig);
  b.localGet(numfn); b.num(w.EQZ); b.num(w.EQZ); // numfn != 0
  b.localGet(numsig); b.i32Const(expected); b.num(w.EQ);
  b.num(w.AND);
  return {numfn};
}

// Which of a numeric entry's params must ALSO land boxed in the activation
// frame: any cross-function unit may read them through the frame chain —
// closures created inside (capts read the env slots), materialized letk
// thunks (scope replay demotes locals), and handle case bodies (separate
// fns over the hframe). Everything else keeps the params raw-local only.
export function escapedParams(fn: CFn, esc: Set<string>): Set<string> {
  const params = fn.params;
  const hit = new Set<string>();
  const boxAll = (): void => { for (const p of params) hit.add(p); };
  const scan = (t: CTerm): void => {
    switch (t.t) {
      case "mkfn":
        for (const c of t.capts) if (params.includes(c)) hit.add(c);
        scan(t.rest);
        break;
      case "handle":
        boxAll(); // case bodies are separate fns — box everything
        break;
      case "letk":
        if (esc.has(t.name)) { boxAll(); break; } // materialized thunk unit
        scan(t.body); scan(t.rest);
        break;
      case "let": case "bind": scan(t.rest); break;
      case "dcall": scan(t.rest); break;
      case "call": case "perform": case "jump": case "halt": case "dret": break;
      case "scope": case "dlet": case "assign": scan(t.rest); break;
      case "if": scan(t.a); scan(t.b); break;
    }
  };
  scan(fn.body);
  return hit;
}

// Tight map/each/flatmap override at a builtin call site: when the callback
// argument's provenance is a pure direct CFn, call a per-site specialized
// loop fn instead of the shared trampoline. Everything else keeps the
// generic path.
export function mapTightDirect(em: Emit, fnAtom: CAtom, direct: {idx: number, fsize: number}, p: CallP | DcallP | undefined): {idx: number, fsize: number} {
  if (p?.argFun === undefined || fnAtom.t !== "var") return direct;
  const name = fnAtom.name;
  if (name !== "map" && name !== "each" && name !== "flatmap") return direct;
  const cbFun = p.argFun.get(0);
  if (cbFun === undefined || !em.plan.cfnPure[cbFun] || !em.plan.cfnDirect[cbFun]) return direct;
  return {idx: tightMapFn(em, name, devirtSt(em, {fun: cbFun})), fsize: direct.fsize};
}

// A per-site tight map-like loop fn: created + registered here at the call
// site (its index lands in the thunk block — creation order), body filled
// later by emitTightMaps (wasm_module.ts — emitMapLike lives above this
// module's layer). Deduped per (builtin, callback) pair.
function tightMapFn(em: Emit, name: string, cb: {idx: number, fsize: number}): number {
  const found = em.tightMaps.find(tm => tm.name === name && tm.cb.idx === cb.idx && tm.cb.fsize === cb.fsize);
  if (found !== undefined) return found.f.idx;
  const f = newFn(2, em);
  register(em.reg, `thunk${em.thunks.length}`, f, w.T_KABI);
  em.thunks.push(f);
  em.tightMaps.push({f, name, cb});
  return f.idx;
}

// Destructure a tuple/array-window value into the current frame's field
// slots (runtime shape dispatch, matching the interpreter's dlet).
export function emitDlet(wk: Walk, t: CTerm & {t: "dlet"}, v: number): void {
  const f = wk.f, b = f.body;
  b.localGet(v);
  b.refTest(12, false); // $TUP
  b.if();
  {
    const blk = anyref(f);
    b.localGet(v);
    b.refCast(12, true);
    b.structGet(12, 0);
    b.localSet(blk);
    for (let i = 0; i < t.fields.length; i++) {
      b.localGet(blk);
      b.refCast(1, true);
      b.i32Const(i);
      b.arrayGet(1);
      const tmp = anyref(f);
      b.localSet(tmp);
      storeAt(wk, 0, wk.ts[0].slots.get(t.fields[i])!, tmp);
    }
  }
  b.els();
  {
    const d = anyref(f), off = i32(f), len = i32(f);
    b.localGet(v);
    unboxSlice(f, d, off, len);
    for (let i = 0; i < t.fields.length; i++) {
      b.localGet(d);
      b.refCast(1, true);
      b.localGet(off);
      b.i32Const(i);
      b.num(w.ADD);
      b.arrayGet(1);
      const tmp = anyref(f);
      b.localSet(tmp);
      storeAt(wk, 0, wk.ts[0].slots.get(t.fields[i])!, tmp);
    }
  }
  b.end();
}

