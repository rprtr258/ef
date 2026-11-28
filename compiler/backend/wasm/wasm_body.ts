// Function-body emission primitives of the wasm backend: Buf (the push/pop
// operand-stack-to-binaryen assembler — emitters juggle a wasm-style
// operand stack, Buf lowers each consumed statement into the AST) and Fn
// (one function's emitter: locals, frame slots, scope tracking). The
// design doc for the whole backend lives at the top of wasm.ts.
import binaryen from "binaryen";
import {ValueRef, _T, WasmError, type IndexRegistrar} from "./wasm_types.ts";
import {DBGEMIT, MOD, SIGS, STRUCT_FIELDS, vt} from "./wasm_tables.ts";
import * as w from "./wasm_consts.ts";

// The slice of the emission context (Emit, wasm_emit.ts) that body emission
// reaches through: direct-call signature resolution. Defined structurally so
// this module stays decoupled from the higher layers — Emit satisfies it.
export type FnOwner = {
  o: {liveImports: string[]},
  ix: {funcRefTypes: Map<number, number>},
};

// --- binaryen-backed body emitter -------------------------------------------

// Control scope under construction: the implicit first scope is the function
// body; block/loop/if open on top. `label` names the scope for br depth
// resolution (wasm label depth counts blocks, loops and ifs alike).
type ScopeRec = {
  kind: "fn" | "block" | "loop" | "if",
  label: string,
  result: number,  // blocktype byte: 0x40 void | 0x7f i32 | 0x6e anyref | 0x63
  extra: number,   // typeidx for 0x63 (ref null $t)
  stmts: binaryen.ExpressionRef[],
  cond?: binaryen.ExpressionRef,  // if: the popped condition
  arm?: binaryen.ExpressionRef,   // if: then-branch (built at ELSE)
  mark?: number,                  // if: ops depth at arm start
  dead: boolean,                  // unreachable / after br — drops everything
};


// Numeric instruction tables for Buf.numeric (all immediate-less ops):
// opcode → binaryen call. Entries are lazy arrows — MOD is rebound per
// compile, so nothing may capture a MOD method at module init.
const BIN_OPS: Record<number, ((l: binaryen.ExpressionRef, r: binaryen.ExpressionRef) => binaryen.ExpressionRef) | undefined> = {
  [w.EQ]: (l, r) => MOD.i32.eq(l, r), [w.LTS]: (l, r) => MOD.i32.lt_s(l, r),
  [w.LTU]: (l, r) => MOD.i32.lt_u(l, r), [w.GTS]: (l, r) => MOD.i32.gt_s(l, r),
  [w.GTU]: (l, r) => MOD.i32.gt_u(l, r), [w.LES]: (l, r) => MOD.i32.le_s(l, r),
  [w.LEU]: (l, r) => MOD.i32.le_u(l, r), [w.GES]: (l, r) => MOD.i32.ge_s(l, r),
  [w.GEU]: (l, r) => MOD.i32.ge_u(l, r), [w.ADD]: (l, r) => MOD.i32.add(l, r),
  [w.SUB]: (l, r) => MOD.i32.sub(l, r), [w.MUL]: (l, r) => MOD.i32.mul(l, r),
  [w.DIVS]: (l, r) => MOD.i32.div_s(l, r), [w.DIVU]: (l, r) => MOD.i32.div_u(l, r),
  [w.REMS]: (l, r) => MOD.i32.rem_s(l, r), [w.REMU]: (l, r) => MOD.i32.rem_u(l, r),
  [w.AND]: (l, r) => MOD.i32.and(l, r), [w.OR]: (l, r) => MOD.i32.or(l, r),
  [w.I64_ADD]: (l, r) => MOD.i64.add(l, r), [w.I64_SUB]: (l, r) => MOD.i64.sub(l, r),
  [w.I64_MUL]: (l, r) => MOD.i64.mul(l, r), [w.I64_DIVS]: (l, r) => MOD.i64.div_s(l, r),
  [w.I64_DIVU]: (l, r) => MOD.i64.div_u(l, r), [w.I64_REMS]: (l, r) => MOD.i64.rem_s(l, r),
  [w.I64_REMU]: (l, r) => MOD.i64.rem_u(l, r), [w.I64_EQ]: (l, r) => MOD.i64.eq(l, r),
  [w.I64_NE]: (l, r) => MOD.i64.ne(l, r), [w.I64_XOR]: (l, r) => MOD.i64.xor(l, r),
  [w.I64_LTS]: (l, r) => MOD.i64.lt_s(l, r), [w.I64_LTU]: (l, r) => MOD.i64.lt_u(l, r),
  [w.I64_GTS]: (l, r) => MOD.i64.gt_s(l, r), [w.I64_GTU]: (l, r) => MOD.i64.gt_u(l, r),
  [w.I64_LES]: (l, r) => MOD.i64.le_s(l, r), [w.I64_LEU]: (l, r) => MOD.i64.le_u(l, r),
  [w.I64_GES]: (l, r) => MOD.i64.ge_s(l, r), [w.I64_GEU]: (l, r) => MOD.i64.ge_u(l, r),
  [w.FADD]: (l, r) => MOD.f64.add(l, r), [w.FSUB]: (l, r) => MOD.f64.sub(l, r),
  [w.FMUL]: (l, r) => MOD.f64.mul(l, r), [w.FDIV]: (l, r) => MOD.f64.div(l, r),
  [w.FEQ]: (l, r) => MOD.f64.eq(l, r), [w.FLT]: (l, r) => MOD.f64.lt(l, r),
  [w.FGT]: (l, r) => MOD.f64.gt(l, r), [w.FLE]: (l, r) => MOD.f64.le(l, r),
  [w.FGE]: (l, r) => MOD.f64.ge(l, r),
  [w.F32_ADD]: (l, r) => MOD.f32.add(l, r), [w.F32_SUB]: (l, r) => MOD.f32.sub(l, r),
  [w.F32_MUL]: (l, r) => MOD.f32.mul(l, r), [w.F32_DIV]: (l, r) => MOD.f32.div(l, r),
  [w.F32_EQ]: (l, r) => MOD.f32.eq(l, r), [w.F32_LT]: (l, r) => MOD.f32.lt(l, r),
  [w.F32_GT]: (l, r) => MOD.f32.gt(l, r), [w.F32_LE]: (l, r) => MOD.f32.le(l, r),
  [w.F32_GE]: (l, r) => MOD.f32.ge(l, r),
};
const UN_OPS: Record<number, ((v: binaryen.ExpressionRef) => binaryen.ExpressionRef) | undefined> = {
  [w.EQZ]: (v) => MOD.i32.eqz(v),
  [w.I64_EXTEND_I32_S]: (v) => MOD.i64.extend_s(v), [w.I64_EXTEND_I32_U]: (v) => MOD.i64.extend_u(v),
  [w.I64_EQZ]: (v) => MOD.i64.eqz(v),
  [w.FABS]: (v) => MOD.f64.abs(v), [w.FNEG]: (v) => MOD.f64.neg(v),
  [w.FCEIL]: (v) => MOD.f64.ceil(v), [w.FFLOOR]: (v) => MOD.f64.floor(v),
  [w.FTRUNC]: (v) => MOD.f64.trunc(v), [w.FSQRT]: (v) => MOD.f64.sqrt(v),
  [w.F32_ABS]: (v) => MOD.f32.abs(v), [w.F32_NEG]: (v) => MOD.f32.neg(v),
  [w.F32_TRUNC]: (v) => MOD.f32.trunc(v), [w.F32_SQRT]: (v) => MOD.f32.sqrt(v),
  [w.I64_TRUNC_F64]: (v) => MOD.i64.trunc_s.f64(v), [w.I32_WRAP_I64]: (v) => MOD.i32.wrap(v),
  [w.TRUNC_F64]: (v) => MOD.i32.trunc_s.f64(v),
  [w.CONV_I32]: (v) => MOD.f64.convert_s.i32(v), [w.CONV_I32_U]: (v) => MOD.f64.convert_u.i32(v),
  [w.CONV_F32_I32]: (v) => MOD.f32.convert_s.i32(v), [w.CONV_F32_U32]: (v) => MOD.f32.convert_u.i32(v),
  [w.CONV_F32_I64]: (v) => MOD.f32.convert_s.i64(v), [w.CONV_F32_U64]: (v) => MOD.f32.convert_u.i64(v),
  [w.CONV_F64_I64]: (v) => MOD.f64.convert_s.i64(v), [w.CONV_F64_U64]: (v) => MOD.f64.convert_u.i64(v),
  [w.F32_DEMOTE]: (v) => MOD.f32.demote(v), [w.F64_PROMOTE]: (v) => MOD.f64.promote(v),
};

export class Buf {
  private scopes: ScopeRec[] = [{kind: "fn", label: "", result: 0x40, extra: 0, stmts: [], dead: false}];
  // Operand stack — mirrors the wasm operand stack the emitters juggle.
  ops: binaryen.ExpressionRef[] = [];
  private labelN = 0;

  constructor(public fn: Fn) {}

  private top(): ScopeRec { return this.scopes[this.scopes.length - 1]; }
  private dead(): boolean { return this.top().dead; }
  private stmt(e: binaryen.ExpressionRef): void {
    if (this.dead()) return;
    if (DBGEMIT && this.ops.length > 0)
      console.error(`stmt f${this.fn.fid}(idx${this.fn.idx}) id=${binaryen.getExpressionId(e)} leaving ${this.ops.length} ops: [${this.ops.map((o) => String(binaryen.getExpressionType(o))).join(",")}]`);
    this.top().stmts.push(e);
  }
  push(e: binaryen.ExpressionRef): void {
    if (DBGEMIT)
      console.error(`push f${this.fn.fid}(idx${this.fn.idx}) d=${this.ops.length + 1} t=${binaryen.getExpressionType(e)} dead=${this.dead()}`);
    if (this.dead()) return;
    this.ops.push(e);
  }
  pop(): binaryen.ExpressionRef {
    if (this.dead()) return MOD.unreachable(); // dead code: value never used
    if (this.ops.length === 0)
      throw new WasmError(`internal: operand stack underflow (fn ${this.fn.fid} scopes [${this.scopes.map((s) => s.kind + ":" + s.label).join(", ")}]) ${(new Error().stack ?? "").split("\n").slice(2, 9).join(" | ")}`);
    if (DBGEMIT)
      console.error(`pop  f${this.fn.fid}(idx${this.fn.idx}) d=${this.ops.length - 1} t=${binaryen.getExpressionType(this.ops[this.ops.length - 1])}`);
    return this.ops.pop()!;
  }
  // Mark the current scope dead (unreachable / return / br to a block).
  // Values pushed inside it are phantom — stack-polymorphic code cannot
  // consume them meaningfully — but they are NOT effect-free: a pushed
  // if/call still runs its arms in the byte world. Convert each phantom to
  // a drop() statement (evaluates once, discards the value), then truncate.
  private markDead(): void {
    const sc = this.top();
    if (DBGEMIT && !sc.dead)
      console.error(`markDead f${this.fn.fid} ${sc.kind}:${sc.label} at\n` + (new Error().stack ?? "").split("\n").slice(1, 4).join("\n"));
    sc.dead = true;
    const keep = sc.mark ?? 0;
    // Bypass stmt(): it drops statements in a dead scope, and these drops
    // ARE the dead scope's surviving effect trail.
    while (this.ops.length > keep) {
      const d = this.ops.pop()!;
      if (DBGEMIT)
        console.error(`markDead f${this.fn.fid} ${sc.kind}:${sc.label} drop id=${binaryen.getExpressionId(d)} t=${binaryen.getExpressionType(d)}`);
      sc.stmts.push(MOD.drop(d));
    }
  }

  private label(): string { return `L${this.labelN++}`; }

  // Local valtype: params from the fn signature, then declared locals.
  private localType(i: number): binaryen.Type {
    if (i < this.fn.params) {
      const sig = SIGS[this.fn.typeIdx];
      return vt(sig.p[i]);
    }
    const l = this.fn.locals[i - this.fn.params] as binaryen.Type | undefined;
    if (typeof l === "undefined") throw new WasmError(`internal: no local ${i} (fn ${this.fn.idx})`);
    return l;
  }

  // The target of a br depth: d = 0 is the innermost scope. Result blocks
  // (the dispatch walk's block (result anyref)) receive the br's value.
  // This emitter never branches to an if label — assert that.
  private brTarget(d: number): ScopeRec {
    if (d >= this.scopes.length) throw new WasmError(`internal: br depth ${d} out of range`);
    const t = this.scopes[this.scopes.length - 1 - d];
    if (t.kind === "if") throw new WasmError("internal: br to an if label");
    return t;
  }

  // Build a scope's block expression: stmts plus a trailing value (if any)
  // wrapped so the blocktype's result is honored. Non-void blocks always
  // carry their explicit result type (a dead one is reached only via
  // br-with-value, which supplies it); dead void branches get no type —
  // their type is bottom, which satisfies anything. Block-scope closes pass
  // the scope's label (br depth resolution); if-arms are unlabeled.
  private branch(sc: ScopeRec, label: string | null = null): binaryen.ExpressionRef {
    // Trailing value: the top of ops only. Pending reloads are pre-scope
    // leaks — the original byte emitter never captured them as a scope's
    // yield (they sat below the mark), and their types may not match the
    // scope's result type.
    const hasVal = sc.result !== 0x40 && this.ops.length > (sc.mark ?? 0);
    const val = hasVal ? this.ops.pop() : undefined;
    // A void scope's own pushes (above mark) stay inside it — the byte
    // world's scope slice contained them (e.g. a tail call ending a void
    // if-arm). Left in ops they would leak into the parent and garble the
    // stream. Drop the values (side effects run; the byte world's leftovers
    // were always bottom-typed/unreachable-after).
    while (this.ops.length > (sc.mark ?? 0)) {
      const e = this.ops.pop()!;
      sc.stmts.push(MOD.drop(e));
    }
    const rt = sc.result !== 0x40 ? vt(sc.result === 0x63 ? [0x63, sc.extra] : sc.result)
      : sc.dead ? undefined : binaryen.none;
    const body = val !== undefined ? [...sc.stmts, val] : sc.stmts;
    if (body.length === 0 && rt === binaryen.none) return MOD.nop();
    return MOD.block(label, body, rt);
  }

  // --- instruction methods (direct construction; immediates are args) ------

  end(): void {
    const sc = this.scopes.pop()!;
    if (DBGEMIT)
      console.error(`END f${this.fn.fid} pop=${sc.kind}:${sc.label} res=${sc.result} stmts=${sc.stmts.length} dead=${sc.dead} ids=[${sc.stmts.map((s) => String(binaryen.getExpressionId(s))).join(",")}] stack=[${this.scopes.map((s) => s.kind.slice(0, 2) + ":" + s.label).join(",")}]`);
    if (sc.kind === "if") {
      if (sc.arm === undefined) {
        // if without ELSE: the scope state is the then-branch.
        const thenArm = this.branch(sc);
        this.finishScope(sc, MOD.if(sc.cond!, thenArm));
      } else {
        this.finishScope(sc, MOD.if(sc.cond!, sc.arm, this.branch(sc)));
      }
      return;
    }
    if (sc.kind === "loop") {
      if (sc.stmts.length === 0) throw new WasmError("internal: empty loop");
      this.finishScope(sc,
        MOD.loop(sc.label, sc.stmts.length === 1 ? sc.stmts[0] : MOD.block(null, sc.stmts)));
      return;
    }
    this.finishScope(sc, this.branch(sc, sc.label));
  }

  // Flip the current if to its else-arm.
  els(): void {
    const sc = this.top();
    if (DBGEMIT)
      console.error(`ELSE f${this.fn.fid} top=${sc.kind}:${sc.label} arm=${sc.arm !== undefined}`);
    if (sc.kind !== "if" || sc.arm !== undefined) throw new WasmError("internal: misplaced ELSE");
    sc.arm = this.branch(sc);
    sc.stmts = [];
    sc.mark = this.ops.length;
    sc.dead = false;
  }

  br(d: number): void {
    const t = this.brTarget(d);
    const val = t.result === 0x40 ? undefined : this.pop();
    // markDead BEFORE pushing the br: leaked-operand drops belong before
    // the terminator (they execute before the br; after it they would be
    // dead code). Deadness is innermost-only: the rest of the CURRENT
    // scope is dead; enclosing scopes stay live — their code runs whenever
    // the br is not taken.
    this.markDead();
    this.top().stmts.push(val === undefined ? MOD.br(t.label) : MOD.br(t.label, undefined, val));
  }

  brIf(d: number): void {
    const cond = this.pop(); // cond sits on top of any br value
    const t = this.brTarget(d);
    const val = t.result === 0x40 ? undefined : this.pop();
    this.stmt(val === undefined ? MOD.br_if(t.label, cond) : MOD.br_if(t.label, cond, val));
  }

  ret(): void {
    const sig = SIGS[this.fn.typeIdx];
    const rv = sig.r === null ? undefined : this.pop(); // pop while alive
    // markDead FIRST so leaked-operand drops land BEFORE the return —
    // the byte world's stack keeps them as live expressions before the
    // terminator; after it they would be unreachable dead code.
    this.markDead();
    this.top().stmts.push(rv === undefined ? MOD.return() : MOD.return(rv));
  }

  unreachable(): void {
    this.markDead();
    this.top().stmts.push(MOD.unreachable());
  }

  // Pop cond, v2, v1 → select (binaryen's select is numeric-only; the
  // anyref alternative is selectBool in wasm_emit.ts).
  select(): void {
    const cond = this.pop(), v2 = this.pop(), v1 = this.pop();
    this.push(MOD.select(cond, v1, v2));
  }

  // ref.is_null of the top operand.
  isNull(): void { this.push(MOD.ref.is_null(this.pop())); }

  // Direct call to the helper/trampoline at funcref index idx; tail makes
  // it a return_call (a statement — the callee's result is bottom-typed).
  callFn(idx: number, tail = false): void {
    const sig = sigOf(this.fn.em!, idx);
    const args = sig.ps.map(() => this.pop()).reverse();
    const call = tail
      ? MOD.return_call(`f${idx}`, args, sig.r ?? binaryen.none)
      : MOD.call(`f${idx}`, args, sig.r ?? binaryen.none);
    this.callResult(tail, call, sig);
  }

  // Indirect call on the popped funcref (table 0).
  callIndirect(typeIdx: number, tail = false): void {
    const sigT = SIGS[typeIdx] as {p: (number | number[])[], r: number | number[] | null} | undefined;
    if (sigT === undefined) throw new WasmError(`internal: no sig for type ${typeIdx}`);
    const sig = {ps: sigT.p.map((t) => vt(t)), r: sigT.r === null ? null : vt(sigT.r)};
    const idxExpr = this.pop();
    const args = sig.ps.map(() => this.pop()).reverse();
    const call = tail
      ? MOD.return_call_indirect("t0", idxExpr, args, binaryen.createType(sig.ps), sig.r ?? binaryen.none)
      : MOD.call_indirect("t0", idxExpr, args, binaryen.createType(sig.ps), sig.r ?? binaryen.none);
    this.callResult(tail, call, sig);
  }

  // Numeric ops + conversions (all immediate-less): table dispatch
  // (BIN_OPS/UN_OPS above). Opcodes are the tables' data keys — emitters
  // select them at emit time (CMP_OPS rows, ladder defOps arrays).
  num(op: number): void {
    const bin = BIN_OPS[op];
    if (bin !== undefined) {
      const r = this.pop(), l = this.pop();
      this.push(bin(l, r));
      return;
    }
    const un = UN_OPS[op];
    if (un === undefined) throw new WasmError(`internal: unknown opcode 0x${op.toString(16)}`);
    this.push(un(this.pop()));
  }

  // call vs return_call: both pop args; direct calls push a result unless
  // the target is void; return-calls (direct and indirect) are statements —
  // they never return.
  private callResult(tail: boolean, call: binaryen.ExpressionRef, sig: {r: binaryen.Type | null}): void {
    if (tail) {
      // The byte world pushed the callee's result bytes even for tail calls
      // (stack-polymorphic unreachable): code after the tail call stays
      // stack-typed (e.g. a following local.set consumes it). Bottom-typed
      // push keeps everything after dead while consuming pops correctly.
      this.push(call); // bottom-typed after a tail call
      return;
    }
    if (sig.r === null) this.stmt(call);
    else this.push(call);
  }

  private openScope(kind: "block" | "loop" | "if", result: number, extra = 0): void {
    // Scope contract: operands never park across a scope boundary. A
    // binaryen AST cannot flow a value through a nested block, and the
    // parked expression would silently move to its consumer's position
    // (after the scope) — emitters park in an explicit local instead:
    // localSet before the scope opens, localGet after it closes.
    if (this.ops.length > 0 && !this.dead())
      throw new WasmError(`internal: operand parked across ${kind} in f${this.fn.fid}(idx${this.fn.idx}) — park it in a local @${(new Error().stack ?? "").split("\n").slice(3, 6).join(" | ")}`);
    const sc: ScopeRec = {
      kind, label: this.label(), result, extra,
      stmts: [], mark: this.ops.length, dead: this.dead(),
    };
    if (DBGEMIT)
      console.error(`open f${this.fn.fid} ${kind} ${sc.label} res=${result} ops=${this.ops.length} bornDead=${sc.dead}`);
    this.scopes.push(sc);
  }

  // A closed scope is a statement (void) or a value (its blocktype has a
  // result). The scope's own expression appends UNCONDITIONALLY: a dead
  // scope still closes (its structure is the live path — e.g. a loop whose
  // body contains a br exiting an outer block).
  private finishScope(sc: ScopeRec, e: binaryen.ExpressionRef): void {
    if (sc.result === 0x40) this.top().stmts.push(e);
    else this.ops.push(e);
  }

  // --- instruction emit methods ---------------------------------------------

  i32Const(n: number): void { this.push(MOD.i32.const(n)); }
  i64Const(v: bigint): void { this.push(MOD.i64.const(v)); }
  f64Const(x: number): void { this.push(MOD.f64.const(x)); }
  f32Const(x: number): void { this.push(MOD.f32.const(x)); }
  // Box a small int (K-cell tags, bools): i31.new of a constant.
  i31Const(v: number): void { this.i32Const(v); this.refI31(); }
  // ref.is_null of local i.
  localIsNull(i: number): void { this.localGet(i); this.isNull(); }
  // Numeric-box payload read: cast to the box shape's (ref ht), read field 0.
  readBoxPayload(ht: number): void { this.refCast(ht, false); this.structGet(ht, 0); }
  localGet(i: number): void { this.push(MOD.local.get(i, this.localType(i))); }
  localSet(i: number): void { this.stmt(MOD.local.set(i, this.pop())); }
  drop(): void { this.stmt(MOD.drop(this.pop())); }
  globalGet(gi: number, t: binaryen.Type = binaryen.anyref): void { this.push(MOD.global.get(`g${gi}`, t)); }
  globalSet(gi: number): void { this.stmt(MOD.global.set(`g${gi}`, this.pop())); }
  // Control-scope openers: blocktype in the call (0x40 void, 0x7f i32,
  // 0x7e i64, 0x6e anyref).
  block(bt = 0x40): void { this.openScope("block", bt); }
  loop(bt = 0x40): void { this.openScope("loop", bt); }
  if(bt = 0x40): void {
    const cond = this.pop();
    this.openScope("if", bt);
    this.top().cond = cond;
    if (DBGEMIT)
      console.error(`IF f${this.fn.fid} stack=[${this.scopes.map((s) => s.kind.slice(0, 2) + ":" + s.label).join(",")}]`);
  }
  structNew(t: number): void {
    const sig = STRUCT_FIELDS[t];
    if (typeof sig === "undefined")
      throw new WasmError(`internal: no struct fields for type ${t}`);
    const fields = sig.map(() => this.pop()).reverse();
    this.push(MOD.struct.new(fields, _T.HT[t]));
  }
  structGet(t: number, fi: number): void {
    this.push(MOD.struct.get(fi, this.pop(), _T.HT[t], false));
  }
  arrayNew(t: number): void {
    this.push(MOD.array.new_default(_T.HT[t], this.pop()));
  }
  arrayGet(t: number): void {
    // aget (non-packed $ELEMS) and agetu (unsigned i16 $STR) both pass
    // signed=false: get_u spelling for packed arrays, no extension otherwise.
    const idx = this.pop(), ref = this.pop();
    this.push(MOD.array.get(ref, idx, _T.HT[t], false));
  }

  arraySet(): void { // pops (arrayref, index, value)
    const v = this.pop(), idx = this.pop(), ref = this.pop();
    this.stmt(MOD.array.set(ref, idx, v));
  }
  arrayLen(): void { this.push(MOD.array.len(this.pop())); }
  arrayCopy(d: number, s: number): void { // pops (dst, dstOff, src, srcOff, len)
    const len = this.pop(), srcOff = this.pop(), src = this.pop(), dstOff = this.pop(), dst = this.pop();
    this.stmt(MOD.array.copy(dst, dstOff, src, srcOff, len));
    if (d !== s)
      throw new WasmError("internal: array.copy with distinct types");
  }
  // nullable=true casts to (ref null ht); false to the non-null (ref ht).
  refTest(ht: number, nullable: boolean): void {
    this.push(MOD.ref.test(this.pop(), this.castType(ht, nullable)));
  }
  refCast(ht: number, nullable: boolean): void {
    this.push(MOD.ref.cast(this.pop(), this.castType(ht, nullable)));
  }
  // Cast target: nullable = the full (ref null ht) type; non-nullable = the
  // bare heap type for concrete types (binaryen takes it directly) or the
  // non-null form for abstract ones (i31/any/eq — their heap-type constants
  // are not type ids).
  private castType(ht: number, nullable: boolean): binaryen.Type {
    if (nullable)
      return w.heapTypes(ht).n;
    if (ht >= 0 && ht <= 6 || ht >= 13 && ht <= 20)
      return _T.HT[ht];
    return binaryen.getTypeFromHeapType(w.heapTypes(ht).h, false);
  }
  refNull(ht: number): void { this.push(MOD.ref.null(w.heapTypes(ht).n)); }
  refI31(): void { this.push(MOD.ref.i31(this.pop())); }
  i31Get(): void { this.push(MOD.i31.get_s(this.pop())); }
  refEq(): void { const r = this.pop(), l = this.pop(); this.push(MOD.ref.eq(l, r)); }

  // Finish the function body: close any open scopes (none expected) and wrap
  // the statement list, with a trailing operand as the function result.
  finish(): binaryen.ExpressionRef {
    if (this.scopes.length !== 1)
      throw new WasmError("internal: unbalanced function body");
    const sc = this.top();
    if (this.ops.length > 1) {
      if (DBGEMIT)
        console.error("finish f" + String(this.fn.fid), "idx", this.fn.idx, "typeIdx", this.fn.typeIdx,
          "ops:", this.ops.map(o => binaryen.getExpressionType(o)));
      throw new WasmError(`internal: leftover operands at fn end (fn ${this.fn.idx}, ${this.ops.length} ops)`);
    }
    const val = this.ops.pop();
    const sig = SIGS[this.fn.typeIdx];
    if (val !== undefined && sig.r === null)
      throw new WasmError("internal: value in void function");
    if (val === undefined && sig.r !== null && !sc.dead)
      throw new WasmError(`internal: missing result in fn ${this.fn.idx}`);
    const body = val !== undefined ? [...sc.stmts, val] : sc.stmts;
    if (body.length === 0) {
      if (sig.r !== null)
        throw new WasmError("internal: empty non-void function body");
      return MOD.nop();
    }
    // A dead body (ends in unreachable/return) gets no explicit result type:
    // its type is bottom, which satisfies any declared result.
    const rt = sc.dead && val === undefined ? undefined
      : sig.r === null ? binaryen.none : vt(sig.r);
    if (DBGEMIT)
      console.error(`finishBody f${this.fn.fid} idx=${this.fn.idx} stmts=[${body.map(binaryen.getExpressionId).join(",")}] rt=${rt}`);
    return MOD.block(null, body, rt);
  }
}

// The trace discriminator fid: idx repeats across fns.
let nextFnId = 0;

// Per-function emitter state: plain data threaded through the free
// functions below.
export type Fn = {
  fid: number,
  body: Buf,
  locals: binaryen.Type[], // extra locals in allocation order
  typeIdx: number, // program functions share (frame, k) -> i32; helpers may differ
  // Funcref table index (assigned by the IndexRegistrar at the definition site).
  idx: number,
  // The owning emission context: Buf handlers reach per-compile state
  // (import tables, funcref sigs) through it instead of module globals. Fn
  // is created context-free during the pre-emission phases (discover /
  // assignIndices); the context is attached when its body is emitted.
  params: number,
  em?: FnOwner,
  };

export function newFn(params: number, em?: FnOwner): Fn {
  // Buf's scope stack reads f.fid/fn.idx for debug tracing, so the buffer is
  // constructed after the record exists (Buf ↔ Fn back-reference).
  const f: Partial<Fn> = {fid: nextFnId++, locals: [], typeIdx: w.T_KABI, idx: 0, params, em};
  f.body = new Buf(f as Fn);
  return f as Fn;
}
export function i32(f: Fn): number { return typed(f, binaryen.i32); }
export function i64(f: Fn): number { return typed(f, binaryen.i64); }
export function f64(f: Fn): number { return typed(f, binaryen.f64); }
export function f32(f: Fn): number { return typed(f, binaryen.f32); }
export function anyref(f: Fn): number { return typed(f, binaryen.anyref); }
// Precise-type local (GC ref locals keep their exact ref types).
export function typed(f: Fn, t: binaryen.Type): number {
  f.locals.push(t);
  return f.params + f.locals.length - 1;
}

// Frame slot i (anyref) of the current frame (local 0) — the args/builtin
// access path. Writes push (arrayref, index) + value + aset at the .
export function slot(f: Fn, i: number): void {
  f.body.localGet(0);
  f.body.structGet(4, 1);
  f.body.i32Const(i);
  f.body.arrayGet(1);
}

// Store pushVal() into frame slot i of this fn's frame (local 0) — the
// write half of slot().
export function storeSlot(f: Fn, i: number, pushVal: () => void): void {
  f.body.localGet(0);
  f.body.structGet(4, 1);
  f.body.i32Const(i);
  pushVal();
  f.body.arraySet();
}

// f64 payload of slot i's number; ref.cast traps on non-numbers (the
// frozen trap deviation — see wasm.ts's "Known deviations"; unreachable
// in well-typed programs).
export function slotF64(f: Fn, i: number): number {
  const l = f64(f);
  slot(f, i);
  f.body.readBoxPayload(0);
  f.body.localSet(l);
  return l;
}

// Unbox the slice wrapper's backing field — $ELEMS in local `into`
// (pushRef(...)/slot(i) precedes for the wrapper's source). For the full
// fat-pointer read use unboxSlice.
export function unboxArr(f: Fn, into: number): void {
  f.body.refCast(3, true);
  f.body.structGet(3, 0);
  f.body.localSet(into);
}

// Full triple read of the wrapper on the stack: data → `data`, off →
// `off`, len → `len` (the fat pointer {data, off, len}). The wrapper is
// popped once into a temp local; each field re-reads from it.
export function unboxSlice(f: Fn, data: number, off: number, len: number): void {
  const w = anyref(f);
  f.body.localSet(w);
  const g = (): void => { f.body.localGet(w); f.body.refCast(3, true); };
  g();
  f.body.structGet(3, 0);
  f.body.localSet(data);
  g();
  f.body.structGet(3, 1);
  f.body.localSet(off);
  g();
  f.body.structGet(3, 2);
  f.body.localSet(len);
}

// String concatenation of $STR locals a, b → new $STR on the stack.
export function emitStrCat(f: Fn, a: number, b: number): void {
  const body = f.body;
  const res = anyref(f);
  body.localGet(a); body.refCast(2, true); body.arrayLen();
  body.localGet(b); body.refCast(2, true); body.arrayLen();
  body.num(w.ADD);
  body.arrayNew(2);
  body.localSet(res);
  // copy a then b (b starts at unit offset la)
  body.localGet(res);
  body.refCast(2, true);
  body.i32Const(0);
  body.localGet(a); body.refCast(2, true);
  body.i32Const(0);
  body.localGet(a); body.refCast(2, true); body.arrayLen();
  body.arrayCopy(2, 2);
  body.localGet(res);
  body.refCast(2, true);
  body.localGet(a); body.refCast(2, true); body.arrayLen();
  body.localGet(b); body.refCast(2, true);
  body.i32Const(0);
  body.localGet(b); body.refCast(2, true); body.arrayLen();
  body.arrayCopy(2, 2);
  body.localGet(res);
}

// for (i = 0; i < n; i++) iter(i) — n pushed by pushN (const or local).
// Emits BLOCK { LOOP { cond; br_if out; iter; incr; br; } }.
export function fnLoop(f: Fn, pushN: () => void, iter: (i: number) => void): void {
  const b = f.body;
  const i = i32(f);
  b.i32Const(0);
  b.localSet(i); // reset: a loop nested in another loop's body reuses this local across outer iterations
  b.block();
  b.loop();
  b.localGet(i);
  pushN();
  b.num(w.GEU);
  b.brIf(1);
  iter(i);
  b.localGet(i);
  b.i32Const(1);
  b.num(w.ADD);
  b.localSet(i);
  b.br(0);
  b.end();
  b.end();
}

// Pointer-walk loop: BLOCK { LOOP { cond; br_if out; body; br; } } —
// cond pushes an i32 (nonzero exits); body is one walk step. The
// counting-loop analogue is loop().
export function walkLoop(f: Fn, cond: () => void, body: () => void): void {
  const b = f.body;
  b.block();
  b.loop();
  cond();
  b.brIf(1);
  body();
  b.br(0);
  b.end();
  b.end();
}

// Viewland pointer: pushes (arrayref, off + i) of element i (local) of
// the $ELEMS local `blk` viewed at offset local `off`.
export function elemAddrOff(f: Fn, blk: number, i: number, off: number): void {
  f.body.localGet(blk);
  f.body.refCast(1, true);
  f.body.localGet(i);
  f.body.localGet(off);
  f.body.num(w.ADD);
}

// Pushes (arrayref, index) of element i (local) of raw $ELEMS local
// `blk`; callers finish with aget (read) or push the value + aset (write).
export function elemAddr(f: Fn, blk: number, i: number): void {
  f.body.localGet(blk);
  f.body.refCast(1, true);
  f.body.localGet(i);
}

// Allocates a raw $ELEMS array of length local `n`; returns the local.
export function allocArrBlk(f: Fn, n: number): number {
  const blk = anyref(f);
  f.body.localGet(n);
  f.body.arrayNew(1);
  f.body.localSet(blk);
  return blk;
}

// Wraps the raw $ELEMS local `blk` → fresh slice wrapper {blk, 0, n} on
// the stack. Producers of fresh backings only — views are built by `sub`
// sharing an existing wrapper's fields.
export function boxArr(f: Fn, blk: number): void {
  const b = f.body;
  b.localGet(blk);
  b.refCast(1, true);
  b.i32Const(0);
  b.localGet(blk);
  b.refCast(1, true);
  b.arrayLen();
  b.structNew(3);
}

// Materialize a ValueRef onto the operand stack, at its consume point.
// This is the ONLY sanctioned place short-lived stack values cross an
// emitter boundary (the helper fully balances the stack per ref).
export function pushRef(f: Fn, r: ValueRef): void {
  const b = f.body;
  if (r.k === "g") b.globalGet(r.gi);
  else if (r.k === "bool") { b.i32Const(r.v); b.refI31(); }
  else if (r.k === "local") b.localGet(r.l);
  else if (r.k === "raw") throw new WasmError("internal: raw param local reached pushRef (box it first)");
  else { b.localGet(0); b.structGet(4, 1); b.i32Const(r.i); b.arrayGet(1); }
}

export function constF64(f: Fn, x: number): () => void { return () => f.body.f64Const(x); }

// A RET cell {K_RET, fragIdx, $fp, next}: the continuation cell that
// tail-calls the thunk `fragIdx` (T_III_I) over the caller's frame (local
// 0). `nextE` pushes the cell's next-pointer operand. `frameE` overrides
// the frame operand — the map-like loops install a fresh per-iteration
// frame so each captured cell freezes its own loop state; default: local
// `frameLocal`. Returns the cell.
export function retCell(f: Fn, fragIdx: number, nextE: () => void, frameLocal = 0, frameE?: () => void): number {
  const b = f.body;
  const cell = anyref(f);
  b.i31Const(w.K_RET);
  b.i31Const(fragIdx);
  if (frameE === undefined) b.localGet(frameLocal); // b = the frame the fragment runs over
  else frameE();
  nextE();
  b.refCast(5, true);
  b.structNew(5);
  b.localSet(cell);
  return cell;
}
function sigOf(em: FnOwner, funcrefIdx: number): {ps: binaryen.Type[], r: binaryen.Type | null} {
  const typeIdx = funcrefIdx < em.o.liveImports.length
    ? w.impType(em.o.liveImports[funcrefIdx])
    : em.ix.funcRefTypes.get(funcrefIdx);
  const sig = SIGS[typeIdx!] as {p: (number | number[])[], r: number | number[] | null} | undefined;
  if (sig === undefined) {
    if (DBGEMIT)
      console.error("sigOf miss f" + String(funcrefIdx), "liveImports", em.o.liveImports.length,
        "types:", [...em.ix.funcRefTypes.entries()].map(([k, v]) => `${k}:${v}`).join(","));
    throw new WasmError(`internal: no sig for funcref ${funcrefIdx} (type ${typeIdx})`);
  }
  return {ps: sig.p.map((t) => vt(t)), r: sig.r === null ? null : vt(sig.r)};
}

// Phase 3 — funcref index registration. Each definition site declares its
// own functions through the IndexRegistrar (registerHelpers in wasm_emit.ts,
// the register* functions in wasm_term.ts/wasm_module.ts); the shared ret
// fragments are created in wasm_pipeline.ts's assignIndices. Registration
// order is the module's function order — the funcref table is the identity
// mapping over the fn list, so every block registers exactly where its emit
// site pushes.
export type Indices = {
  // funcref index → typeIdx — written only by the registrar; direct CALL
  // targets resolve their signatures through it (indirect calls carry the
  // type index in the stream).
  funcRefTypes: Map<number, number>,
  // The index allocator; emission-time sites (thunks, main, run, the host
  // accessors) register through it as they create their functions.
  reg: IndexRegistrar,
  // Helper funcref indices: helpers always follow the live imports.
  fTruthy: number,
  fEq: number,
  fBox: number,
  fNum64: number,
  fF32of: number,
  fI32of: number,
  fU32of: number,
  fI64of: number,
  fU64of: number,
  // Numeric direct-ABI entries: numFn maps CFn index → its entry's funcref
  // (CFns without an entry own no slot).
  numFn: Map<number, number>,
  // Shared default-Return case function, used only by handlers with npMax 0:
  // reads the Return value emitDispatch stashed in hframe slot 1 and
  // dispatches it through its k — eval.ts's `(v, k2) => k2(v)`.
  identityRet: Fn,
  // Shared resume-closure fn: the T_KABI fn every perform site's
  // boxed resume binder points at.
  resumeFn: Fn,
  // Terminal-return fragment: a T_III_I thunk returning its param — the
  // direct-fn dcall fallbacks' terminal chain link.
  terminalRet: Fn,
  // Trampoline funcref index per emitted builtin (direct builtin call sites
  // target these instead of loading a $CLO and dispatching through the
  // table).
  builtinFnIdx: Map<string, number>,
  // Pre-emission-registered functions, stashed for their body-emitting site
  // in registration (== push) order.
  helpers: Fn[],      // emitHelpers
  cfnFns: Fn[],       // emitCfns — boxed entries, ir.funcs order
  dnumFns: Fn[],      // emitCfns — numeric direct-ABI entries, ir.funcs order
  caseFns: Fn[],      // emitCaseFns — op cases + explicit Return cases, fnIdx order
  idRetFns: Fn[],     // emitCaseFns pass 2 — per-handle identities, idRetIdx order
  retResFns: Fn[],    // emitRetResumes — per-handle Return resumes, retResumeIdx order
  builtinFns: Fn[],   // emitBuiltins — usedBuiltins-filtered BUILTINS order
};

// Stamp fn with the next funcref index under `slot`; sig is the
// type-section signature the fn is compiled under (a SIGS key).
export function register(reg: IndexRegistrar, slot: string, fn: Fn, sig: number): number {
  if (reg.slots.has(slot)) throw new WasmError(`internal: duplicate funcref slot ${slot}`);
  const idx = reg.next++;
  reg.slots.set(slot, idx);
  fn.idx = idx;
  fn.typeIdx = sig;
  reg.funcRefTypes.set(idx, sig);
  return idx;
}
