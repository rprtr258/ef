// IR term emitters (stage 2): wasm codegen over the CPS IR from cps.ts.
// Every "rest of computation" already exists in the IR as a named `letk`
// continuation, so the emitter is a direct term walk:
//
// - non-materialized letks (referenced only by jumps from code that cannot
//   have suspended since their installation) become wasm blocks (loops when
//   the body jumps back); `jump` stores the param into the letk's slot and
//   brs. Their freeze lists are vacuous: no suspension can occur between
//   installation and entry, and temps are bind-once per prim site.
// - materialized letks (named as call/perform/handle k operands, or jumped
//   to from inside a materialized letk's body — i.e. any cross-fn
//   reference) install a K_RET cell {thunk, F_n, next = ambient k} at
//   execution; their body emits into a T_III_I thunk (frame, v, kNext).
//   The freeze temps are captured into F_n at installation (multi-shot
//   frozen accs); each entry runs over a fresh activation frame. In the
//   thunk, $ret/$exit resolve to the kNext param.
// - `call` is always a tail call (the term has nothing after it; the k
//   operand carries the rest), reusing emitCallClosure's boxed ABI.
// - `perform` boxes its atoms into the op-args carrier, resolves the
//   k-operand cell (the reified continuation — the converter guarantees it
//   denotes the ambient continuation), walks the hctx boundary stack for a
//   handler (O(1) for the innermost; forwarding follows outer pointers),
//   records the live k cell + the reversed chain of forwarded boundaries
//   in the resume record and tail-calls the case body over an hframe copy;
//   with no handler the host fallback runs and the value dispatches
//   through the k cell.
// - `handle` pushes a $HDLCTX boundary {case table, hframe, outer, kret}
//   onto the hctx global (handler boundaries never sit in K-cell chains)
//   and binds the ret binder to the K_BND sentinel (frame slot + local);
//   case bodies emit as T_KABI functions over the hframe with the exit
//   binder bound to their k param. The Return case's resume binder
//   (identity returning the done value) is materialized by the ret case
//   fn's prologue.
//
// The frame model mirrors the interpreter's Env chain exactly (that is the
// contract capts/freeze assume): scope nodes, materialized-letk definition
// frames and their per-entry activation frames, and CFn param frames all
// extend; non-materialized letks bind their param in the current frame;
// bind/let/mkfn/dlet store into the current frame; a handle's ret-binder
// slot lives in the current frame. Frame sizes and slot indices come from
// wasm_plan.ts (planIr — a traversal mirroring this walk exactly); its
// per-node annotations are read through the plan module's accessors, its
// levels and Plan read-only.
//
// The walker's support layers live beside it: wasm_term_walk.ts (the Walk
// state, scope resolution and the atom/frame primitives), wasm_term_prim.ts
// (prims), wasm_term_devirt.ts (direct/devirt call specialization) and
// wasm_term_cfn.ts (case/ret/resume fns + the emit orchestration).

import * as w from "./wasm_consts.ts";
import {WasmError, _T} from "./wasm_types.ts";
import {type CTerm} from "../../frontend/cps_ir.ts";
import {Fn, anyref, i32, pushRef, retCell, typed, walkLoop} from "./wasm_body.ts";
import {emitDispatch, emitCaseScan, makeRestThunk, hdlGet, emitCallClosure, emitDirectEntryCall, emitNumericEntryCall, rebox, boxShapeOf, reboxCallResult, tracePoint} from "./wasm_emit.ts";
import {type LetkP, type DcallP, letkP, hdlP, scopeP, dcallP, callP} from "./wasm_plan.ts";
import {type Walk, addLocal, resolveT, resolveK, cellNextE, pushAtom, widthHelper, storeAt, typedLocal, extendFrame, thunkWalk, storeNormalized, emitFreeze, installLetkCell, argSlotEmit} from "./wasm_term_walk.ts";
import {emitPrim} from "./wasm_term_prim.ts";
import {directBuiltin, devirtSt, siteNumericSig, pushRawAtom, rawIndirectCall, pushNumericMatch, mapTightDirect, emitDlet} from "./wasm_term_devirt.ts";


// ---------------------------------------------------------------------------
// The term walker. Every case ends its unit position (all value flow is
// explicit in the term), so nothing falls through.

export function emitTerm(wk: Walk, t: CTerm): void {
  const em = wk.em, f = wk.f, b = f.body;
  // One host call per term-node entry (EFTRACE=1); the host prints the
  // ring buffer when a trap escapes. A direct body's dret marks the
  // boundary completion (a leaked dret there traps — label it).
  tracePoint(wk.em, f, `f${f.fid}(idx${f.idx}) ${t.t}${t.t === "dret" && wk.directFn ? ":direct" : ""}`);
  switch (t.t) {
    case "letk": {
      const p = letkP(t)!;
      if (p.mat) {
        // 1. Emit the body into its thunk (the funcref index must exist
        // before the cell installs).
        const thunk = makeRestThunk(em, "letk:" + t.name);
        p.thunk = thunk;
        emitLetkThunk(wk, thunk, t, p);
        // 2. Install: F_n = {parent, [cont, ...frozen]}; cell = {K_RET,
        // thunk, F_n, next = ambient kL}; current frame := F_n.
        const fpN = extendFrame(wk, p.fnLvl!.size);
        if (t.freeze !== undefined) emitFreeze(wk, t.freeze, p.freezeSlots!, fpN);
        installLetkCell(wk, thunk.idx, p.fnSlot!, fpN);
        // 3. The rest runs inside F_n; the walker's scope shifts to the
        // F_n level over the CURRENT walk scopes (copies share the planned
        // slots maps, so slot indices match the planned restScope while
        // typed visibility stays consistent with the body walk above — a
        // thunk-level bind written cell-path must be read cell-path).
        const saved = wk.ts;
        wk.ts = [p.restScope![0], ...wk.ts];
        emitTerm(wk, t.rest);
        wk.ts = saved;
        break;
      }
      // Non-materialized: a wasm label, not a cell. Loop when the body
      // jumps back (br re-enters the body); otherwise the body sits AFTER
      // the block — br to a block lands at its END, so the jumpers' br
      // falls into the body there. Only the rest goes inside: it is
      // dynamically unreachable-after-dispatch but its jumps to this letk
      // (a while's first-entry `again`) only validate with the label open.
      // The site frame is saved and restored before the body runs: scopes
      // inside the body/rest rebind local 0, and a re-entry (br) must find
      // the frame chain the body's slot depths assume.
      const siteF = typed(f, _T.RF[4]);
      b.localGet(0);
      b.localSet(siteF);
      wk.labels.push({name: t.name, openDepth: wk.depth, isLoop: p.isLoop === true, param: t.param});
      if (p.isLoop === true) {
        b.loop(0x40);
        wk.depth++;
        b.localGet(siteF);
        b.localSet(0); // each iteration re-enters at the site frame
        emitTerm(wk, t.body);
        emitTerm(wk, t.rest);
        wk.labels.pop();
        wk.depth--;
        b.end();
        b.unreachable(); // unreachable: the body/rest dispatch away, never fall through
      } else {
        b.block(0x40);
        wk.depth++;
        emitTerm(wk, t.rest);
        wk.labels.pop();
        wk.depth--;
        b.end();
        b.localGet(siteF);
        b.localSet(0); // the br lands here: run the body at the site frame
        emitTerm(wk, t.body); // then the body dispatches away
      }
      break;
    }
    case "let": {
      const si = wk.ts[0].slots.get(t.name);
      if (si === undefined) throw new WasmError(`internal: no slot for ${t.name}`);
      const tw = wk.ts[0].typed?.get(t.name);
      if (tw !== undefined && t.rhs.t === "op" &&
        (t.rhs.norm === undefined || t.rhs.norm === t.rhs.stamp) && t.rhs.stamp === tw) {
        // Op-site unboxing: the prim's raw width value lands directly in
        // the slot's typed local (no box, no readBoxPayload round trip).
        const res = emitPrim(wk, t.rhs, tw);
        const tl = typedLocal(wk, wk.ts[0], t.name, tw);
        b.localGet(res);
        b.localSet(tl);
      } else {
        const res = emitPrim(wk, t.rhs);
        storeAt(wk, 0, si, res);
      }
      emitTerm(wk, t.rest);
      break;
    }
    case "bind": {
      const v = anyref(f);
      pushAtom(wk, t.val);
      b.localSet(v);
      storeAt(wk, 0, wk.ts[0].slots.get(t.name)!, v);
      emitTerm(wk, t.rest);
      break;
    }
    case "mkfn": {
      const baseScope = wk.em.plan.cfnBase.get(t.fun);
      if (baseScope === undefined) throw new WasmError(`internal: no base scope for fun ${t.fun}`);
      const clo = anyref(f);
      b.i32Const(wk.em.ix.cfnFns[t.fun].idx);
      b.refI31();
      b.localGet(0); // the captured frame
      b.i32Const(baseScope[0].size);
      b.refI31();
      // direct flag: the closure's entry ABI (T_DABI when the function
      // classified direct)
      b.i32Const(wk.em.plan.cfnDirect[t.fun] ? 1 : 0);
      b.refI31();
      // numeric entry: table index + signature tag (both 0 = boxed only)
      const num = wk.em.plan.numEntry[t.fun];
      b.i32Const(num !== null ? wk.em.ix.numFn.get(t.fun)! + 1 : 0);
      b.refI31();
      b.i32Const(num !== null ? num.sig : 0);
      b.refI31();
      b.structNew(6);
      b.localSet(clo);
      storeAt(wk, 0, wk.ts[0].slots.get(t.name)!, clo);
      emitTerm(wk, t.rest);
      break;
    }
    case "call": {
      const direct = directBuiltin(wk, t.fn);
      const cp = callP(t);
      const fc = anyref(f);
      if (direct === undefined && cp?.devirt?.noEnv !== true) {
        // Closure call: load the callee value (a user $CLO, a builtin $CLO
        // from the value-builtins pool, or a case-body resume binder). A
        // noEnv devirt target has no capts — the value is never read.
        pushAtom(wk, t.fn);
        b.localSet(fc);
      }
      const kref = resolveK(wk, t.k);
      if (kref.kind === "label") throw new WasmError("internal: call k must be materialized");
      const argEmit = (k: number, ffp: number): void => argSlotEmit(wk, t.args, k, ffp);
      if (direct !== undefined) {
        // Tight map/each/flatmap: the callback argument's provenance is a
        // pure direct CFn — a per-site specialized loop fn (callback's
        // T_DABI entry baked in; no per-element flag dispatch). Native
        // builtins always convert to call nodes (they invoke ef closures),
        // so this is the only tight-loop seam.
        const callDirect = mapTightDirect(em, t.fn, direct, callP(t));
        emitCallClosure(f, fc, t.args.length, argEmit, {tail: true, kL: kref.local, direct: callDirect});
        break;
      }
      const cp2 = callP(t);
      if (cp2?.devirt !== undefined) {
        // Provenance (wasm_devirt.ts): the callee slot's only binding is
        // direct CFn fun's mkfn — static T_DABI call; the result dispatches
        // through the site's materialized continuation (the k operand).
        const st = devirtSt(em, cp2.devirt);
        const num = em.plan.numEntry[cp2.devirt.fun];
        const numOk = num !== null && siteNumericSig(t)?.sig === num.sig;
        if (numOk) {
          emitNumericEntryCall(em, f, fc, t.args.length, (k) => pushRawAtom(wk, t.args[k]),
            {kind: "k", kL: kref.local},
            {...num, funcref: em.ix.numFn.get(cp2.devirt.fun)!, noEnv: st.noEnv});
        } else {
          emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "k", kL: kref.local}, st);
        }
        b.ret(); // the dispatch's null-k yield: the site's value
        break;
      }
      // Unknown callee kind: the $CLO flag picks the entry ABI. A direct
      // entry returns its value — dispatch it through the site's continuation
      // here; a CPS entry takes the generic tail call. With all-numeric
      // stamps the direct arm's shape-tagged numeric entry takes the call
      // with raw operands (tag mismatch → boxed direct entry).
      const flag = i32(f);
      b.localGet(fc);
      b.refCast(6, true);
      b.structGet(6, 3);
      b.i31Get();
      b.localSet(flag);
      b.localGet(flag);
      // Void arms: both diverge (the direct arm's dispatch yield is
      // dynamically dead — its null-k path returns the value; leftovers the
      // Buf drops are unreachable code). The scope counts in br-depth
      // arithmetic: track it for jumps inside the arms.
      b.if();
      wk.depth++;
      const exp = siteNumericSig(t);
      if (exp !== null) {
        // Shared-result selection: the numeric tag check picks raw
        // call_indirect vs the boxed direct entry, both binding the boxed
        // result into v; one dispatch delivers it through the site's
        // continuation (the null-k yield returns the site's value).
        const {numfn} = pushNumericMatch(f, fc, exp.sig);
        const v = anyref(f);
        b.if();
        rawIndirectCall(wk, fc, t.args, numfn, exp.sig);
        const rv = reboxCallResult(em, f, exp.r);
        b.localGet(rv);
        b.localSet(v);
        b.els();
        const vb = emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "raw"});
        b.localGet(vb);
        b.localSet(v);
        b.end();
        emitDispatch(em, f, v, kref.local);
      } else {
        emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "k", kL: kref.local});
      }
      b.ret(); // the dispatch's null-k yield: the site's value
      b.els();
      emitCallClosure(f, fc, t.args.length, argEmit, {tail: true, kL: kref.local});
      b.end();
      wk.depth--;
      b.unreachable(); // both arms diverge (tail call / the dispatch's return)
      break;
    }
    case "perform":
      emitPerformT(wk, t);
      break;
    case "handle":
      emitHandleT(wk, t);
      break;
    case "if": {
      const cond = anyref(f);
      pushAtom(wk, t.c);
      b.localSet(cond);
      b.localGet(cond);
      b.callFn(em.ix.fTruthy);
      b.if(0x40);
      wk.depth++;
      emitTerm(wk, t.a);
      b.els();
      emitTerm(wk, t.b);
      wk.depth--;
      b.end();
      b.unreachable(); // unreachable: both arms dispatch away
      break;
    }
    case "scope": {
      const p = scopeP(t)!;
      const saved = wk.ts;
      wk.ts = [p, ...wk.ts];
      if (p.elided !== true) {
        // Every slot rides a same-fn typed local: no frame to allocate, and
        // frameHops skips this level's hop together with it.
        const fp = extendFrame(wk, p.size);
        b.localGet(fp);
        b.localSet(0);
      }
      emitTerm(wk, t.rest);
      wk.ts = saved;
      break;
    }
    case "dlet": {
      const v = anyref(f);
      pushAtom(wk, t.val);
      b.localSet(v);
      emitDlet(wk, t, v);
      emitTerm(wk, t.rest);
      break;
    }
    case "assign": {
      const r = resolveT(wk.ts, t.name);
      if (r === null) throw new WasmError(`internal: assign of unbound ${t.name}`);
      const v = anyref(f);
      pushAtom(wk, t.val);
      b.localSet(v);
      if (r.raw !== undefined) {
        // A numeric entry's param: the local is the binding — unbox the
        // assigned value (the checker stamps it at the param's width) into
        // the raw local.
        b.localGet(v);
        b.readBoxPayload(boxShapeOf(r.raw));
        b.localSet(r.local!);
      } else storeAt(wk, r.d, r.i, v);
      emitTerm(wk, t.rest);
      break;
    }
    case "jump": {
      const name = t.k.t === "var" ? t.k.name : null;
      if (name === null) throw new WasmError("internal: jump k must be a var");
      const v = anyref(f);
      pushAtom(wk, t.arg);
      b.localSet(v);
      const kref = resolveK(wk, t.k);
      if (kref.kind === "label") {
        // Store into the letk's param slot (the jump site may sit inside
        // deeper scopes — resolve through the frame chain), then br.
        const r = resolveT(wk.ts, kref.param);
        if (r === null) throw new WasmError(`internal: letk param ${kref.param} unbound at jump`);
        storeAt(wk, r.d, r.i, v);
        b.br(wk.depth - kref.openDepth - 1);
        break;
      }
      emitDispatch(em, f, v, kref.local);
      break;
    }
    case "halt": {
      // The program boundary: run() called main (the only non-tail call in
      // the chain), so a plain return lands the program result there. A
      // unit-literal result rides the canonical null box (the tagged-null
      // unit the interpreter echoes) — pushAtom's stamped path would
      // surface a $I64 0 that hostUnbox shows as "0".
      const v = anyref(f);
      if (t.v.t === "lit" && t.v.v === null) pushRef(f, em.lay.unitRef);
      else pushAtom(wk, t.v);
      b.localSet(v);
      b.localGet(v);
      b.ret();
      break;
    }
    case "dret": {
      // Direct-function boundary: the boxed value IS the return. In a direct
      // body the kL local is never set (null), so dispatch would immediately
      // take its null-k branch — return straight away. Everywhere else
      // (thunks over CPS regions) the ambient chain head is real. A numeric
      // entry's raw signature returns the unboxed payload.
      const v = anyref(f);
      pushAtom(wk, t.v);
      b.localSet(v);
      if (wk.rawRet !== undefined) {
        b.localGet(v);
        b.readBoxPayload(boxShapeOf(wk.rawRet));
      } else if (wk.directFn === true) {
        b.localGet(v);
      } else {
        emitDispatch(em, f, v, wk.kL);
        break;
      }
      b.ret();
      break;
    }
    case "dcall": {
      const p = dcallP(t)!;
      // Tail shape: the rest delivers the dcall's own result to the boundary
      // (dret in a direct body, halt in main) — the direct path can
      // return_call, keeping tail recursion O(1) on the wasm stack.
      const tailDret = (t.rest.t === "dret" || t.rest.t === "halt") &&
        t.rest.v.t === "var" && t.rest.v.name === t.name;
      const argEmit = (k: number, ffp: number): void => argSlotEmit(wk, t.args, k, ffp);
      // The rest cell: fresh frame F_n over the cell's level, the rest's
      // thunk over it, and the cell wired as the delivery target.
      const restCell = (): number => {
        const fpN2 = extendFrame(wk, p.fnLvl!.size);
        const thunk = makeRestThunk(em, "dcall:" + t.name);
        p.thunk = thunk;
        emitDcallThunk(wk, thunk, t, p);
        return retCell(f, thunk.idx, () => cellNextE(wk, b), fpN2);
      };
      // The call's result reboxed at the site's norm; numeric-entry calls
      // arrive already reboxed (numOk skips the pass).
      const normVal = (r: number, numOk: boolean): number => {
        if (t.norm === undefined || numOk) return r;
        const nrm = anyref(f);
        b.localGet(r);
        if (t.norm !== "f64") b.callFn(widthHelper(em, t.norm));
        else b.callFn(em.ix.fNum64);
        rebox(em, f, t.norm);
        b.localSet(nrm);
        return nrm;
      };
      const direct = directBuiltin(wk, t.fn);
      // The closure value is only needed for its env: builtin targets don't
      // use it, and a noEnv devirt target has no capts to read through it.
      const skipClo = direct !== undefined || p.devirt?.noEnv === true;
      const fcb = skipClo ? -1 : anyref(f);
      if (!skipClo) {
        pushAtom(wk, t.fn);
        b.localSet(fcb);
      }
      if (p.devirt !== undefined) {
        // Provenance (wasm_devirt.ts): the callee slot's only binding is
        // direct CFn fun's mkfn — the slot always holds that closure (envs
        // still differ per activation; the env comes from the value, unless
        // noEnv: the callee has no capts and never dereferences it).
        const st = devirtSt(em, p.devirt);
        if (tailDret) {
          // return_call requires the callee's return to be the caller's
          // return exactly — the numeric entry's raw result can't flow
          // through a T_DABI/anyref boundary, so tails stay on the boxed
          // entry (the rebox would need a frame of its own).
          emitDirectEntryCall(em, f, fcb, t.args.length, argEmit, {kind: "tail"}, st);
          break;
        }
        // The numeric entry takes the call when the callee has one and the
        // site's stamps shape-match its signature (the box round-trips
        // through emitDirectEntryCall otherwise). Its result arrives
        // already reboxed at the entry's return width (= the site's norm —
        // the match pinned them equal), so the site's own norm pass is
        // skipped for numeric calls below.
        const num = em.plan.numEntry[p.devirt.fun];
        const numOk = num !== null && siteNumericSig(t)?.sig === num.sig;
        // A typed destination slot at the entry's return width takes the
        // raw result directly (the reboxCallResult round trip is skipped).
        const rtw = wk.ts[0].typed?.get(t.name);
        const rawOk = numOk && rtw !== undefined && t.norm === rtw;
        const call = numOk
          ? emitNumericEntryCall(em, f, fcb, t.args.length, (k) => pushRawAtom(wk, t.args[k]), {kind: "raw"},
            {...num, funcref: em.ix.numFn.get(p.devirt.fun)!, noEnv: st.noEnv}, rawOk ? t.norm : undefined)
          : emitDirectEntryCall(em, f, fcb, t.args.length, argEmit, {kind: "raw"}, st);
        if (p.inlineRest === true) {
          // Suspension-free rest + pure callee: run the rest inline. The
          // result binds into the site's slot (planned there), the rest
          // walks with the ambient scope — no rest cell, no thunk.
          const r = call;
          const si = wk.ts[0].slots.get(t.name);
          if (si === undefined) throw new WasmError(`internal: no slot for ${t.name}`);
          storeAt(wk, 0, si, normVal(r, numOk), rawOk);
          emitTerm(wk, t.rest);
          break;
        }
        // Cell path with the static call: the rest still runs in its own
        // thunk (the site may sit after a suspension, or the rest holds a
        // materialized continuation the cell must preserve).
        const r = call;
        const cell = restCell();
        emitDispatch(em, f, normVal(r, numOk), cell);
        break;
      }
      if (direct !== undefined) {
        // Tight map/each/flatmap: the callback argument's provenance is a
        // pure direct CFn — a per-site specialized loop fn (callback's
        // T_DABI entry baked in; no per-element flag dispatch). Otherwise
        // the shared trampoline: T_KABI (no dual entries), the generic
        // land-cell path — builtin closures carry flag 0.
        const callDirect = mapTightDirect(em, t.fn, direct, p);
        const cell = restCell();
        emitCallClosure(f, fcb, t.args.length, argEmit, {tail: true, kL: cell, direct: callDirect});
        break;
      }
      // Unknown callee value: the $CLO flag picks the entry ABI. Static
      // knowledge is only a hint, never a bypass — a pure-typed slot can
      // hold a resume binder or an any-smuggled suspending closure.
      const fc = anyref(f);
      pushAtom(wk, t.fn);
      b.localSet(fc);
      const flag = i32(f);
      b.localGet(fc);
      b.refCast(6, true);
      b.structGet(6, 3);
      b.i31Get();
      b.localSet(flag);
      b.localGet(flag);
      // Void arms: the direct arm ends in a return_call (tail) or in a
      // dispatch (non-tail — the rest runs in the cell's thunk, so the
      // site always diverges); the CPS arm always tail-calls. The scope
      // counts in br-depth arithmetic (the arms may br outer labels).
      b.if();
      wk.depth++;
      if (tailDret) {
        // Tail: a native return_call — tail recursion stays O(1) on the
        // wasm stack. Norm is skipped: the callee rounds at its own
        // producing nodes and the caller's stamp is the same width.
        emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "tail"});
      } else {
        // Direct entry: frame over the closure's env; the result is
        // dispatched into the rest cell so the rest runs in its thunk —
        // the same layout the CPS arm uses, minus the generic callee
        // trampoline (the saving: one continuation operand + one T_KABI
        // indirection per call). With all-numeric stamps the closure's
        // numeric entry (shape-tagged) takes the call with raw operands;
        // any other closure fails the tag check and takes the boxed entry.
        const exp = siteNumericSig(t);
        const r = anyref(f);
        if (exp !== null) {
          const {numfn} = pushNumericMatch(f, fc, exp.sig);
          b.if();
          rawIndirectCall(wk, fc, t.args, numfn, exp.sig);
          const rv = reboxCallResult(em, f, exp.r);
          b.localGet(rv);
          b.localSet(r);
          b.els();
          const rb = emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "raw"});
          b.localGet(rb);
          b.localSet(r);
          b.end();
        } else {
          const rb = emitDirectEntryCall(em, f, fc, t.args.length, argEmit, {kind: "raw"});
          b.localGet(rb);
          b.localSet(r);
        }
        const cell = restCell();
        if (t.norm !== undefined) {
          emitDispatch(em, f, normVal(r, false), cell);
        } else {
          emitDispatch(em, f, r, cell);
        }
      }
      b.els();
      // CPS entry (resume binder, any-smuggled closure): the land-cell path —
      // the cell's frame is F_n (allocated here), next the ambient chain
      // (null in a direct body: the completion's dret returns the value).
      const cell = restCell();
      emitCallClosure(f, fc, t.args.length, argEmit, {tail: true, kL: cell});
      b.end();
      wk.depth--;
      b.unreachable(); // both arms diverge (tail call / the rest's own tail)
      break;
    }
    default:
      throw new WasmError("internal: no term emitter for this node");
  }
}

// The dcall rest thunk (T_III_I: frame = F_n, v = the call's result,
// kNext = the cell's next = the ambient at the site). Allocates the fresh
// activation frame (the result slot + the rest's top-level binds), writes
// the normalized result, and runs the rest with kNext as the ambient — the
// same frame layout the direct-entry inline path installs.
function emitDcallThunk(wk: Walk, thunk: Fn, t: CTerm & {t: "dcall"}, p: DcallP): void {
  // p comes from the caller's dcallP(t)! — the caller already unwrapped and
  // attached p.thunk, so the annotation is never read twice.
  const tw = thunkWalk(wk, thunk, p);
  const si = tw.ts[0].slots.get(t.name);
  if (si === undefined) throw new WasmError(`internal: no slot for ${t.name}`);
  // The result (local 1), normalized by the dcall's norm, into the result
  // slot — the same box-normalization the inline path applies.
  storeNormalized(wk.em, thunk, t.norm, si);
  emitTerm(tw, t.rest);
}

// The letk thunk (T_III_I: frame = F_n, v = the resumed value, kNext = the
// cell's next = the ambient at installation). Allocates the fresh
// activation frame (param + the body's top-level binds), writes the
// normalized param, and runs the body with kNext as the ambient.
function emitLetkThunk(wk: Walk, thunk: Fn, t: CTerm & {t: "letk"}, p: LetkP): void {
  const tw = thunkWalk(wk, thunk, p);
  // Param (local 1), normalized by the letk's norm, into slot 0.
  storeNormalized(wk.em, thunk, t.norm, 0);
  emitTerm(tw, t.body);
}


// ---------------------------------------------------------------------------
// perform (IR): the k-operand cell is the continuation; handler lookup
// walks the hctx boundary stack, never the K-cell chain.

function emitPerformT(wk: Walk, t: CTerm & {t: "perform"}): void {
  const em = wk.em, f = wk.f, b = f.body;
  // Fine-grained runtime trace points (EFTRACE, via tracePoint): bisects
  // which perform phase traps — the walk/rec/case-dispatch machinery is
  // deep.
  const tr = (s: string): void => tracePoint(em, f, `f${f.fid} ${s}`);
  const blk = anyref(f), cell = anyref(f);
  b.i32Const(t.args.length);
  b.arrayNew(1);
  b.localSet(blk);
  for (let k = 0; k < t.args.length; k++) {
    const r = anyref(f);
    pushAtom(wk, t.args[k]);
    b.localSet(r);
    b.localGet(blk);
    b.refCast(1, true);
    b.i32Const(k);
    b.localGet(r);
    b.arraySet();
  }
  b.localGet(blk);
  b.refCast(1, true);
  b.i32Const(0);
  b.i32Const(t.args.length);
  b.structNew(3); // op-args carrier: fresh window [0, n)
  b.localSet(cell);
  tr("perform:carrier " + t.op);
  const opid = em.d.effOpIds.get(t.op)!;
  const kref = resolveK(wk, t.k);
  if (kref.kind === "label") throw new WasmError("internal: perform k must be materialized");
  // Resume capture record: 5 slots {0: slice head, 1: table, 2: hfc,
  // 3: null (the matched boundary is not retained — see the stores below),
  // 4: skipped boundaries}. The slice head is the
  // perform site's own k cell — live and shared: the resume fn conses a
  // fresh $HDLCTX onto hctx (the paper's resumption re-arming the handler
  // on the resumer's context) and dispatches straight into the captured
  // chain — no slice copy, no splice, no off-chain rewrite. The skipped
  // chain holds REVERSED copies of the boundaries forwarded over (innermost
  // first): a resumed segment stays lexically inside them, so the resume
  // re-chains them above the fresh entry — the paper's Mforward consing.
  const rec = extendFrame(wk, 5);
  const recSlots = typed(f, _T.RF[1]);
  b.localGet(rec);
  b.structGet(4, 1);
  b.localSet(recSlots);
  b.i31Const(em.ix.resumeFn.idx); // i31Const already refI31s
  b.localGet(rec);
  b.i32Const(1);
  b.refI31();
  b.i32Const(0); // CPS entry (T_KABI): the resume fn drives the chain
  b.refI31();
  b.i32Const(0); // resume binders have no numeric entry
  b.refI31();
  b.i32Const(0);
  b.refI31();
  b.structNew(6); // the resume binder: $CLO over $resumeFn
  const rclo = anyref(f);
  b.localSet(rclo);
  b.localGet(recSlots);
  b.i32Const(0);
  b.localGet(kref.local);
  b.refCast(5, true);
  b.arraySet();
  // Handler lookup: walk the hctx boundary stack — the paper's effect
  // continuation at a fixed position. O(1) for the innermost handler;
  // forwarding follows outer pointers, one step per handler boundary —
  // never through the K-cell chain, so recursion depth is invisible here.
  // Each forwarded boundary is consed (reversed) into the skip chain for
  // the resume record.
  const cur = anyref(f), entry = anyref(f), tbl = anyref(f);
  const skip = anyref(f);
  b.globalGet(em.lay.ctxG);
  b.localSet(cur);
  b.refNull(21);
  b.localSet(skip);
  let found = 0, fnIdx = 0, fsz = 0, nparams = 0;
  walkLoop(f, 
    () => {
      b.localIsNull(cur);
    },
    () => {
      hdlGet(b, cur, 1);
      b.localSet(tbl);
      ({found, fnIdx, fsz, nparams} = emitCaseScan(f, tbl, () => b.i32Const(opid)));
      b.localGet(found);
      b.if();
      b.localGet(cur);
      b.localSet(entry);
      b.br(2); // matched handler → leave the walk
      b.end();
      // Forwarded boundary: cons a private copy (verbatim fields, outer =
      // the chain built so far) — the resume fn re-chains these above its
      // fresh entry so the sub-run's completions re-enter them.
      b.i31Const(w.K_HDL);
      hdlGet(b, cur, 1); // tab
      hdlGet(b, cur, 2); // hframe
      b.localGet(skip); // outer
      b.refCast(21, true);
      hdlGet(b, cur, 4); // kret (verbatim)
      b.structNew(21);
      b.localSet(skip);
      hdlGet(b, cur, 3); // outer — the next enclosing boundary
      b.localSet(cur);
    },
  );
  b.localGet(found);
  b.if(); // void: both arms end in tail calls (the no-handler arm drops
  // the dead null-k path's block result below)
  // FOUND ARM — everything here dereferences entry (set iff the hctx walk
  // matched; the walk may end at hctx = null without ever setting it).
  tracePoint(em, f, "perform:found", () => b.localGet(fsz)); // matched row's fsize
  // rec[1] = the matched boundary's case table; rec[2] = the per-invocation
  // hframe copy. rec[0] (the slice head) was stored before the lookup.
  b.localGet(recSlots);
  b.i32Const(1);
  hdlGet(b, entry, 1); // the matched boundary's case table
  b.arraySet();
  tr("perform:rec1");
  // Per-invocation hframe copy (case invocations of one handler nest; the
  // resume record roots this invocation's copy).
  // fsz is a runtime local from the scan — the frame size and copy length
  // read the local (a JS i32Const here would emit the local's INDEX as a
  // constant); the op arity is static (the performed op's arg count, and
  // the arg slots are a prefix of the npMax-wide param block).
  const hfc = typed(f, _T.RF[4]), slots = typed(f, _T.RF[1]);
  // The hfc's parent = the matched boundary's hframe parent: the case body's
  // slot depths resolve against the HANDLE site's frame chain (where the
  // case is defined), not the perform site's (which may be inside a letk
  // thunk with extra activation frames). On a fresh (resumed) entry the
  // hframe is the record's hfc — its parent chains back to the handle site
  // through the copy that created it.
  const ehf = typed(f, _T.RF[4]);
  hdlGet(b, entry, 2); // the boundary's hframe
  b.refCast(4, true);
  b.localSet(ehf);
  b.localGet(ehf);
  b.structGet(4, 0); // its parent = the handle site's frame
  b.localGet(fsz);
  b.arrayNew(1);
  b.structNew(4);
  b.localSet(hfc);
  b.localGet(hfc);
  b.structGet(4, 1);
  b.localSet(slots);
  b.localGet(slots);
  b.i32Const(0);
  b.localGet(ehf);
  b.structGet(4, 1);
  b.i32Const(0);
  b.localGet(fsz);
  b.arrayCopy(1, 1);
  // The copy must not carry the parent invocation's ret binder: its $CLO
  // env is the parent hfc, so copied stale binders would chain every past
  // hfc off the live one (the ret case re-stores its binder on entry).
  b.localGet(slots);
  b.localGet(fsz);
  b.i32Const(1);
  b.num(w.SUB);
  b.refNull(6);
  b.arraySet();
  tr("perform:hfcCopied");
  for (let k = 0; k < t.args.length; k++) {
    b.localGet(slots);
    b.i32Const(k);
    b.localGet(cell);
    b.refCast(3, true);
    b.structGet(3, 0); // data
    b.refCast(1, true);
    b.i32Const(k);
    b.arrayGet(1);
    b.arraySet();
  }
  b.localGet(slots);
  b.localGet(nparams); // the resume slot = the table's npMax (case fns read
                       // the binder there, whatever the matched op's arity)
  b.localGet(rclo);
  b.arraySet();
  tr("perform:caseDispatch");
  b.localGet(recSlots);
  b.i32Const(2);
  b.localGet(hfc);
  b.arraySet();
  // Slot 3 stays null: the matched boundary is reachable through hctx while
  // the invocation is live, and storing it here would chain records across
  // invocations (rec → entry.hfc → stale resume binder → previous rec),
  // retaining every past iteration's record set in tail-resumption loops.
  b.localGet(recSlots);
  b.i32Const(4);
  b.localGet(skip);
  b.arraySet();
  // The case body runs OUTSIDE the handler (the paper's case clause on the
  // stack tail below the matched pair): pop the boundary before dispatch.
  // Its completion ($xit) = the boundary's kret — the handle's own
  // continuation on the first run, the resumer's k2 on a fresh entry.
  const ckn = typed(f, _T.RF[5]);
  hdlGet(b, entry, 4);
  b.localSet(ckn);
  hdlGet(b, entry, 3); // outer
  b.globalSet(em.lay.ctxG);
  b.localGet(hfc);
  b.localGet(ckn);
  b.localGet(fnIdx);
  tracePoint(em, f, `f${f.fid} perform:dispatch`, () => {
    // val = ref.is_null(ckn) — the case completion target's nullness
    const t1 = i32(f);
    b.localGet(ckn);
    b.isNull(); // ref.is_null
    b.localSet(t1);
    b.localGet(t1);
  });
  b.callIndirect(w.T_KABI, true);
  b.els();
  tr("perform:noHandler");
  // No handler: the host interprets the op and the value flows to the
  // reified continuation (the k cell).
  const v = anyref(f);
  b.i32Const(opid);
  b.localGet(cell);
  b.callFn(em.o.impIdx.get("ef_perform")!);
  b.localSet(v);
  emitDispatch(em, f, v, kref.local);
  b.drop(); // the null-k path's block result; dead here (cell is non-null)
  b.end();
  b.unreachable(); // unreachable: both arms end in a tail call
}

// ---------------------------------------------------------------------------
// handle (IR).

function emitHandleT(wk: Walk, t: CTerm & {t: "handle"}): void {
  const em = wk.em, f = wk.f, b = f.body;
  const hp = hdlP(t)!;
  const hf = typed(f, _T.RF[4]), kn = typed(f, _T.RF[5]);
  b.localGet(0); // parent = the frame at the handle site
  b.i32Const(hp.hframeSize);
  b.arrayNew(1);
  b.structNew(4);
  b.localSet(hf);
  // kret = the handle's own continuation (the k-operand cell — always
  // materialized; the converter wrapped the after-handle rest): the Return
  // delivery target for the first run. A tail handle in a direct body
  // resolves k to the never-set knull local — the terminal cell stands in:
  // the case body's completion returns the value (a raw null would sever
  // the resume's k2 threading and lose propagating performs).
  const kref = resolveK(wk, t.k);
  if (kref.kind === "label") throw new WasmError("internal: handle k must be materialized");
  if (wk.kTerminal === true && kref.local === wk.kL) {
    cellNextE(wk, b);
    b.refCast(5, true); // $K.next is $K-typed (cellNextE pushes an anyref global)
  } else {
    b.localGet(kref.local);
    b.refCast(5, true);
  }
  b.localSet(kn);
  // The boundary entry (the paper's effect-continuation stack cell): pushed
  // onto hctx for the body's run — performs match its case table, the
  // K_BND sentinel resolves Return deliveries through it. outer = the
  // pre-entry hctx; the entry is discarded (popped at the sentinel) when
  // the body completes, and never sits in any K-cell chain.
  const entry = anyref(f);
  b.i31Const(w.K_HDL);
  b.globalGet(em.lay.hdlTableOff.get(hp.hdlIdx)!);
  b.localGet(hf);
  b.globalGet(em.lay.ctxG);
  b.refCast(21, true); // outer: (ref null $HDLCTX) — null passes (top level)
  b.localGet(kn);
  b.structNew(21);
  b.localSet(entry);
  b.localGet(entry);
  b.globalSet(em.lay.ctxG);
  // The ret binder ($hret): the K_BND sentinel — frame slot (thunks inside
  // the body reach it through the chain) + a local for inline resolves. The
  // sentinel resolves through hctx at dispatch, so a resumed sub-run's
  // completion reaches the fresh entry's kret (the resumer's k2) with no
  // per-resume retargeting.
  const bnd = anyref(f);
  b.globalGet(em.lay.bndG);
  b.localSet(bnd);
  storeAt(wk, 0, hp.retSlot, bnd);
  addLocal(wk.ts[0], t.ret, bnd);
  // Body with the boundary sentinel as the ambient continuation: every
  // value flows through the hctx boundary's Return entry. Thunks created
  // inside the body rebind the ret binder to their kNext (the done-marker
  // rule). kTerminal clears: cells installed inside must chain to the
  // sentinel (their completions reach the boundary's ret path), not to the
  // direct entry's terminal return.
  const saved = wk.kL;
  const savedRet = wk.retName;
  const savedTerm = wk.kTerminal;
  wk.kL = bnd; // a local holding the sentinel cell
  wk.kTerminal = false;
  wk.retName = t.ret;
  emitTerm(wk, t.body);
  wk.kL = saved;
  wk.retName = savedRet;
  wk.kTerminal = savedTerm;
  b.unreachable(); // unreachable: the body's dispatch tail-calls away
}


