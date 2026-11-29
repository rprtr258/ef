import * as w from "./wasm_consts.ts";
import {WasmError} from "./wasm_types.ts";
import {OP_ADD, OP_DIV, OP_EQ, OP_GE, OP_GT, OP_LE, OP_LT, OP_MUL, OP_NE, OP_NEG, OP_NOT, OP_REM, OP_SUB} from "../../ops.ts";
import {type CPrim, type CAtom} from "../../frontend/cps_ir.ts";
import {anyref, constF64, emitStrCat, f32, f64, i32, i64, pushRef, unboxSlice} from "./wasm_body.ts";
import {selectBool, emitFail, i31of, CMP_OPS, rebox, boxShapeOf, planeLocal} from "./wasm_emit.ts";
import {type Walk, resolveT, pushAtom, atomRef, adaptRaw, widthHelper, typedLocal} from "./wasm_term_walk.ts";

// ---------------------------------------------------------------------------
// Prim emitters: pure computations, never suspend. A prim evaluates its
// operands, runs the operation inline, and returns its (boxed, unless a raw
// destination width is supplied) result local.

// ---------------------------------------------------------------------------
// Prims: pure computations, never suspend.

export function emitPrim(wk: Walk, p: CPrim, rawW?: string): number {
  const f = wk.f, b = f.body;
  switch (p.t) {
    case "op": {
      if (rawW !== undefined) {
        // Raw result path (a typed destination slot): the unboxed width
        // value parks in a plane local.
        const res = planeLocal(f, rawW);
        emitOpPrim(wk, p, rawW);
        b.localSet(res);
        return res;
      }
      const res = anyref(f);
      emitOpPrim(wk, p);
      b.localSet(res);
      return res;
    }
    case "arr": {
      const blk = anyref(f);
      b.i32Const(p.args.length);
      b.arrayNew(1);
      b.localSet(blk);
      for (let k = 0; k < p.args.length; k++) {
        // Value-explicit order: the element's ref before the destination.
        const r = anyref(f);
        pushAtom(wk, p.args[k]);
        b.localSet(r);
        b.localGet(blk);
        b.refCast(1, true);
        b.i32Const(k);
        b.localGet(r);
        b.arraySet();
      }
      b.localGet(blk);
      b.refCast(1, true);
      if (p.kind === "tup") b.structNew(12); // $TUP
      else {
        b.i32Const(0);
        b.i32Const(p.args.length);
        b.structNew(3); // slice window {data, 0, n}
      }
      const res = anyref(f);
      b.localSet(res);
      return res;
    }
    case "as":
      return emitAsPrim(wk, p);
    case "field": {
      const o = anyref(f);
      pushAtom(wk, p.obj);
      b.localSet(o);
      return emitFieldRead(wk, o, p.idx, p.name);
    }
  }
}

// Field access with the tuple/array runtime dispatch (the IR prim carries
// no shape mark — the interpreter runtime-dispatches on the value, and so
// does the codegen; the bounds failures carry the field name exactly like
// evalPrim).
function emitFieldRead(wk: Walk, o: number, idx: number, name: string): number {
  const f = wk.f, b = f.body;
  const res = anyref(f);
  b.localGet(o);
  b.refTest(12, false); // $TUP
  b.if(w.ANYREF); // both arms leave the field value (an anyref box)
  {
    const blk = anyref(f);
    b.localGet(o);
    b.refCast(12, true);
    b.structGet(12, 0);
    b.localSet(blk);
    b.localGet(blk);
    b.refCast(1, true);
    b.arrayLen();
    b.i32Const(idx);
    b.num(w.LEU);
    b.if();
    emitFail(wk.em, f, w.FAIL_FIELD_OOB, wk.em.lay.strStatics.get(name) ?? null,
      constF64(f, idx),
      () => { b.localGet(blk); b.refCast(1, true); b.arrayLen(); b.num(w.CONV_I32); },
      constF64(f, 0));
    b.end();
    b.localGet(blk);
    b.refCast(1, true);
    b.i32Const(idx);
    b.arrayGet(1);
  }
  b.els();
  {
    const d = anyref(f), off = i32(f), len = i32(f);
    b.localGet(o);
    unboxSlice(f, d, off, len);
    b.localGet(len);
    b.i32Const(idx);
    b.num(w.LEU);
    b.if();
    emitFail(wk.em, f, w.FAIL_FIELD_OOB, wk.em.lay.strStatics.get(name) ?? null,
      constF64(f, idx),
      () => { b.localGet(len); b.num(w.CONV_I32); },
      constF64(f, 0));
    b.end();
    b.localGet(d);
    b.refCast(1, true);
    b.localGet(off);
    b.i32Const(idx);
    b.num(w.ADD);
    b.arrayGet(1);
  }
  b.end();
  b.localSet(res);
  return res;
}

// @as conversion (keyed by the prim's target stamp and the operand atom's
// stamp): trunc (float→int, toward zero),
// boolnum (bool→0/1), else width adaptation via the adaptive helpers.
function emitAsPrim(wk: Walk, p: CPrim & {t: "as"}): number {
  const em = wk.em, f = wk.f, b = f.body;
  const targetW = p.stamp;
  const v = anyref(f);
  pushAtom(wk, p.arg);
  b.localSet(v);
  if (p.asKind === "trunc") {
    // float -> int: truncate toward zero at i64 width, then wrap to the
    // target — the interpreter's Math.trunc + normWidth semantics (spec
    // §3.1). i64.trunc_f64_s is exact for every f64 integral value below
    // 2^63; beyond that the interpreter wraps mod 2^64 while wasm traps
    // (pinned divergence, no cheap in-wasm wrap).
    b.localGet(v);
    b.readBoxPayload(0);
    b.num(w.I64_TRUNC_F64);
    if (targetW === "i64") {
      const t = i64(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(w.SHAPE_I64);
    } else if (targetW === "u64") {
      // Same two's-complement i64 bits; the $U64 box unmasks them unsigned.
      const t = i64(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(w.SHAPE_U64);
    } else {
      b.num(w.I32_WRAP_I64);
      if (targetW === "u8") {
        b.i32Const(255);
        b.num(w.AND);
      }
      const t = i32(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(targetW === "i32" ? w.SHAPE_I32 : w.SHAPE_U32);
    }
  } else if (p.asKind === "boolnum") {
    // bool -> 0/1 boxed at the TARGET width (the interpreter's
    // normWidth(v ? 1 : 0, stamp)); fTruthy yields the i32, then rebox.
    b.localGet(v);
    b.callFn(em.ix.fTruthy);
    if (targetW === "i32") {
      const t = i32(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(7);
    } else if (targetW === "u32") {
      const t = i32(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(8);
    } else if (targetW === "u8") {
      const t = i32(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(8); // 0/1 are in byte range — no mask
    } else if (targetW === "i64") {
      b.num(w.I64_EXTEND_I32_S);
      const t = i64(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(9);
    } else if (targetW === "u64") {
      b.num(w.I64_EXTEND_I32_U);
      const t = i64(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(10);
    } else if (targetW === "f32") {
      b.num(w.CONV_F32_I32);
      const t = f32(f);
      b.localSet(t);
      b.localGet(t);
      b.structNew(11);
    } else {
      b.num(w.CONV_I32); // f64 (default/undefined target)
      b.callFn(em.ix.fBox);
    }
  } else {
    // Width adaptation: adaptive unbox to the target, rebox at its shape.
    // u8 masks after the helper: sources outside the f64-plane conversion
    // path (e.g. @as of an i64) can exceed 255, and the interpreter's
    // normWidth(& 255) wraps where the raw unbox does not.
    b.localGet(v);
    if (targetW !== undefined && targetW !== "f64") b.callFn(widthHelper(em, targetW));
    if (targetW === "u8") {
      b.i32Const(255);
      b.num(w.AND);
    }
    if (targetW === undefined || targetW === "f64") {
      b.callFn(em.ix.fNum64); // adaptive unbox: the source rides in its own box
      b.callFn(em.ix.fBox);
    } else b.structNew(boxShapeOf(targetW));
  }
  const res = anyref(f);
  b.localSet(res);
  return res;
}

// Stamped operator computation over IR atoms, operands loaded from atoms.
// Leaves the boxed result on the stack.
// A var operand's raw read at the site's width — emitted when the operand
// needs special handling beyond the generic box read (returns true), left to
// the generic path otherwise (returns false):
// - a divergent read (the stored box rides the binding's width, this site
//   flexed to another) unboxes adaptively to f64, then converts to the op's
//   raw plane;
// - a numeric entry's param local reads straight off the raw local (no box,
//   no unbox); a different width (only reachable via @as chains) boxes at
//   the local's own width first so the adaptive helper sees a proper box;
// - a typed slot's local (tloc keeps it out of resolveT's locals search)
//   follows the same unbox discipline as raw params.
function pushVarArg(wk: Walk, a: CAtom & {t: "var"}, wkName: string): boolean {
  const em = wk.em, f = wk.f, b = f.body;
  if (a.adaptFrom !== undefined) {
    pushRef(f, atomRef(wk, a));
    b.callFn(em.ix.fNum64);
    adaptRaw(f, wkName);
    return true;
  }
  const r = resolveT(wk.ts, a.name);
  if (r !== null && r.raw !== undefined) {
    b.localGet(r.local!);
    if (r.raw !== wkName) {
      rebox(em, f, r.raw);
      b.callFn(wkName === "f64" ? em.ix.fNum64 : widthHelper(em, wkName));
    }
    return true;
  }
  for (const l of wk.ts) {
    const tw = l.typed?.get(a.name);
    if (tw === undefined) continue;
    const tl = typedLocal(wk, l, a.name, tw);
    b.localGet(tl);
    if (tw !== wkName) {
      rebox(em, f, tw);
      b.callFn(wkName === "f64" ? em.ix.fNum64 : widthHelper(em, wkName));
    }
    return true;
  }
  return false;
}

// div/rem: integer division traps on ÷0 (the interpreter fails identically
// via ef_fail), signed `/` also guards INT_MIN ÷ -1 (wasm's div_s overflows
// there; rem by -1 is fine — REMS of INT_MIN by -1 is 0). Floats run in f64:
// rem via FDIV/FTRUNC (the interpreter's raw f64 `%`), / promoted then
// frounded at f32 (the site's norm).
// Integer div/rem and sub/mul raw-plane opcodes, indexed by width class.
// div/rem rows: 0 = i32, 1 = u32/u8, 2 = i64, 3 = u64 (the f32/f64 planes
// never reach the integer path). sub/mul rows: 0 = f32, 1 = narrow
// (i32/u32/u8), 2 = wide (i64/u64), 3 = f64.
const DIV_OPS = [w.DIVS, w.DIVU, w.I64_DIVS, w.I64_DIVU];
const REM_OPS = [w.REMS, w.REMU, w.I64_REMS, w.I64_REMU];
const SUB_OPS = [w.F32_SUB, w.SUB, w.I64_SUB, w.FSUB];
const MUL_OPS = [w.F32_MUL, w.MUL, w.I64_MUL, w.FMUL];

function emitDivRem(wk: Walk, p: CPrim & {t: "op"}, unbox: (i: number) => number, boxW: () => void): void {
  const em = wk.em, f = wk.f, b = f.body;
  const wkName = p.stamp;
  const isF32 = wkName === "f32", isI32 = wkName === "i32", isU32 = wkName === "u32";
  const isI64 = wkName === "i64", isU64 = wkName === "u64";
  const isU8 = wkName === "u8";
  const isNarrow = isI32 || isU32 || isU8, isWide = isI64 || isU64;
  const name = p.op;
  const guardDivOverflow = (x: number, y: number): void => {
    if (name !== OP_DIV || !(isI32 || isI64)) return;
    b.localGet(y);
    if (isWide) b.i64Const(-1n); else b.i32Const(-1);
    b.num(isWide ? w.I64_EQ : w.EQ);
    b.localGet(x);
    if (isWide) b.i64Const(-(2n ** 63n)); else b.i32Const(-2147483648);
    b.num(isWide ? w.I64_EQ : w.EQ);
    b.num(w.AND);
    b.if(0x40);
    emitFail(em, f, w.FAIL_INT_OVERFLOW, null, constF64(f, 0), constF64(f, 0), constF64(f, 0));
    b.end();
  };
  if (isNarrow || isWide) {
    const x = unbox(0), y = unbox(1);
    b.localGet(y);
    b.num(isWide ? w.I64_EQZ : w.EQZ);
    b.if(0x40);
    emitFail(em, f, w.FAIL_DIV_ZERO, null, constF64(f, 0), constF64(f, 0), constF64(f, 0));
    b.end();
    guardDivOverflow(x, y);
    // The width class indexes the opcode rows above (i32 → 0, u32/u8 → 1,
    // i64 → 2, u64 → 3).
    const wi = isI32 ? 0 : isU32 || isU8 ? 1 : isI64 ? 2 : 3;
    b.localGet(x);
    b.localGet(y);
    b.num((name === OP_DIV ? DIV_OPS : REM_OPS)[wi]);
    boxW();
    return;
  }
  if (name === OP_REM) {
    const x = unbox(0), y = unbox(1);
    let xs = x, ys = y;
    if (isF32) {
      // The whole computation runs in the f64 plane (like the
      // interpreter's raw f64 `%`), so the f32 operands must live in
      // f64 locals before FMUL/FSUB consume them.
      const x64 = f64(f), y64 = f64(f);
      b.localGet(x); b.num(w.F64_PROMOTE); b.localSet(x64);
      b.localGet(y); b.num(w.F64_PROMOTE); b.localSet(y64);
      xs = x64; ys = y64;
    }
    const t = f64(f);
    b.localGet(xs); b.localGet(ys); b.num(w.FDIV); b.num(w.FTRUNC); b.localSet(t);
    b.localGet(xs); b.localGet(ys); b.localGet(t); b.num(w.FMUL); b.num(w.FSUB);
    if (isF32) b.num(w.F32_DEMOTE);
  } else {
    const x = unbox(0), y = unbox(1);
    if (isF32) {
      // The interpreter computes float / in f64 and frounds the result
      // (the site's norm) — promote, divide, demote for the f32 box.
      b.localGet(x); b.num(w.F64_PROMOTE);
      b.localGet(y); b.num(w.F64_PROMOTE);
      b.num(w.FDIV); b.num(w.F32_DEMOTE);
    } else { b.localGet(x); b.localGet(y); b.num(w.FDIV); }
  }
  boxW();
}

function emitOpPrim(wk: Walk, p: CPrim & {t: "op"}, rawW?: string): void {
  const em = wk.em, f = wk.f, b = f.body;
  const wkName = p.stamp;
  const isF32 = wkName === "f32", isI32 = wkName === "i32", isU32 = wkName === "u32";
  const isI64 = wkName === "i64", isU64 = wkName === "u64";
  const isU8 = wkName === "u8";
  // u8 arithmetic runs on the i32 plane but wraps mod 256 — wasm's i32 ops
  // only wrap mod 2^32, so every u8-producing op masks its result; div/rem
  // of masked operands stay in range and need no mask.
  const mask8 = (): void => { if (isU8) { b.i32Const(255); b.num(w.AND); } };
  const isNarrow = isI32 || isU32 || isU8, isWide = isI64 || isU64;
  const name = p.op;
  // A stamped operand at the site's width reads its box payload directly
  // (the checker's stamps-before-calls discipline guarantees the shape);
  // anything else goes through the adaptive helper — including the f64
  // plane ($num64), which unboxes the operand for raw arithmetic.
  const pushArg = (i: number): void => {
    const a = p.args[i];
    if (a.t === "var" && pushVarArg(wk, a, wkName)) return;
    if (a.stamp === wkName) {
      // Same-width box: cast to its shape and read the raw payload (the
      // payload type follows the shape — $I64 carries i64, $F64 f64, ...).
      pushRef(f, atomRef(wk, a));
      b.readBoxPayload(boxShapeOf(wkName));
    } else {
      pushRef(f, atomRef(wk, a));
      b.callFn(wkName === "f64" ? em.ix.fNum64 : widthHelper(em, wkName));
    }
  };
  const unbox = (i: number): number => {
    const loc = planeLocal(f, wkName);
    pushArg(i);
    b.localSet(loc);
    return loc;
  };
  const boxW = (): void => { if (rawW === undefined) rebox(em, f, wkName); };
  switch (name) {
    case OP_ADD: {
      if (wkName === "f64") {
        const a = anyref(f), bv = anyref(f);
        pushAtom(wk, p.args[0]);
        b.localSet(a);
        pushAtom(wk, p.args[1]);
        b.localSet(bv);
        b.localGet(a); b.refTest(0, false);
        b.localGet(bv); b.refTest(0, false);
        b.num(w.AND);
        b.if(rawW === undefined ? w.ANYREF : 0x7c); // f64 valtype
        b.localGet(a); b.readBoxPayload(0);
        b.localGet(bv); b.readBoxPayload(0);
        b.num(w.FADD);
        if (rawW === undefined) b.callFn(em.ix.fBox);
        b.els();
        if (rawW === undefined) {
          b.localGet(a); b.refTest(2, false);
          b.localGet(bv); b.refTest(2, false);
          b.num(w.AND);
          b.if(w.ANYREF);
          emitStrCat(f, a, bv);
          b.els(); b.refNull(w.ANYREF);
          b.end();
        } else {
          // A typed numeric destination (every arg numerically stamped)
          // makes the string arm statically impossible; unreachable keeps
          // the if/else arms type-consistent with the f64 result.
          b.unreachable();
        }
        b.end();
        break;
      }
      {
        const x = unbox(0), y = unbox(1);
        b.localGet(x);
        b.localGet(y);
        b.num(isF32 ? w.F32_ADD : isWide ? w.I64_ADD : w.ADD);
        mask8();
        boxW();
      }
      break;
    }
    case OP_SUB: case OP_MUL: {
      const x = unbox(0), y = unbox(1);
      // The width class indexes the opcode rows above (f32 → 0, narrow →
      // 1, wide → 2, f64 → 3).
      const wi = isF32 ? 0 : isNarrow ? 1 : isWide ? 2 : 3;
      b.localGet(x);
      b.localGet(y);
      b.num((name === OP_SUB ? SUB_OPS : MUL_OPS)[wi]);
      mask8();
      boxW();
      break;
    }
    case OP_DIV: case OP_REM: {
      emitDivRem(wk, p, unbox, boxW);
      break;
    }
    case OP_NEG: {
      const x = unbox(0);
      if (isF32) {
        b.localGet(x); b.num(w.F32_NEG);
      } else if (isNarrow) {
        b.i32Const(0); b.localGet(x); b.num(w.SUB);
        mask8();
      } else if (isWide) {
        b.i64Const(0n); b.localGet(x); b.num(w.I64_SUB);
      } else {
        b.localGet(x); b.num(w.FNEG);
      }
      boxW();
      break;
    }
    case OP_LT: case OP_GT: case OP_LE: case OP_GE: {
      const x = unbox(0), y = unbox(1);
      selectBool(em, f, () => {
        b.localGet(x);
        b.localGet(y);
        b.num(CMP_OPS[name][wkName]);
      });
      break;
    }
    case OP_EQ: case OP_NE: {
      if (wkName !== "f64") {
        const x = unbox(0), y = unbox(1);
        selectBool(em, f, () => {
          b.localGet(x); b.localGet(y);
          b.num(isF32 ? w.F32_EQ : isWide ? w.I64_EQ : w.EQ);
        });
        if (name === OP_NE) {
          i31of(b);
          b.num(w.EQZ);
          selectBool(em, f);
        }
        break;
      }
      pushAtom(wk, p.args[0]);
      pushAtom(wk, p.args[1]);
      b.callFn(em.ix.fEq);
      if (name === OP_NE) {
        i31of(b);
        b.num(w.EQZ);
        selectBool(em, f);
      }
      break;
    }
    case OP_NOT: {
      pushAtom(wk, p.args[0]);
      b.callFn(em.ix.fTruthy);
      b.num(w.EQZ);
      selectBool(em, f);
      break;
    }
    default:
      throw new WasmError(`internal: no inline emitter for operator ${name}`);
  }
  // The prim's norm re-normalizes a result computed in a different plane
  // than the app node's stamp (identity otherwise). The raw path only
  // fires for identity norms (the caller gates rawW), so a norm pass
  // would consume an unboxed value — skip it.
  if (rawW === undefined && p.norm !== undefined && p.norm !== wkName) {
    const r = anyref(f);
    b.localSet(r);
    b.localGet(r);
    if (p.norm !== "f64") b.callFn(widthHelper(em, p.norm));
    rebox(em, f, p.norm);
  }
}

