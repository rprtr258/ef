import type {Expr, ExprID, Program, TypeTok} from "./parser.ts";
import {BUILTIN_TABLE} from "../builtin_table.ts";
import {STAMPED_OPS, CMP_OPS, EQ_OPS, OP_ADD, OP_DIV, OP_NEG, OP_NOT} from "../ops.ts";
import {TANY, TBOOL, TFLOAT, TINT, TUNIT, TSTR, rowOf, tArr, tFun, tTup, type EffectSig} from "../prims.ts";
import {BUILTIN_NAMES} from "./analysis.ts";
import {showT, TypeError_} from "./type_display.ts";
import {
  FLOAT_NAMES, INT_NAMES, NUMERIC_NAMES,
  type Env, type Unifier,
  newEnv, newUnifier,
  envExtend, envLookup,
  uniCheckpoint, uniDeepRes, uniEffFind, uniFlexNum,
  uniFind, uniFresh, uniFreshEff, uniGeneralize, uniLinkNums, uniNewNum, uniRes,
  uniResRow, uniResolveNums, uniRestore, uniTypeMismatch, uniUnify,
  uniCopyScheme,
  type Effs, type FunT, type NumName, type Prim, type Type, type TupT,
} from "./unify.ts";
import {
  stampArrKind, stampComputeWidth, stampDivWidth, stampEqWidth, stampNumKinds,
  stampSuspension, type NodeStamps,
} from "../stamps.ts";
import {assertNever} from "../assert.ts";
import type {Loc, LocRange} from "./lexer.ts";
import {exprChildren, type BinderKinds} from "./walk.ts";

// Traversal arrangement: the pure structural scans (hasPerformOutsideLambdas,
// caseReferencesK) enumerate children through walk.ts's exprChildren, so
// child order is stated once. inferNode keeps its own exhaustive switch —
// its per-variant logic interleaves unification, env extension, and error
// anchoring with child inference, so its visit order is semantics, not
// structure, and cannot go through a shared pre-order visitor.

// Effect declaration: parameter types + the type the resumed continuation
// yields. Parser-produced sigs may leave parameters unannotated (`null`) —
// the checker replaces those with fresh variables when registering the
// effect (builtins' sigs are always concrete). The shape itself lives in
// prims.ts (the type-shape leaf); re-exported here for the checker's
// consumers.
export type {EffectSig} from "../prims.ts";

// Names no binding may take: BUILTINS is the shared list of everything an
// ef program can name — operators (structural, not env-seeded) plus
// non-effect builtins. analysis.ts derives the set once (shared with
// cps.ts's direct-call check).

// No shadowing: a binding may not take any name reachable from its frame —
// not a builtin (they live in the top frame), not an enclosing binding, not
// even a same-frame redeclaration (later bindings never overwrite earlier
// ones, so the REPL acc chain is strict for free). Effect names are a
// separate namespace (`Out!` vs a binding `Out`) and stay bindable.
function checkBind(env: Env, name: string): void {
  // `_` is the discard convention (the unused-arg lint skips it too), so it
  // may repeat and rebind freely.
  if (name === "_") return;
  if (BUILTIN_NAMES.has(name))
    throw new TypeError_(`cannot shadow builtin '${name}'`);
  if (env.vars.has(name))
    throw new TypeError_(`cannot redeclare '${name}'`);
  for (let p = env.parent; p !== null; p = p.parent)
    if (p.vars.has(name))
      throw new TypeError_(`cannot shadow '${name}'`);
}

// Token emission coverage (compile-time): every kind from walk.ts's
// BinderKinds — the assertNever-guarded binder-site enumeration — is
// classified here as token-recorded (TokBinders, enforced at the recordTok
// call sites via the kind argument) or deliberately unrecorded
// (UnrecordedBinders: dlet field binders keep the bare element type — and
// within already-recorded kinds, individual binder sites may simply not
// emit, e.g. the handle resume binder `k`, never an expression identifier;
// classification is per kind, not per site). While a binder kind is
// recordTok call fails to compile: a new binder-bearing node variant —
// already forced into forEachBinder by its assertNever — must classify its
// binders there, then emit through its inferNode arm (or land in
// UnrecordedBinders).
type TokBinders = "lambda" | "let" | "handle";
type UnrecordedBinders = "dlet";
type BinderCoverage =
  [Exclude<BinderKinds, TokBinders | UnrecordedBinders>] extends [never] ? TokBinders : never;
// Kinds at the recordTok call sites: the emitting binder kinds plus `sym` —
// the one identifier-use site (a reference records wherever it appears, not
// only at binders).
type TokKinds = BinderCoverage | "sym";

// A check shares its nodes, signatures and output tables across all inference
// calls. The lexical environment and ambient effect row vary by subtree.
// REPL lines reuse the unifier and signatures, but each line has its own IDs.
type CheckContext = {
  nodes: Expr[],
  locs: (LocRange | undefined)[],
  uni: Unifier,
  effects: Map<string, EffectSig>,
  // Unbound variable IDs seen as arithmetic operands during this check.
  numericVars: Set<number>,
  // Original type of each numeric binding whose read gets a fresh copy.
  bindingTypes: (Type | undefined)[],
  nodeTypes: (Type | undefined)[],
  stamps: (NodeStamps | undefined)[],
  semToks: TypeTok[],
};

// One emission point for value-identifier tokens: a resolved fn type
// highlights `function`, anything else `variable`. Positionless binders
// (parse recovery) record nothing. `kind` carries the emitting node kind
// for the coverage guard above; it drives nothing at runtime.
function recordTok(ctx: CheckContext, _kind: TokKinds, pos: Loc | undefined, name: string, t: Type): void {
  if (pos === undefined) return;
  const rt = uniRes(ctx.uni, t);
  ctx.semToks.push({pos, len: name.length, name, kind: rt.tag === "fun" ? "function" : "variable"});
}

// Forward a flattened row's members into an ambient accumulator row — ops
// and still-unbound variables both (a polymorphic callee's row variable must
// ride along; see the app case).
function absorbEffs(dst: Effs, src: Effs): void {
  for (const op of src.ops) dst.ops.add(op);
  for (const v of src.vars) dst.vars.add(v);
}

// Tuple annotations can fix the shape of an otherwise homogeneous literal.
// Bindings, arguments and nested fields all use this rule.
function inferValue(id: ExprID, expected: Type | null | undefined, env: Env, effs: Effs, ctx: CheckContext): Type {
  if (ctx.nodes[id].t === "arr" && expected !== null && expected !== undefined) {
    const target = uniRes(env.uni, expected);
    if (target.tag === "tup") return inferArr(id, target, env, effs, ctx);
  }
  return infer(id, env, effs, ctx);
}

// Without a tuple expectation, try homogeneous unification behind a
// checkpoint. On failure the original element types form a tuple.
function inferArr(id: ExprID, expected: TupT | null, env: Env, effs: Effs, ctx: CheckContext): Type {
  const e = ctx.nodes[id];
  if (e.t !== "arr") throw new Error("inferArr: not an array literal");
  if (expected !== null) {
    if (e.elems.length !== expected.fields.length)
      throw new TypeError_(`literal arity ${e.elems.length} ≠ tuple ${expected.fields.length}`);
    stampArrKind(id, "tup", ctx.stamps);
    for (let i = 0; i < e.elems.length; i++) {
      const ft = expected.fields[i].type;
      const et = inferValue(e.elems[i], ft, env, effs, ctx);
      uniUnify(env.uni, et, ft);
    }
    return expected;
  }
  const elemTs = e.elems.map(a => infer(a, env, effs, ctx));
  const snap = uniCheckpoint(env.uni);
  try {
    const elem = uniFresh(env.uni);
    for (const et of elemTs)
      uniUnify(env.uni, elem, et);
    stampArrKind(id, "arr", ctx.stamps);
    return tArr(uniRes(env.uni, elem));
  } catch (_) {
    uniRestore(env.uni, snap);
    stampArrKind(id, "tup", ctx.stamps);
    return tTup(elemTs.map(t => ({name: null, type: uniRes(env.uni, t)})));
  }
}

// Infer `e` expecting a tuple type. Propagates the expectation into array
// literals (so `[1,2,3]` becomes a tuple), blocks (last statement), and
// lambda bodies (return type), so a declared `[f,f,f]` return flows into a
// `[x, y, z]` body literal. Both call sites (lambda retTyp, block tail)
// guard on the expectation being a resolved tup, so `expected` is a TupT.
function inferWith(id: ExprID, expected: TupT, env: Env, effs: Effs, ctx: CheckContext): Type {
  const e = ctx.nodes[id];
  if (e.t === "arr")
    return inferArr(id, expected, env, effs, ctx);
  if (e.t === "block") {
    const n = envExtend(env);
    let last: Type = TUNIT;
    // A `;`-terminated tail discards the last statement's value: the block
    // is unit, so no tup expectation flows into it.
    for (let i = 0; i < e.stmts.length; i++)
      last = !e.semi && i === e.stmts.length - 1
        ? inferWith(e.stmts[i], expected, n, effs, ctx)
        : infer(e.stmts[i], n, effs, ctx);
    return e.semi ? TUNIT : last;
  }
  if (e.t === "lambda" && e.retTyp !== null)
    return infer(id, env, effs, ctx, {...e, retTyp: expected});
  return infer(id, env, effs, ctx);
}

// Resolve named and positional fields to the index both backends use.
function resolveField(id: ExprID, obj: Type, name: string, ctx: CheckContext): Type {
  const pos = /^[0-9]+$/.test(name) ? Number(name) : null;
  if (obj.tag === "arr") {
    if (pos === null) throw new TypeError_(`arrays use .N indexing, not .${name}`);
    (ctx.stamps[id] ??= {}).fieldIdx = pos;
    return obj.elem;
  }
  if (obj.tag !== "tup")
    throw new TypeError_(`field access on non-record type: ${showT(obj)}`);
  const idx = pos ?? obj.fields.findIndex(f => f.name === name);
  if (idx < 0) throw new TypeError_(`tuple has no field .${name}`);
  if (idx >= obj.fields.length)
    throw new TypeError_(`.${name} out of range for tuple of ${obj.fields.length}`);
  (ctx.stamps[id] ??= {}).fieldIdx = idx;
  return obj.fields[idx].type;
}

function isNum(t: Type): t is Prim {
  return t.tag === "prim" && NUMERIC_NAMES.has(t.name as NumName);
}

const ANY_ARITH = "any is not a numeric width — concrete widths required for arithmetic";

// Numeric op result under strict same-type arithmetic: untyped literals
// (`int`/`float` names) are num types that take the other side's concrete
// width — unification binds the width into the num-type instance itself
// (float wins between two num types; two distinct concrete widths are a
// type error — @as converts explicitly). Two same-kind num types get a
// fresh result num type linked to both operands: a later concrete context
// (annotation, outer op) mutates the result and resolveNums propagates the
// width into the literals, so operands and op share one final width.
// A num type that has not taken a concrete width yet — it flexes to the
// other side's width (or to float when the two untyped kinds mix).
const untypedNum = (n: NumName): n is "int" | "float" => n === "int" || n === "float";

function numericResult(u: Unifier, ra: Type, rb: Type, op: string): Type {
  if (isNum(ra) && rb.tag === "var") { uniUnify(u, rb, ra); return ra; }
  if (isNum(rb) && ra.tag === "var") { uniUnify(u, ra, rb); return rb; }
  if (ra.tag === "var" && rb.tag === "var") { uniUnify(u, ra, rb); return uniRes(u, ra); }
  if (ra.tag === "var") { uniUnify(u, ra, TINT); return TINT; }
  if (rb.tag === "var") { uniUnify(u, rb, TINT); return TINT; }
  if (ra.tag !== "prim" || rb.tag !== "prim")
    throw new TypeError_(`${op}: ${showT(ra)} and ${showT(rb)} are not numeric`);
  const na = ra.name as NumName, nb = rb.name as NumName;
  if (untypedNum(na) && untypedNum(nb)) {
    if (na !== nb) {
      // Mixed num types: the int side flexes to float (both default f64).
      uniFlexNum(u, na === "int" ? ra : rb, "float");
      return TFLOAT;
    }
    const r = uniNewNum(u, na);
    uniLinkNums(u, r, ra);
    uniLinkNums(u, r, rb);
    return r;
  }
  if (untypedNum(na)) { uniFlexNum(u, ra, nb); return rb; }  // concrete width wins
  if (untypedNum(nb)) { uniFlexNum(u, rb, na); return ra; }
  if (na === nb) return ra;                     // strict same-width
  throw new TypeError_(`${op}: ${showT(ra)} and ${showT(rb)} are different numeric widths (use @as to convert)`);
}

// Numeric operators and string concatenation share operand resolution and
// width tracking. Only + accepts strings.
function arithmetic(ctx: CheckContext, a: Type, b: Type, op: string): Type {
  const u = ctx.uni;
  const ra = uniRes(u, a), rb = uniRes(u, b);
  if (ra.tag === "var") ctx.numericVars.add(ra.id);
  if (rb.tag === "var") ctx.numericVars.add(rb.id);
  if (ra.tag === "any" || rb.tag === "any") throw new TypeError_(ANY_ARITH);
  if (op !== OP_ADD) return numericResult(u, ra, rb, op);
  if ((isNum(ra) || ra.tag === "var") && (isNum(rb) || rb.tag === "var"))
    return numericResult(u, ra, rb, op);
  const leftString = ra.tag === "prim" && ra.name === "string";
  const rightString = rb.tag === "prim" && rb.name === "string";
  if (leftString && rightString) return TSTR;
  if (leftString && rb.tag === "var") { uniUnify(u, rb, ra); return ra; }
  if (rightString && ra.tag === "var") { uniUnify(u, ra, rb); return rb; }
  throw new TypeError_(`+: ${showT(ra)} and ${showT(rb)} are not both numeric or both string`);
}

// Resume-delivery rule (see AGENTS.md "resume k type"): both walks drive the
// spine-gated resume typing in the handle case.

// Does `root`'s evaluation spine perform any op — everything except nested
// lambda bodies (a lambda's performs land on the lambda's own row) and
// handle case bodies (they run past the handler, so only `body` is on the
// spine)? Children beyond those two exclusions are exactly exprChildren's.
function hasPerformOutsideLambdas(nodes: Expr[], root: ExprID): boolean {
  const e = nodes[root];
  if (e.t === "perform") return true;
  if (e.t === "lambda") return false;
  const kids = e.t === "handle" ? [e.body] : exprChildren(e);
  return kids.some(id => hasPerformOutsideLambdas(nodes, id));
}

// Does the case body lexically reference the resume binder `name`? Any
// textual occurrence counts — even inside lambda bodies (`map(k, opts)`) or
// shadowed — so the gate over-approximates referencing and can only fire
// more, never less.
function caseReferencesK(nodes: Expr[], name: string, root: ExprID): boolean {
  const e = nodes[root];
  if (e.t === "sym") return e.v === name;
  return exprChildren(e).some(id => caseReferencesK(nodes, name, id));
}

// Record the inferred type and anchor errors at the innermost expression.
// A contextual return annotation applies only to the current inference.
function infer(id: ExprID, env: Env, effs: Effs, ctx: CheckContext, e: Expr = ctx.nodes[id]): Type {
  try {
    const t = inferNode(id, e, env, effs, ctx);
    ctx.nodeTypes[id] = t;
    return t;
  } catch (err) {
    if (err instanceof TypeError_ && err.pos === undefined)
      err.pos = ctx.locs[id]?.start;
    throw err;
  }
}

function inferNode(id: ExprID, e: Expr, env: Env, effs: Effs, ctx: CheckContext): Type {
  switch (e.t) {
    case "num": return uniNewNum(env.uni, e.isFloat ? "float" : "int");
    case "str": return TSTR;
    case "bool": return TBOOL;
    case "unit": return TUNIT;
    case "sym": {
      const s = envLookup(env, e.v);
      if (s === undefined)
        throw new TypeError_("Unbound: " + e.v);
      const t = typeof s === "function" ? s() : s;
      // A read of a num-typed value (a binding over an untyped literal,
      // or a signature's TINT/TFLOAT) copies the num type per read: each
      // use flexes its own width in unification without leaking the
      // mutation into the binding's type or sibling reads. Concrete prims
      // are immutable and shared as-is.
      const rt = uniRes(env.uni, t);
      const t2 = rt.tag === "prim" && (rt.name === "int" || rt.name === "float")
        ? uniNewNum(env.uni, rt.name)
        : t;
      // Copied reads remember the binding's own type: after resolution the
      // checker marks reads whose site width diverged from the binding's
      // box width (the backends adapt the stored representation there).
      if (t2 !== t) ctx.bindingTypes[id] = t;
      // Value-identifier highlighting: operator desugar syms never reach here
      // (the app case handles them without inferring the callee node).
      recordTok(ctx, "sym", ctx.locs[id]?.start, e.v, t2);
      return t2;
    }
    case "lambda": return inferLambda(id, e, env, ctx);
    case "let": return inferLet(id, e, env, effs, ctx);
    case "arr":
      return inferArr(id, null, env, effs, ctx);
    // `@as(expr, T)`: the one explicit numeric cast. Numeric widths only;
    // float -> int truncates toward zero, bool -> numeric gives 0/1, and
    // everything else is value-preserving (an f32 target rounds via the
    // node's generic f32 stamp; i32 -> i64 and f32 -> f64 are no-ops).
    case "as": {
      const at = uniRes(env.uni, infer(e.e, env, effs, ctx));
      const target = e.typ;
      if (target.tag !== "prim" || target.name === "int" || target.name === "float" || !NUMERIC_NAMES.has(target.name as NumName))
        throw new TypeError_(`@as: target must be a numeric width (u8 i32 i64 u32 u64 f32 f64), got ${showT(target)}`);
      const srcOk = at.tag === "any" || (at.tag === "prim" && (NUMERIC_NAMES.has(at.name as NumName) || at.name === "bool"));
      if (!srcOk)
        throw new TypeError_(`@as: cannot cast ${showT(at)} to ${showT(target)}`);
      const tn = target.name as NumName;
      if (INT_NAMES.has(tn) && at.tag === "prim" && (FLOAT_NAMES.has(at.name as NumName) || at.name === "float"))
        (ctx.stamps[id] ??= {}).asKind = "trunc";
      else if (at.tag === "prim" && at.name === "bool")
        (ctx.stamps[id] ??= {}).asKind = "boolnum";
      return target;
    }
    case "field": {
      const obj = uniRes(env.uni, infer(e.obj, env, effs, ctx));
      return resolveField(id, obj, e.name, ctx);
    }
    case "dlet": {
      const vt = uniRes(env.uni, infer(e.val, env, effs, ctx));
      if (vt.tag !== "tup" && vt.tag !== "arr")
        throw new TypeError_(`cannot destructure non-record type: ${showT(vt)}`);
      if (vt.tag === "tup" && vt.fields.length !== e.fields.length)
        throw new TypeError_(`destructure arity ${e.fields.length} ≠ tuple ${vt.fields.length}`);
      for (let i = 0; i < e.fields.length; i++) {
        const {name, typ} = e.fields[i];
        const element = vt.tag === "tup" ? vt.fields[i].type : vt.elem;
        if (typ !== null) uniUnify(env.uni, typ, element);
        checkBind(env, name);
        env.vars.set(name, typ ?? element);
      }
      for (const {name} of e.fields) {
        if (e.mut) env.muts.add(name);
        else env.muts.delete(name);
      }
      return TUNIT;
    }
    case "if": {
      const c = infer(e.c, env, effs, ctx);
      uniUnify(env.uni, c, TBOOL);
      const a = infer(e.a, env, effs, ctx);
      const b = infer(e.b, env, effs, ctx);
      uniUnify(env.uni, a, b);
      return uniRes(env.uni, a);
    }
    case "while": {
      const c = infer(e.c, env, effs, ctx);
      uniUnify(env.uni, c, TBOOL);
      infer(e.body, env, effs, ctx);
      return TUNIT;
    }
    case "assign": {
      // Find the innermost frame binding the name; assignment mutates that
      // binding and requires it to be mutable (`::` / `[a, b] ::` consts and
      // builtin/effect bindings reject it).
      let fr: Env | null = env;
      while (fr !== null && !fr.vars.has(e.name)) fr = fr.parent;
      if (fr === null) throw new TypeError_(`Assignment to unbound symbol: ${e.name}`);
      if (!fr.muts.has(e.name))
        throw new TypeError_(`cannot assign to const '${e.name}' (declare with := to make it mutable)`);
      const cur = fr.vars.get(e.name)!;
      const vt = infer(e.val, env, effs, ctx);
      // Unify against the declared type so `guess: float` keeps its type.
      uniUnify(env.uni, typeof cur === "function" ? cur() : cur, vt);
      return TUNIT;
    }
    case "block": {
      const n = envExtend(env);
      let last: Type = TUNIT;
      for (const s of e.stmts) last = infer(s, n, effs, ctx);
      // The last expression is the block's value only when no `;` follows it.
      return e.semi ? TUNIT : last;
    }
    case "perform": {
      const sig = ctx.effects.get(e.op);
      if (sig === undefined)
        throw new TypeError_(`Unknown effect: ${e.op} (declare with: ${e.op} :: effect(...);)`);
      if (e.args.length !== sig.params.length)
        throw new TypeError_(`effect ${e.op}: ${sig.params.length} args, got ${e.args.length}`);
      const argTs = e.args.map(a => infer(a, env, effs, ctx));
      for (let i = 0; i < sig.params.length; i++) uniUnify(env.uni, sig.params[i] ?? TANY, argTs[i]);
      effs.ops.add(e.op);
      return sig.ret;
    }
    case "handle": return inferHandle(e, env, effs, ctx);
    case "app": return inferApp(id, e, env, effs, ctx);
    default:
      return assertNever(e);
  }
}

// A declaration fixes the function's row. Pin unknown callback effects to
// that row, leaving recursive calls for the enclosing binding to constrain.
function lambdaEffects(uni: Unifier, declared: Set<string> | null, body: Effs, params: Type[]): Effs {
  if (declared === null) return body;
  for (const v of uniResRow(uni, body).vars) {
    const root = uniEffFind(uni, v.id);
    const owner = uni.forcedRows.get(root);
    if (owner !== undefined && !params.some(p => p.tag === "var" && p.id === owner)) continue;
    if (declared.size === 0)
      throw new TypeError_("effect annotation ! { ∅ } can't cover an unannotated parameter's effects — annotate the parameter's type with its effect row");
    uni.effBinds.set(root, rowOf(declared));
  }
  for (const op of uniResRow(uni, body).ops) {
    if (declared.has(op)) continue;
    const names = declared.size > 0 ? [...declared].join(", ") : "∅";
    throw new TypeError_(`effect ${op} not declared in signature (declared: ${names})`);
  }
  return rowOf(declared);
}

function inferLambda(id: ExprID, e: Extract<Expr, {t: "lambda"}>, env: Env, ctx: CheckContext): Type {
  const n = envExtend(env);
  const ps: Type[] = [];
  for (const p of e.params) {
    checkBind(n, p.name);
    const pt = p.typ ?? uniFresh(env.uni);
    ps.push(pt);
    n.vars.set(p.name, pt);
    n.muts.add(p.name);
  }
  const innerEffs = rowOf();
  const rt = e.retTyp !== null ? uniRes(env.uni, e.retTyp) : null;
  const ret = rt?.tag === "tup"
    ? inferWith(e.body, rt, n, innerEffs, ctx)
    : infer(e.body, n, innerEffs, ctx);
  if (e.retTyp !== null) uniUnify(env.uni, e.retTyp, ret);
  const row = lambdaEffects(env.uni, e.retEffs, innerEffs, ps);
  const ft = tFun(ps, e.retTyp ?? ret, row);
  // The lambda's FunT rides the stamps side-table (the converter's
  // isDirectFn reads its effect row; the IR's func.typ copies it).
  (ctx.stamps[id] ??= {}).typ = ft;
  // Param binders classified here, after the body has unified — an
  // unannotated param used as a callee resolves to a FunT by now.
  for (let i = 0; i < e.params.length; i++) {
    const p = e.params[i];
    recordTok(ctx, "lambda", p.pos, p.name, ps[i]);
  }
  return ft;
}

// Each unannotated parameter starts with a fresh variable. Its original ID
// identifies uses even inside nested lambdas. A later unification can join
// several parameters, so compare their current roots when checking the let.
function checkLamWidths(ctx: CheckContext, lam: Extract<Expr, {t: "lambda"}>, ft: FunT): void {
  const touched = new Set<number>();
  for (let i = 0; i < lam.params.length; i++) {
    const t = ft.params[i];
    if (lam.params[i].typ === null && t.tag === "var" && ctx.numericVars.has(t.id))
      touched.add(uniFind(ctx.uni, t.id));
  }
  for (let i = 0; i < lam.params.length; i++) {
    const p = lam.params[i];
    if (p.typ !== null) continue;
    const t = uniRes(ctx.uni, ft.params[i]);
    // The body needs a fixed width even when a literal or equality
    // constraint, rather than arithmetic, supplied the numeric type.
    if ((t.tag === "prim" && (t.name === "int" || t.name === "float")) ||
        (t.tag === "var" && touched.has(t.id)))
      throw new TypeError_(`ambiguous numeric width — annotate the parameter (e.g. ${p.name}: i64)`);
  }
}

function inferLet(id: ExprID, e: Extract<Expr, {t: "let"}>, env: Env, effs: Effs, ctx: CheckContext): Type {
  checkBind(env, e.name);
  // Recursive binding: the name is in scope in its own value, so
  // `f :: fn(...){...}` can call itself.
  const declared = e.typ ?? uniFresh(env.uni);
  env.vars.set(e.name, declared);
  if (e.mut) env.muts.add(e.name);
  else env.muts.delete(e.name);
  const vt = inferValue(e.val, e.typ, env, effs, ctx);
  uniUnify(env.uni, declared, vt);
  const rt = uniRes(env.uni, declared);
  recordTok(ctx, "let", ctx.locs[id]?.start, e.name, declared);
  const lam = ctx.nodes[e.val];
  if (lam.t === "lambda" && vt.tag === "fun") {
    checkLamWidths(ctx, lam, vt);
    (ctx.stamps[e.val] ??= {}).typ = uniDeepRes(env.uni, vt) as FunT;
  }
  // Exclude the self-binding from the free-var context before
  // generalizing (otherwise its own vars read as free-in-env → no-op).
  env.vars.delete(e.name);
  // Mutable functions need one stored type so assignments constrain later reads.
  const generalize = e.typ === null && lam.t === "lambda" && !e.mut;
  env.vars.set(e.name, generalize ? uniGeneralize(env.uni, env, rt) : rt);
  return TUNIT;
}

function inferHandle(e: Extract<Expr, {t: "handle"}>, env: Env, effs: Effs, ctx: CheckContext): Type {
  const {nodes, effects} = ctx;
  const bodyEffs = rowOf();
  const bodyT = infer(e.body, env, bodyEffs, ctx);
  // Spine-gated resume typing: with no Return case and no perform on the
  // body's spine, every resumption runs the body to completion, so the
  // value k delivers is the body's completion — its boundary value, or a
  // nested case body's completion when the rest re-performs. Op cases
  // that reference k therefore also unify k's return with the body type;
  // a perform-spined body (or a Return case) keeps the looser boundary.
  const bodyCompletes = !e.cases.some(c => c.op === "Return") && !hasPerformOutsideLambdas(nodes, e.body);
  let resultT: Type | null = null;
  for (const c of e.cases) {
    const n = envExtend(env);
    let resumeArg: Type;
    if (c.op === "Return") {
      const p = c.params[0];
      checkBind(n, p.name);
      resumeArg = uniRes(env.uni, bodyT);
      n.vars.set(p.name, resumeArg);
      recordTok(ctx, "handle", p.pos, p.name, resumeArg);
    } else {
      const sig = effects.get(c.op);
      if (sig === undefined) throw new TypeError_(`Handler for unknown effect: ${c.op}`);
      resumeArg = sig.ret;
      for (let i = 0; i < c.params.length; i++) {
        const p = c.params[i];
        checkBind(n, p.name);
        const pt = sig.params[i] ?? TANY;
        n.vars.set(p.name, pt);
        recordTok(ctx, "handle", p.pos, p.name, pt);
      }
    }
    const resumeT = tFun([resumeArg], uniFresh(env.uni), rowOf(), {contCall: true});
    checkBind(n, c.resume);
    n.vars.set(c.resume, resumeT);
    // Case bodies run outside this handler (its perform's continuation
    // resumes past it), so their performed effects forward to the
    // ambient row — an op they perform unhandled must remain tracked
    // (a fresh set here would let effects escape untracked).
    const ct = infer(c.body, n, effs, ctx);
    if (resultT === null)
      resultT = ct;
    else
      uniUnify(env.uni, resultT, ct);
    uniUnify(env.uni, resumeT.ret, ct);
    if (bodyCompletes && caseReferencesK(nodes, c.resume, c.body))
      uniUnify(env.uni, resumeT.ret, uniRes(env.uni, bodyT));
  }
  for (const c of e.cases) bodyEffs.ops.delete(c.op);
  absorbEffs(effs, bodyEffs);
  return resultT ?? TUNIT;
}

function inferApp(id: ExprID, e: Extract<Expr, {t: "app"}>, env: Env, effs: Effs, ctx: CheckContext): Type {
  const fn = ctx.nodes[e.fn];
  if (fn.t === "sym" && (fn.v === OP_NOT || STAMPED_OPS.has(fn.v))) {
    const op = fn.v;
    const left = infer(e.args[0], env, effs, ctx);
    if (op === OP_NOT) {
      uniUnify(env.uni, left, TBOOL);
      return TBOOL;
    }
    // Unary negation shares the numeric rules and evaluates its operand once.
    const right = op === OP_NEG ? left : infer(e.args[1], env, effs, ctx);
    if (EQ_OPS.has(op)) {
      uniUnify(env.uni, left, right);
      stampEqWidth(env.uni, id, left, right, ctx.stamps);
      return TBOOL;
    }
    const widthType = arithmetic(ctx, left, right, op);
    stampComputeWidth(env.uni, id, widthType, ctx.stamps);
    if (op === OP_DIV) stampDivWidth(env.uni, id, widthType, ctx.stamps);
    return CMP_OPS.has(op) ? TBOOL : widthType;
  }

  const ft = infer(e.fn, env, effs, ctx);
  const fr = uniRes(env.uni, ft);
  const argTs = e.args.map((a, i) =>
    inferValue(a, fr.tag === "fun" ? fr.params[i] : undefined, env, effs, ctx));
  const ret = uniFresh(env.uni);
  if (fr.tag === "fun") {
    if (fr.params.length !== argTs.length)
      throw new TypeError_(`arity ${fr.params.length} ≠ ${argTs.length}`);
    for (let i = 0; i < argTs.length; i++) uniUnify(env.uni, fr.params[i], argTs[i]);
    uniUnify(env.uni, fr.ret, ret);
    // Resolve after argument unification so callback effects reach the caller.
    // Unbound row variables propagate too, preserving effect polymorphism.
    absorbEffs(effs, uniResRow(env.uni, fr.effs));
    return uniRes(env.uni, ret);
  }
  if (fr.tag === "any") return TANY;
  // Give an unknown callee a fresh row so its effects can propagate when
  // a later argument fixes its type.
  const rowVar = uniFreshEff(env.uni);
  const expected = tFun(argTs, ret, rowOf([], [rowVar]));
  // lambdaEffects uses the owner to distinguish parameters from recursive calls.
  if (ft.tag === "var") env.uni.forcedRows.set(rowVar.id, ft.id);
  try { uniUnify(env.uni, ft, expected); }
  catch (err) {
    if (err instanceof TypeError_ && fn.t === "sym")
      throw uniTypeMismatch(env.uni, ft, expected, fn.v);
    throw err;
  }
  // The unknown callee's row is a fresh variable — propagate it, so the
  // enclosing function's row carries "whatever this parameter performs".
  absorbEffs(effs, uniResRow(env.uni, expected.effs));
  return uniRes(env.uni, ret);
}

export type Checked = {
  env: Env,
  effects: Map<string, EffectSig>,
  uni: Unifier,
  lastType: Type,
  // Pre-defaulting num name ("int"/"float") when the last item's type was
  // an untyped num type — bare constants and builtin consts like PI. The
  // REPL displays it instead of lastType's defaulted width; every other
  // consumer sees the concrete lastType. Fresh per checkProgram call.
  lastNum: "int" | "float" | undefined,
  // Union of this call's items' top-level residual effect rows — performed
  // ops with no matching handler in their subtree (the checker's own
  // ops-minus-handled bookkeeping; lambdas defer their performs). exec
  // fails fast on entries that are neither builtin effects nor covered by
  // an interp override, instead of letting runTop throw mid-run after side
  // effects. Fresh per checkProgram call (not accumulated from acc).
  unhandled: Set<string>,
  // Value-identifier semantic tokens recorded during this call (kind
  // function/variable) — the LSP merges them with the parser's typeToks.
  semToks: TypeTok[],
  // Inferred type per node from this call — the LSP's per-node type source
  // (hover). Indexed by ExprID, parallel to Program.nodes (holes at nodes
  // infer never reached, e.g. operator-desugar callee syms).
  nodeTypes: (Type | undefined)[],
  // Per-node backend stamps from this call (stamps.ts NodeStamps), parallel
  // to Program.nodes — the CPS converter's stamp source (numKind/div/sus,
  // plus the lambdas' FunTs for the direct-style decision and func.typ).
  stamps: (NodeStamps | undefined)[],
};

// checkProgram: typecheck `prog`. `acc` is the previous result — the REPL
// passes it back to accumulate bindings across lines. `lastType` (the last
// item's type) is returned fully resolved; callers never call `res`.
export function checkProgram(
  prog: Program,
  acc?: Checked,
): Checked {
  const uni = acc?.uni ?? newUnifier();
  let env: Env;
  let effects: Map<string, EffectSig>;
  if (acc !== undefined) {
    env = acc.env;
    effects = acc.effects;
  } else {
    effects = new Map<string, EffectSig>(BUILTIN_TABLE.filter(b => b.kind === "effect").map(b => [b.name, b.sig]));
    env = newEnv(null, uni);
    for (const b of BUILTIN_TABLE) {
      if (b.kind !== "effect") {
        const bt = b.t;
        // Instantiated per use through copyScheme: the num prims in a
        // signature (the TFLOAT/TINT singletons) copy to fresh num types per
        // call site, so a call flexes its own copy without leaking the
        // width into the signature or other sites.
        env.vars.set(b.name, () =>
          uniCopyScheme(uni, typeof bt === "function" ? bt(uni) : bt, new Map(), new Map()));
      }
    }
  }

  const ctx: CheckContext = {
    nodes: prog.nodes, locs: prog.locs, uni, effects,
    numericVars: new Set(), bindingTypes: [], nodeTypes: [], stamps: [], semToks: [],
  };
  // Register all signatures before inferring expressions, including forward uses.
  for (const it of prog.items) {
    if (!("effect" in it)) continue;
    effects.set(it.effect, {...it.sig, params: it.sig.params.map(t => t ?? uniFresh(uni))});
  }

  let lastType: Type = TUNIT;
  // One shared sink for all items: infer only ever ADDS residuals to the
  // ambient row (handler matching happens in each handle's local bodyEffs
  // before forwarding), so a program-wide unhandled-op set falls out. The
  // row may carry unbound effect variables (propagated from polymorphic
  // callers); after checking, a variable that resolved to concrete ops
  // contributes those, and one that never resolved contributes nothing —
  // no constraint ever tied it to a perform.
  const row = rowOf();
  for (const it of prog.items)
    if ("e" in it) lastType = infer(it.e, env, row, ctx);
  const unhandled = uniResRow(uni, row).ops;

  // Num-type resolution: propagate op-linked widths to a fixpoint. Untyped
  // num types ("int"/"float") stay valid through checking — the REPL acc
  // keeps them so `x := 42; x` reads copy a fresh num type per use, and a
  // bare constant echoes as `42 : int` (Checked.lastNum). Backends lower
  // them to the defaults via widthOf (stamps, devirt) — the checker never
  // mutates them, so numKind stamping still reads lowered widths.
  // The REPL alone keeps the pre-lowering view (lastNum): a bare
  // constant's result type is an untyped num type (int/float), and a
  // builtin const like PI displays as its untyped float.
  const lastRes = uniRes(uni, lastType);
  const lastNum = lastRes.tag === "prim" && (lastRes.name === "int" || lastRes.name === "float")
    ? lastRes.name
    : undefined;
  uniResolveNums(uni);
  stampNumKinds(uni, ctx.nodeTypes, ctx.bindingTypes, ctx.stamps);
  stampSuspension(prog.nodes, uni, ctx.nodeTypes, ctx.stamps);

  return {env, effects, uni, lastType: uniDeepRes(uni, lastType), lastNum, unhandled, semToks: ctx.semToks, nodeTypes: ctx.nodeTypes, stamps: ctx.stamps};
}
