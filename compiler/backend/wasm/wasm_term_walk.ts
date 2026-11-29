import binaryen from "binaryen";
import * as w from "./wasm_consts.ts";
import {WasmError, _T, type ValueRef} from "./wasm_types.ts";
import {type CAtom} from "../../frontend/cps_ir.ts";
import {Buf, Fn, anyref, pushRef, storeSlot, typed} from "./wasm_body.ts";
import {type Emit, rebox, boxShapeOf, planeLocal} from "./wasm_emit.ts";
import {type TLevel, type TScope, type LetkP, type DcallP, thunkBase} from "./wasm_plan.ts";

// ---------------------------------------------------------------------------
// Term-emission primitives: the Walk state, static scope resolution (the
// frame-slot chain mirroring the interpreter's Env chain — levels are planned
// in wasm_plan.ts; the emitter consumes them read-only and constructs the
// same chains (identical traversal). levels[0] is the innermost (current)
// frame) and the continuation-operand/atom/frame primitives the term walker
// and prim emitters build on.

// ---------------------------------------------------------------------------
// Static scope: frame-slot resolution mirroring the interpreter's Env chain.
// Levels are planned in wasm_plan.ts (TLevel/TScope live there); the
// emitter's walk consumes them read-only and constructs the same chains
// (identical traversal). levels[0] is the innermost (current) frame.
export function addLocal(l: TLevel, name: string, local: number): void {
  if (l.locals === null) l.locals = new Map();
  l.locals.set(name, local);
}

export function resolveT(ts: TScope, name: string): {d: number, i: number, local: number | null, raw?: string} | null {
  // Same-fn local bindings ($ret, a handle's HDL cell, a case's exit) are
  // function-level: they resolve at any frame depth (scope nodes push the
  // binding level deeper, but the local stays valid). Thunk scopes demote
  // all locals, so nothing leaks across functions.
  for (const l of ts) {
    const raw = l.raw?.get(name);
    if (raw !== undefined) return {d: -1, i: -1, local: l.locals!.get(name)!, raw};
    const loc = l.locals?.get(name);
    if (loc !== undefined) return {d: -1, i: -1, local: loc};
  }
  for (let d = 0; d < ts.length; d++) {
    const i = ts[d].slots.get(name);
    if (i !== undefined) return {d, i, local: null};
  }
  return null;
}

// ---------------------------------------------------------------------------
// Emission.

export type Walk = {
  em: Emit,
  f: Fn,
  ts: TScope,
  kL: number,     // ambient chain head (local index; 1 = $ret/kNext family)
  esc: Set<string>,
  labels: {name: string, openDepth: number, isLoop: boolean, param: string}[],
  depth: number,  // open wasm structured instructions (br index arithmetic)
  // The enclosing case body's exit binder (thunks inside it rebind it to
  // the kNext param — its value at the suspension IS the ambient chain).
  exitName?: string,
  // The enclosing handle's ret binder. eval.ts's $hret is a done-marker
  // returned to the AMBIENT run loop — on resume re-entries run() processes
  // it with kOuter = the resume's k2 — so thunks rebind it to kNext too
  // (the cell's next = the fresh-HDL chain → k2), never the frozen frame
  // slot (which still holds the original handle's HDL cell).
  retName?: string,
  // Direct-ABI function body (T_DABI, no k): dret returns the boxed value
  // directly; the kL local is a never-set (null) $K ref so the generic
  // land-cell paths terminate in a plain return.
  directFn?: true,
  // A numeric entry's raw return width: dret unboxes its value to that
  // width before returning (the entry's signature result is a raw
  // valtype, not an anyref box).
  rawRet?: string,
  // Thunks created inside a direct fn: their thunks' cells chain to a
  // terminal return-cell instead of the raw null kL (a null next would
  // fire emitDispatch's null-k inside void arms — see emitDcallThunk).
  kTerminal?: boolean,
  // PR3: typed slot locals per level — per WALK (per wasm fn): the same
  // planned scopes are emitted by multiple fns (a CFn's boxed and numeric
  // entries), and a map on the shared level would hand the second fn the
  // first fn's local indices. Keyed by the level's slots Map (thunkBase
  // copies share it with the planned level).
  tloc: Map<Map<string, number>, Map<string, number>>,
};

// The next-pointer operand for a dcall's synthesized cell: the ambient
// chain head — but inside a DIRECT fn that is the never-set null local, and
// a null next makes the completion's dret fire emitDispatch's null-k inside
// void arms (a while's condition). Chain to the per-compile terminal cell
// instead: a K_RET whose fragment just returns its param — the completion's
// value unwinds as each fragment's result.
export function cellNextE(wk: Walk, b: Buf): void {
  if (wk.kTerminal === true) {
    b.globalGet(wk.em.lay.terminalCellG, binaryen.anyref);
    return;
  }
  b.localGet(wk.kL);
}

export function pushAtom(wk: Walk, a: CAtom): void {
  const f = wk.f;  // A stamped UNIT literal must BOX: its raw JS null pushes as ref.null any
  // (a frame parent — poison for a frame slot). Box a zero payload at the
  // stamp's shape directly — unit carries no payload, so zero bits are
  // fine (and the unitRef global would type-mismatch structNew's pop).
  if (a.t === "lit" && a.v === null && a.stamp !== undefined) {
    if (a.stamp === "f64") f.body.f64Const(0);
    else if (a.stamp === "i64" || a.stamp === "u64") f.body.i64Const(0n);
    else f.body.i32Const(0); // f32's $F32 box is never a unit carrier —
    // unit stamps only ride i64 (the while chains) — the i32 const covers
    // the remaining int shapes' structNew pops
    rebox(wk.em, f, a.stamp);
    return;
  }
  if (a.t === "var") {
    // A numeric entry's param local holds the raw width value: box it for
    // the anyref plane. Param reference nodes are not always stamped (a
    // plain sym read carries no numKind), so the raw check runs on every
    // var read.
    const r = resolveT(wk.ts, a.name);
    if (r !== null && r.raw !== undefined) {
      f.body.localGet(r.local!);
      rebox(wk.em, f, r.raw);
      return;
    }
    if (a.stamp !== undefined) pushStampedVar(wk, a);
    else pushRef(f, atomRef(wk, a));
  } else pushRef(f, atomRef(wk, a));
}

// Load an atom's value ref. Literals ride the static pools (i64/u64
// materialize from the raw lexeme — a JS number loses bits beyond 2^53);
// vars resolve through the frame chain or same-fn locals, falling back to
// the global $CLO slots for builtin natives (map/each/flatmap).
export function atomRef(wk: Walk, a: CAtom): ValueRef {
  const f = wk.f, b = f.body;
  if (a.t === "lit") {
    if (typeof a.v === "number") {
      // i64/u64 literals key by their raw lexeme: the static builder parses
      // it exactly (a JS number loses bits beyond 2^53).
      const key = `${a.stamp ?? "f64"}:${a.raw ?? String(a.v)}`;
      const g = wk.em.lay.numStatics.get(key);
      if (g === undefined) throw new WasmError(`internal: no static for num ${key}`);
      const v = anyref(f);
      b.globalGet(g, binaryen.anyref);
      b.localSet(v);
      return {k: "local", l: v};
    }
    if (typeof a.v === "string") {
      const g = wk.em.lay.strStatics.get(a.v);
      if (g === undefined) throw new WasmError(`internal: no static for string literal`);
      const v = anyref(f);
      b.globalGet(g, binaryen.anyref);
      b.localSet(v);
      return {k: "local", l: v};
    }
    if (a.v === true || a.v === false) return {k: "bool", v: a.v ? 1 : 0};
    return wk.em.lay.unitRef; // unit
  }
  const r = resolveT(wk.ts, a.name);
  if (r !== null) {
    if (r.raw !== undefined) return {k: "raw", l: r.local!, w: r.raw};
    {
      // Typed slot: the value is unboxed. A stamped read (the atom's
      // numKind always equals the slot's width) takes it raw; adaptive
      // reads rebox into an anyref first.
      for (const l of wk.ts) {
        const tw = l.typed?.get(a.name);
        if (tw === undefined) continue;
        const tl = typedLocal(wk, l, a.name, tw);
        if (a.stamp === tw) return {k: "raw", l: tl, w: tw};
        const v = anyref(f);
        b.localGet(tl);
        rebox(wk.em, f, tw);
        b.localSet(v);
        return {k: "local", l: v};
      }
    }
    if (r.local !== null) return {k: "local", l: r.local};
    if (r.d === 0) return {k: "slot", i: r.i};
    const v = anyref(f);
    b.localGet(0);
    for (let k = 0; k < frameHops(wk.ts, r.d); k++) b.structGet(4, 0); // walk parent frames
    b.structGet(4, 1);
    b.i32Const(r.i);
    b.arrayGet(1);
    b.localSet(v);
    return {k: "local", l: v};
  }
  const clo = wk.em.lay.cloOffsets.get(a.name);
  if (clo !== undefined) return {k: "g", gi: clo};
  throw new WasmError(`internal: unbound ${a.name} in term emission`);
}

// A stamped var read normalizes exactly like evalAtom: unbox through the
// width's adaptive helper, rebox at the width's shape.
function pushStampedVar(wk: Walk, a: CAtom & {t: "var"}): void {
  const f = wk.f, b = f.body;
  const r = atomRef(wk, a);
  if (r.k === "raw") {
    // Typed slot (numeric-entry params resolve raw in pushAtom before this
    // point): the local holds the unboxed width value — box it at the
    // stamp's shape for the anyref plane.
    b.localGet(r.l);
    rebox(wk.em, f, r.w);
    return;
  }
  pushRef(f, r);
  const wkn = a.stamp!;
  if (a.adaptFrom !== undefined) {
    // The stored box rides the binding's own width (adaptFrom), this read
    // flexed to another: adaptively unbox to the f64 plane, then convert
    // to the read's width and rebox (the checker only marks widths whose
    // values are representable — exact within the i64 2^53 promise).
    b.callFn(wk.em.ix.fNum64);
    adaptRaw(f, wkn);
    rebox(wk.em, f, wkn);
    return;
  }
  if (wkn === "f64") return; // the f64 plane's $F64 boxes pass through
  b.callFn(widthHelper(wk.em, wkn));
  rebox(wk.em, f, wkn);
}

// Convert the raw f64 on the stack to the raw value at `wkn`'s plane
// (truncating toward zero for int targets, like the interpreter's toBig).
// Same 64-bit-then-wrap shape as emitAsPrim's as-prim: trunc at i64, wrap
// per width — exact for every f64 integral value the checker stamps here.
export function adaptRaw(f: Fn, wkn: string): void {
  const b = f.body;
  if (wkn === "f64") return;
  if (wkn === "f32") b.num(w.F32_DEMOTE);
  else if (wkn === "i32" || wkn === "u32") {
    b.num(w.I64_TRUNC_F64);
    b.num(w.I32_WRAP_I64);
  } else if (wkn === "u8") {
    b.num(w.I64_TRUNC_F64);
    b.num(w.I32_WRAP_I64);
    b.i32Const(255);
    b.num(w.AND);
  } else {
    b.num(w.I64_TRUNC_F64); // i64/u64: one bit pattern, the box shape decides signedness
  }
}

export function widthHelper(em: Emit, wkn: string): number {
  return wkn === "f32" ? em.ix.fF32of
    : wkn === "i32" ? em.ix.fI32of
    : wkn === "u8" || wkn === "u32" ? em.ix.fU32of
    : wkn === "i64" ? em.ix.fI64of
    : em.ix.fU64of;
}

// Store a value into (depth, slot) of the frame chain. A typed slot (name
// via the level's reverse map) unboxes into its same-fn local instead;
// `raw` marks the stack value as already unboxed at the slot's width (a
// numeric-entry result or a raw-atom read).
export function storeAt(wk: Walk, d: number, i: number, v: number, raw = false): void {
  const b = wk.f.body;
  const l = wk.ts[d];
  const name = l.rev?.[i];
  const tw = name !== undefined ? l.typed?.get(name) : undefined;
  if (tw !== undefined) {
    const tl = typedLocal(wk, l, name!, tw);
    b.localGet(v);
    if (!raw) b.readBoxPayload(boxShapeOf(tw));
    b.localSet(tl);
    return;
  }
  b.localGet(0);
  for (let k = 0; k < frameHops(wk.ts, d); k++) b.structGet(4, 0);
  b.structGet(4, 1);
  b.i32Const(i);
  b.localGet(v);
  b.arraySet();
}

// The single static-depth → parent-hop translation (storeAt, atomRef and
// resolveK all route through it). Elided scope levels allocate no frame
// and never rebind local 0, so each skipped extend drops one hop together
// with the allocation: hops = the frame-allocating levels in ts[0..d]
// minus one (the innermost allocating level's frame IS local 0).
function frameHops(ts: TScope, d: number): number {
  let hops = -1;
  for (let k = 0; k <= d; k++) if (ts[k].elided !== true) hops++;
  return hops;
}

// The same-fn local holding a typed slot's unboxed value, allocated on
// first use in the fn that binds the slot (classification excludes every
// other fn's reads and writes, so one fn ever allocates). Keyed by the
// level's slots map — thunkBase copies share it with the planned levels,
// so a body walk and the rest walk (planned restScope originals) hit the
// same entry. Rides the WALK's map, never `locals` (resolveT's any-depth
// locals search assumes anyref locals).
export function typedLocal(wk: Walk, l: TLevel, name: string, w: string): number {
  let m = wk.tloc.get(l.slots);
  const got = m?.get(name);
  if (got !== undefined) return got;
  const tl = planeLocal(wk.f, w);
  if (m === undefined) wk.tloc.set(l.slots, m = new Map<string, number>());
  m.set(name, tl);
  return tl;
}


// Fresh child frame with `size` slots (parent = the current frame). The
// local is $FRAME-typed (struct.get on an anyref-typed expression fails
// binaryen's isStruct assertion — local 0 is $FRAME-typed for the same
// reason).
export function extendFrame(wk: Walk, size: number): number {
  const f = wk.f, b = f.body;
  const fp = typed(f, _T.RF[4]);
  b.localGet(0);
  b.i32Const(size);
  b.arrayNew(1);
  b.structNew(4);
  b.localSet(fp);
  return fp;
}

// ---------------------------------------------------------------------------
// Continuation-operand resolution + delivery.

export type KRef =
  | {kind: "cell", local: number}
  | {kind: "label", name: string, param: string, openDepth: number, isLoop: boolean};

export function resolveK(wk: Walk, a: CAtom): KRef {
  if (a.t !== "var") throw new WasmError("internal: k operand must be a var");
  const name = a.name;
  if (!wk.esc.has(name)) {
    const lab = wk.labels.find(l => l.name === name);
    if (lab !== undefined) {
      return {kind: "label", name, param: lab.param, openDepth: lab.openDepth, isLoop: lab.isLoop};
    }
  }
  const f = wk.f, b = f.body;
  const r = resolveT(wk.ts, name);
  if (r === null) throw new WasmError(`internal: unbound continuation ${name}`);
  if (r.local !== null) return {kind: "cell", local: r.local};
  const cell = anyref(f);
  b.localGet(0);
  for (let k = 0; k < frameHops(wk.ts, r.d); k++) b.structGet(4, 0);
  b.structGet(4, 1);
  b.i32Const(r.i);
  b.arrayGet(1);
  b.localSet(cell);
  return {kind: "cell", local: cell};
}

// ---------------------------------------------------------------------------
// Thunk and cell construction (the walker's cross-fn fragments).

// The dcall/letk rest-thunk Walk: kNext (local 2) as the ambient chain head,
// the fragment's slot base over the entry scope, $ret/exit/ret rebound to
// the kNext param (the cell's next = the ambient at installation = the value
// those bindings held at the perform/call site). directFn must NOT leak
// into thunks: they are CPS fragments over the materialized chain — their
// dret dispatches through kNext, it never returns the fragment's value. A
// direct fn's ambient kL is the never-set null: thunks created inside one
// get a TERMINAL return cell (kTerminal, inherited) instead of the raw
// null, so a dret inside a void arm dispatches to a K_RET whose fragment
// just returns its param — the value unwinds as each fragment's result
// instead of yielding inside a void arm (whose trailing unreachable would
// execute).
export function thunkWalk(wk: Walk, thunk: Fn, p: LetkP | DcallP): Walk {
  const tw: Walk = {em: wk.em, f: thunk, ts: thunkBase(p.entryScope!), kL: 2, esc: p.bodyEsc!, labels: [], depth: 0, exitName: wk.exitName, retName: wk.retName, kTerminal: wk.kTerminal, tloc: new Map()};
  addLocal(tw.ts[0], "$ret", 2);
  if (wk.exitName !== undefined) addLocal(tw.ts[0], wk.exitName, 2);
  if (wk.retName !== undefined) addLocal(tw.ts[0], wk.retName, 2);
  const nb = extendFrame(tw, p.entryScope![0].size);
  thunk.body.localGet(nb);
  thunk.body.localSet(0);
  return tw;
}

// The thunk's (boxed) input — the dcall's normalized result or the letk's
// param, always local 1 — stored into `slotN`, unboxed to the site's norm
// width and re-boxed when one is declared. The input is always a box:
// narrow/wide ints unbox via their width helper, f64 via the adaptive
// $num64 (the value may ride in any numeric box).
export function storeNormalized(em: Emit, thunk: Fn, norm: string | undefined, slotN: number): void {
  if (norm === undefined) {
    storeSlot(thunk, slotN, () => thunk.body.localGet(1));
    return;
  }
  const nrm = anyref(thunk);
  thunk.body.localGet(1);
  if (norm !== "f64") thunk.body.callFn(widthHelper(em, norm));
  else thunk.body.callFn(em.ix.fNum64);
  rebox(em, thunk, norm);
  thunk.body.localSet(nrm);
  storeSlot(thunk, slotN, () => thunk.body.localGet(nrm));
}

// The frozen accs (a resume's in-scope let temps) copied into the fresh
// frame's slots at letk installation.
export function emitFreeze(wk: Walk, freeze: {name: string, val: CAtom}[], freezeSlots: Map<string, number>, fpN: number): void {
  const f = wk.f, b = f.body;
  const slots = typed(f, _T.RF[1]);
  b.localGet(fpN);
  b.structGet(4, 1);
  b.localSet(slots);
  for (const fr of freeze) {
    const si = freezeSlots.get(fr.name)!;
    const v = anyref(f);
    pushAtom(wk, fr.val);
    b.localSet(v);
    b.localGet(slots);
    b.i32Const(si);
    b.localGet(v);
    b.arraySet();
  }
}

// The letk cell installed at the site — {K_RET, thunk, F_n, next = ambient
// kL} into F_n's continuation slot; frame 0 := F_n. Inside a direct fn the
// next chains to the terminal cell (a raw null next fires the null-k yield
// inside void arms on completion).
export function installLetkCell(wk: Walk, thunkIdx: number, fnSlot: number, fpN: number): void {
  const f = wk.f, b = f.body;
  const cell = anyref(f);
  b.i31Const(w.K_RET);
  b.i32Const(thunkIdx);
  b.refI31();
  b.localGet(fpN);
  cellNextE(wk, b);
  b.refCast(5, true); // $K.next is $K-typed
  b.structNew(5);
  b.localSet(cell);
  b.localGet(fpN);
  b.structGet(4, 1);
  b.i32Const(fnSlot);
  b.localGet(cell);
  b.arraySet();
  b.localGet(fpN);
  b.localSet(0);
}

// One call argument: the atom (a box) stored into the activation frame's
// slots array at index k.
export function argSlotEmit(wk: Walk, args: CAtom[], k: number, ffp: number): void {
  const f = wk.f, b = f.body;
  const r = anyref(f);
  pushAtom(wk, args[k]);
  b.localSet(r);
  b.localGet(ffp);
  b.refCast(4, true);
  b.structGet(4, 1);
  b.i32Const(k);
  b.localGet(r);
  b.arraySet();
}

