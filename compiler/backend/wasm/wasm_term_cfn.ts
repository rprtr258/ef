import * as w from "./wasm_consts.ts";
import {_T, type IndexRegistrar} from "./wasm_types.ts";
import {type CIr, type CTerm} from "../../frontend/cps_ir.ts";
import {Fn, anyref, newFn, slot, storeSlot, typed, walkLoop, type Indices, register} from "./wasm_body.ts";
import {type Emit, emitDispatch, hdlGet, rebox, tracePoint} from "./wasm_emit.ts";
import {type Plan, type TScope, hdlP, entryLevel, analyzeEscapes} from "./wasm_plan.ts";
import {type Walk, addLocal, extendFrame} from "./wasm_term_walk.ts";
import {escapedParams} from "./wasm_term_devirt.ts";
import {emitTerm} from "./wasm_term.ts";

// ---------------------------------------------------------------------------
// Case/ret/resume fn machinery + orchestration: the handle case bodies
// (T_KABI over the hframe), the identity-ret and ret-resume fragments, and
// the per-compile emit orchestration — CFn bodies (boxed + numeric entries),
// case fns, ret-resume fns, and main.

// Case fns (T_KABI over the hframe): the exit binder is the k param; op
// cases read their resume binder from the hframe (written at the perform
// site); the Return case's prologue materializes its identity resume.
function emitCaseBody(em: Emit, f: Fn, body: CTerm, base: TScope, esc: Set<string>, exitName: string, retResumeIdx: number | undefined): void {
  const wk: Walk = {em, f, ts: base, kL: 1, esc, labels: [], depth: 0, exitName, tloc: new Map()};
  tracePoint(em, f, `case f${f.fid} enter`);
  if (retResumeIdx !== undefined) {
    // resume binder (the hframe's last slot) := $CLO{retResume, env = this
    // hframe} — the funcref is the plan's per-handle ret-resume record (the
    // plan's counter indexes into the ret-resume block, not the raw table).
    // The trailing slot keeps the Return completion from clobbering the op
    // resume binder at npMax (see wasm_pipeline.ts's hframe layout).
    const clo = anyref(f);
    const bb = f.body;
    bb.i32Const(em.ix.retResFns[retResumeIdx].idx);
    bb.refI31();
    bb.localGet(0);
    bb.i32Const(0);
    bb.refI31();
    bb.i32Const(0); // CPS entry (T_KABI)
    bb.refI31();
    bb.i32Const(0); // resume binders have no numeric entry
    bb.refI31();
    bb.i32Const(0);
    bb.refI31();
    bb.structNew(6);
    bb.localSet(clo);
    storeSlot(f, base[0].size - 1, () => bb.localGet(clo));
  }
  addLocal(base[0], exitName, 1);
  emitTerm(wk, body);
}

// Identity ret fn (no explicit Return case): deliver hf[slot] through k.
// The terminal-return fragment: (frame, v, kNext) -> v — the direct-fn
// dcall fallbacks' terminal chain link (see cellNextE). A plain return:
// the dispatcher's return_call chain unwinds the value to the direct fn's
// return.
export function emitTerminalRet(em: Emit, f: Fn): void {
  f.em = em;
  f.body.localGet(1);
  em.funcs.push(f);
}

function emitIdRetFn(em: Emit, f: Fn, slot: number): void {
  const b = f.body;
  const v = anyref(f);
  b.localGet(0);
  b.structGet(4, 1);
  b.i32Const(slot);
  b.arrayGet(1);
  b.localSet(v);
  emitDispatch(em, f, v);
}

// The ret case's identity resume: (frame, k) -> the done value (the Return
// slot of the frame the K_BND sentinel stored it in — the $CLO env),
// dispatched through k — exactly the interpreter's
// `native((_a, k2) => k2(out.value))`.
function emitRetResumeFn(em: Emit, f: Fn, slot: number): void {
  const b = f.body;
  const v = anyref(f);
  b.localGet(0); // the $CLO env (the invocation's hframe)
  b.structGet(4, 1);
  b.i32Const(slot);
  b.arrayGet(1);
  b.localSet(v);
  emitDispatch(em, f, v);
}

// The shared resume fn — its record layout and hctx re-consing are
// IR-independent; the slice head is the perform's k-operand cell.
export function emitResumeFn(em: Emit, rf: Fn): void {
  rf.em = em;
  tracePoint(em, rf, "resumeFn enter");
  {
    const b = rf.body;
    const v = anyref(rf), rec = anyref(rf), head = typed(rf, _T.RF[5]);
    const recSlot = (n: number): void => {
      b.localGet(rec);
      b.refCast(4, true);
      b.structGet(4, 1);
      b.i32Const(n);
      b.arrayGet(1);
    };
    slot(rf, 0);
    b.localSet(v); // the resumed value: the closure call frame's slot 0
    b.localGet(0);
    b.structGet(4, 0); // the capture record (env frame)
    b.localSet(rec);
    // The paper's resumption: cons a fresh $HDLCTX onto hctx — the handler
    // re-armed on top of the RESUMER's context — then dispatch the resumed
    // value into the captured chain (rec[0], the live perform-site k cell,
    // shared untouched). No slice copy, no splice, no off-chain rewrite;
    // multi-shot resume just re-conses, and every cell in the sub-run that
    // tails into the K_BND sentinel resolves through the fresh entry.
    // rec[4] = the reversed chain of boundaries the perform forwarded over
    // (record-private copies, innermost LAST). Re-cons them above the fresh
    // entry: the sub-run stays lexically inside them, so its ops match them
    // first and its completions re-enter their Return paths before reaching
    // the fresh boundary (the paper's Mforward consing).
    const fresh = anyref(rf), prev = anyref(rf), sn = anyref(rf);
    b.i31Const(w.K_HDL);
    recSlot(1); // the matched boundary's case table
    recSlot(2); // the invocation's hfc
    b.globalGet(em.lay.ctxG); // outer = the resumer's context
    b.refCast(21, true);
    b.localGet(1); // kret = the k this closure was invoked with
    b.structNew(21);
    b.localSet(fresh);
    b.localGet(fresh);
    b.localSet(prev);
    recSlot(4);
    b.localSet(sn);
    walkLoop(rf, 
      () => { b.localIsNull(sn); },
      () => {
        b.i31Const(w.K_HDL);
        hdlGet(b, sn, 1); // tab (verbatim)
        hdlGet(b, sn, 2); // hframe (verbatim)
        b.localGet(prev); // outer = the chain built so far
        b.refCast(21, true);
        hdlGet(b, sn, 4); // kret (verbatim)
        b.structNew(21);
        b.localSet(prev);
        hdlGet(b, sn, 3); // next skipped boundary (toward S1)
        b.localSet(sn);
      },
    );
    b.localGet(prev); // copyS1, or fresh when nothing was forwarded
    b.globalSet(em.lay.ctxG);
    recSlot(0);
    b.refCast(5, true);
    b.localSet(head);
    emitDispatch(em, rf, v, head);
  }
  em.funcs.push(rf);
}

// ---------------------------------------------------------------------------
// Orchestration: emit all functions of a compile.

// CFns (T_KABI over their captured scope + params) and main (T_KABI over
// the global frame). Letk thunks are created during the walks (makeRestThunk
// appends them to em.thunks in creation order). Case fns, identity rets and
// ret resumes are emitted into em.funcs in plan order — the caller (wasm.ts)
// sequences: helpers → this → builtins → thunks → main.
export function emitCfns(em: Emit, ir: CIr): void {
  for (let i = 0; i < ir.funcs.length; i++) {
    const fn = ir.funcs[i];
    const base = em.plan.cfnBase.get(i)!;
    const paramsL = entryLevel(fn);
    const f = em.ix.cfnFns[i];
    f.em = em;
    // PR3 v1: cfn params stay boxed. The generic map/each/flatmap
    // trampolines box the callback's INDEX argument through $F64's fBox
    // regardless of the declared param width, so an entry-side unbox to
    // the declared width would ref.cast-fail — param typing needs a
    // caller-ABI guarantee first.
    if (fn.direct === true) {
      // Direct ABI: (frame) -> anyref — no continuation operand. The kL
      // local is never set (null): generic land-cell paths inside (a dcall's
      // CPS-entry branch) build cells whose next is null, so their completions
      // return instead of walking a chain. dret returns the boxed value.
      const knull = typed(f, _T.RF[5]);
      const wk: Walk = {
        em, f, ts: [paramsL, ...base], kL: knull,
        esc: analyzeEscapes(fn.body), labels: [], depth: 0, directFn: true, kTerminal: true, tloc: new Map(),
      };
      addLocal(wk.ts[0], "$ret", knull); // never referenced (dret boundary)
      emitTerm(wk, fn.body);
      em.funcs.push(f);
      continue;
    }
    const wk: Walk = {
      em, f, ts: [paramsL, ...base], kL: 1,
      esc: analyzeEscapes(fn.body), labels: [], depth: 0, tloc: new Map(),
    };
    addLocal(wk.ts[0], "$ret", 1);
    emitTerm(wk, fn.body);
    em.funcs.push(f);
  }
  // Numeric direct-ABI entries (ir.funcs order — the dnum block's layout
  // order). The frame operand is the closure's captured env; the entry
  // itself extends it into the activation frame for the body's binds.
  // Slots 0..n-1 stay dead (params ride raw locals — the walk's slot
  // numbering keeps matching the planned scopes); params a cross-function
  // unit can read through the frame chain box into their slot at entry.
  let dn = 0;
  for (let i = 0; i < ir.funcs.length; i++) {
    const num = em.plan.numEntry[i];
    if (num === null) continue;
    const fn = ir.funcs[i];
    const base = em.plan.cfnBase.get(i)!;
    const esc = analyzeEscapes(fn.body);
    const escaped = escapedParams(fn, esc);
    const f = em.ix.dnumFns[dn++];
    f.em = em;
    const paramsL = entryLevel(fn);
    paramsL.raw = new Map();
    for (let k = 0; k < fn.params.length; k++) {
      if (!escaped.has(fn.params[k])) {
        addLocal(paramsL, fn.params[k], 1 + k); // frame param is local 0
        paramsL.raw.set(fn.params[k], num.ws[k]);
      }
    }
    const knull = typed(f, _T.RF[5]);
    const wk: Walk = {
      em, f, ts: [paramsL, ...base], kL: knull,
      esc, labels: [], depth: 0, directFn: true, kTerminal: true, rawRet: num.r, tloc: new Map(),
    };
    addLocal(wk.ts[0], "$ret", knull); // never referenced (dret boundary)
    // Activation frame over the captured env: the body's binds live in its
    // slots (slot indices already include the dead param reservations).
    const fp = extendFrame(wk, em.plan.cfnParams.get(i)!.size);
    const bb = f.body;
    bb.localGet(fp);
    bb.localSet(0);
    for (let k = 0; k < fn.params.length; k++) {
      if (!escaped.has(fn.params[k])) continue;
      const pv = 1 + k;
      storeSlot(f, k, () => {
        bb.localGet(pv);
        rebox(em, f, num.ws[k]);
      });
    }
    emitTerm(wk, fn.body);
    em.funcs.push(f);
  }
}

// CFn declarations: boxed entries (T_DABI/T_KABI by the devirt's direct
// classification) + numeric direct-ABI entries, created + registered here
// context-free in ir.funcs order so every funcref and its final sig exist
// before any body resolves a (possibly forward) call target; emitCfns
// fills the bodies in the same order.
export function registerCfns(reg: IndexRegistrar, ix: Indices, ir: CIr, plan: Plan): void {
  ix.cfnFns = ir.funcs.map((fn, i) => {
    const f = newFn(fn.direct === true ? 1 : 2);
    register(reg, `cfn${i}`, f, fn.direct === true ? w.T_DABI : w.T_KABI);
    return f;
  });
  for (let i = 0; i < ir.funcs.length; i++) {
    const num = plan.numEntry[i];
    if (num === null) continue;
    const f = newFn(1 + num.ws.length);
    register(reg, `dnum${i}`, f, num.sig);
    ix.numFn.set(i, f.idx);
    ix.dnumFns.push(f);
  }
}

// Case-fn declarations (op cases + explicit Return cases, fnIdx order) and
// per-handle identity rets (idRetIdx order), created + registered here
// context-free so the case tables layoutStatics builds carry their
// funcrefs; emitCaseFns fills the bodies in the same order.
export function registerCaseFns(reg: IndexRegistrar, ix: Indices, plan: Plan): void {
  for (const hdl of plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    for (const c of hdl.cases) {
      if (c.op === "Return") continue;
      const f = newFn(2);
      register(reg, `case${hp.hdlIdx}:${c.op}`, f, w.T_KABI);
      ix.caseFns.push(f);
    }
    if (hdl.cases.some(c => c.op === "Return")) {
      const f = newFn(2);
      register(reg, `retcase${hp.hdlIdx}`, f, w.T_KABI);
      ix.caseFns.push(f);
    }
  }
  for (const hdl of plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    if (hp.idRetIdx === undefined) continue;
    const f = newFn(2);
    register(reg, `idret${hp.hdlIdx}`, f, w.T_KABI);
    ix.idRetFns.push(f);
  }
}

// Ret-resume declarations (one per handle with an explicit Return case,
// retResumeIdx order), created + registered here context-free; bodies are
// filled by emitRetResumes in the same order.
export function registerRetResumes(reg: IndexRegistrar, ix: Indices, plan: Plan): void {
  for (const hdl of plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    if (hp.retResumeIdx === undefined) continue;
    const f = newFn(2);
    register(reg, `retres${hp.hdlIdx}`, f, w.T_KABI);
    ix.retResFns.push(f);
  }
}

// Case fns + identity rets + ret resumes, in plan order (registration order —
// registerCaseFns/registerRetResumes — is the module's function order).
export function emitCaseFns(em: Emit): void {
  // The identityRet fn (registered by the index phase) holds the shared
  // default-Return body for npMax=0 handles without an explicit Return
  // case: read the Return value emitDispatch stashed in hframe slot 1,
  // dispatch it through k.
  const idf = em.ix.identityRet;
  idf.em = em;
  emitIdRetFn(em, idf, 1);
  em.funcs.push(idf);
  // Pass 1: every case fn (op cases + explicit Return cases) — they fill
  // the contiguous case block (registration order), so they must all be
  // emitted before the identity rets (pass 2), which follow them in the fn
  // list. A per-handle interleaving here would collide funcrefs once a
  // program has two handles without explicit Return cases.
  for (const hdl of em.plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    const cases = hdl.cases;
    let ci = 0;
    for (const c of cases) {
      if (c.op === "Return") continue;
      const cp = hp.caseP[ci++];
      const f = em.ix.caseFns[cp.fnIdx];
      f.em = em;
      emitCaseBody(em, f, c.body, cp.base, cp.esc, hdl.exit, undefined);
      em.funcs.push(f);
    }
    const retCase = cases.find(c => c.op === "Return");
    if (retCase !== undefined) {
      const cp = hp.retP!;
      const f = em.ix.caseFns[cp.fnIdx];
      f.em = em;
      emitCaseBody(em, f, retCase.body, cp.base, cp.esc, hdl.exit, hp.retResumeIdx);
      em.funcs.push(f);
    }
  }
  // Pass 2: per-handle identity rets (handles without an explicit Return
  // case), in plan order over the idRet block.
  for (const hdl of em.plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    if (hp.idRetIdx === undefined) continue;
    const npMax = Math.max(0, ...hdl.cases.map(c => c.params.length));
    const f = em.ix.idRetFns[hp.idRetIdx];
    f.em = em;
    emitIdRetFn(em, f, npMax + 1);
    em.funcs.push(f);
  }
}

// Ret-resume fns (one per handle with an explicit Return case).
export function emitRetResumes(em: Emit): void {
  for (const hdl of em.plan.hdlOrder) {
    const hp = hdlP(hdl)!;
    if (hp.retResumeIdx === undefined) continue;
    const cases = hdl.cases;
    const npMax = Math.max(0, ...cases.map(c => c.params.length));
    const f = em.ix.retResFns[hp.retResumeIdx];
    f.em = em;
    emitRetResumeFn(em, f, npMax + 1);
    em.funcs.push(f);
  }
}

// The program term over the global frame; halt returns the program result
// (run() is the only non-tail caller in the chain). Returns the main fn for
// the caller (wasm.ts) to push last and hand to emitInits.
export function emitMain(em: Emit, ir: CIr): Fn {
  const f = newFn(2, em);
  f.em = em;
  const wk: Walk = {
    em, f, ts: [em.plan.globalLvl], kL: 1,
    esc: analyzeEscapes(ir.term), labels: [], depth: 0, tloc: new Map(),
  };
  emitTerm(wk, ir.term);
  return f;
}
