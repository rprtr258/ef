import binaryen from "binaryen";

class WasmError extends Error {}
export {WasmError};

// WasmGC types: one rec group of 13 struct/array shapes. binaryen types
// are process-global interned ids, so they build once and are reused by every
// compiled module. HT[i] = bare heap type (the immediate GC instruction
// builders take); RF[i] = (ref null $i) (params, fields, ref.null);
// RN[i] = (ref $i) (non-null casts). $STR packs UTF-8 bytes over an i32
// element type — the 8-bit packed width; loads are get_u (unsigned, 0..255).
// Shapes 0–6 are the base plane ($F64 is the f64-backed number box); 7–11
// are the per-width number boxes; 12 is $TUP.
export const _T: {
  HT: binaryen.HeapType[],
  RF: binaryen.Type[],
  RN: binaryen.Type[],
} = (() => {
  const tb = new binaryen.TypeBuilder(22);
  tb.createRecGroup(0, 22);
  const fld = (ty: binaryen.Type, mutable: boolean) => ({type: ty, packedType: binaryen.notPacked, mutable});
  tb.setStructType(0, [fld(binaryen.f64, false)]);                       // 0 $F64 (f64 plane)
  tb.setArrayType(1, binaryen.anyref, binaryen.notPacked, true);         // 1 $ELEMS
  tb.setArrayType(2, binaryen.i32, binaryen.i8, true);                   // 2 $STR (UTF-8 bytes)
  tb.setStructType(3, [                                                  // 3 $ARR — the slice
    // fat pointer {data, off, len}: immutable fields, views (sub) share the
    // backing; only the backing's elements mutate.
    fld(tb.getTempRefType(tb.getTempHeapType(1), true), false),
    fld(binaryen.i32, false),
    fld(binaryen.i32, false),
  ]);
  tb.setStructType(4, [                                                  // 4 $FRAME
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(1), true), true),
  ]);
  tb.setStructType(5, [                                                  // 5 $K
    fld(binaryen.i31ref, true), fld(binaryen.anyref, true),
    fld(binaryen.anyref, true),
    fld(tb.getTempRefType(tb.getTempHeapType(5), true), true),
  ]);
  tb.setStructType(6, [                                                  // 6 $CLO
    fld(binaryen.i31ref, false),
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), false),
    fld(binaryen.i31ref, false),
    // direct flag (i31 1/0): 1 = the entry has the direct ABI ((frame) ->
    // anyref); 0 = T_KABI (CPS closures, builtin trampolines, resume
    // binders). Call sites of unknown callee kind check this at runtime —
    // static type knowledge is only a hint, never a bypass (a pure-typed
    // slot can hold a resume binder or an any-smuggled closure).
    fld(binaryen.i31ref, false),
    // Numeric entry (unboxed direct ABI): numfn = the numeric entry's
    // funcref TABLE index + 1 (0 = no entry), numsig = its SIGS type index.
    // Generic direct-arm call sites compare numsig against their own
    // stamp-derived signature and call_indirect the entry on match; any
    // other closure (no entry, or a differently-shaped one) fails the tag
    // check and takes the boxed path.
    fld(binaryen.i31ref, false),
    fld(binaryen.i31ref, false),
  ]);
  tb.setStructType(7, [fld(binaryen.i32, false)]);                       // 7 $I32
  tb.setStructType(8, [fld(binaryen.i32, false)]);                       // 8 $U32
  tb.setStructType(9, [fld(binaryen.i64, false)]);                       // 9 $I64
  tb.setStructType(10, [fld(binaryen.i64, false)]);                      // 10 $U64
  tb.setStructType(11, [fld(binaryen.f32, false)]);                      // 11 $F32
  tb.setStructType(12, [fld(tb.getTempRefType(tb.getTempHeapType(1), true), false)]); // 12 $TUP
  tb.setStructType(13, [
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(17), true), true),
  ]);
  tb.setStructType(14, [
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(18), true), true),
  ]);
  tb.setStructType(15, [
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(19), true), true),
  ]);
  tb.setStructType(16, [
    fld(tb.getTempRefType(tb.getTempHeapType(4), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(20), true), true),
  ]);
  tb.setArrayType(17, binaryen.i32, binaryen.notPacked, true);
  tb.setArrayType(18, binaryen.i64, binaryen.notPacked, true);
  tb.setArrayType(19, binaryen.f32, binaryen.notPacked, true);
  tb.setArrayType(20, binaryen.f64, binaryen.notPacked, true);
  tb.setStructType(21, [                                                 // 21 $HDLCTX
    // Handler boundary entry — the paper's effect-continuation stack cell.
    // Lives only in the hctx global (never in K-cell next chains): tag is
    // always K_HDL; tab = the case table; hframe = the invocation's frame;
    // outer = the enclosing boundary (null at top level); kret = the Return
    // delivery target (the handle's own continuation, or the resumer's k2
    // on a fresh resume entry).
    fld(binaryen.i31ref, true),
    fld(binaryen.anyref, true),
    fld(binaryen.anyref, true),
    fld(tb.getTempRefType(tb.getTempHeapType(21), true), true),
    fld(tb.getTempRefType(tb.getTempHeapType(5), true), true),
  ]);
  const HT = tb.buildAndDispose();
  return {
    HT,
    RF: HT.map(h => binaryen.getTypeFromHeapType(h, true)),
    RN: HT.map(h => binaryen.getTypeFromHeapType(h, false)),
  };
})();

// One operand-stack value reference the emitters pass around: a
// materializable anyref source consumed at its use site.
export type ValueRef =
  | {k: "g", gi: number}   // static anyref global
  | {k: "bool", v: 0 | 1}  // i31 bool
  | {k: "local", l: number}   // anyref local (single-use)
  | {k: "slot", i: number}    // frame slot i of local 0's frame
  | {k: "raw", l: number, w: string}; // a numeric entry's param local (the
                              // raw width value; consumers box or use it
                              // directly — never an anyref)

// Initializer descriptor of one static global: the data buildModule
// turns into a GC constant expression. Statics are immutable, so
// instantiation itself builds the value — no runtime fill.
export type StaticDesc =
  | {t: "null"}                       // unit
  | {t: "i31", v: number}             // true/false
  | {t: "num", w: string, v: number, big?: bigint} // number box: w = the
                                      // value's width (per-width const form;
                                      // big carries the exact lexeme for
                                      // i64/u64, which exceed f64 precision)
  | {t: "str", s: string}             // $STR code-unit array
  | {t: "clo", fni: number, fsize: number, direct?: 1} // builtin $CLO (direct
                                      // is unset: builtin trampolines are T_KABI)
  | {t: "elems", ws: number[]}        // handler case table ($ELEMS i31s)
  | {t: "kret", fni: number}          // terminal K_RET cell {0, fni, null, null}
  | {t: "kbnd"};                      // the handler-boundary sentinel {2, null, null, null}

// Phase 1 — discovery: effect-op interning (AST ops), handler-presence and
// literal collection over the CPS IR. Written once; read by every later
// phase and by emission.
export type Discovery = {
  // Literal presence maps (keys only; static layout resolves the global
  // indices into Layout.numStatics/strStatics).
  // "width:lexeme" → width — number literals with their stamped width (the
  // f64 0.1 and the f32 0.1 are distinct statics; i64/u64 keys carry the
  // raw source lexeme — a JS number loses bits beyond 2^53).
  numLits: Map<string, string>,
  // String literals + field names (field-access failure messages).
  strLits: Set<string>,
  // True iff the IR contains any `handle` node. K_HDL cells are pushed
  // only by handle emission, so a handle-free program's k chains hold
  // K_RET cells only and emitDispatch can skip the handler
  // case-table scan.
  hasHandle: boolean,
  // Effect op table: builtin ops pre-seeded (analysis.ts EFFECT_OPS,
  // builtins.ts table order); the program's performed/handled ops intern in
  // first-appearance AST order (insertion order = the op table order).
  // Returned to the host by compileWithOps as [...effOpIds.keys()].
  effOpIds: Map<string, number>,
};

// Phase 2 — module-level optimization facts (OPT_PASSES at the bottom of
// wasm_pipeline.ts). Ordered passes over the program; each records facts the
// emitters consume, and the IndexRegistrar assigns every defined function's
// funcref index at its definition site (starting after the live imports).
export type Opt = {
  // Builtins referenced as VALUES (analysis.ts builtinValueUses —
  // treeShakeBuiltins): $CLO pool closures are emitted only for these;
  // call-only builtins are called directly via builtinFnIdx instead, and
  // operator trampolines exist only when the operator is value-referenced.
  valueBuiltins: Set<string>,
  // Builtins the program references at all (values + call sites,
  // shadowing-correct): layoutStatics/emitBuiltins emit only these.
  usedBuiltins: Set<string>,
  // The checker's stamps table (Checked.stamps), threaded for
  // treeShakeBuiltins' numKind lookups.
  numKinds?: readonly ({numKind?: string} | undefined)[],
  // Live host imports (dropDeadHostImports) — a subset of HOST_IMPORTS in
  // original order — and each name's funcref index. Defined functions
  // register through the IndexRegistrar (wasm_types.ts), each at its
  // definition site; see the Phase 3 block for the order.
  liveImports: string[],
  impIdx: Map<string, number>,
};

// The single writer of funcref index state: register() stamps the fn's
// funcref index + section/table signature and records the sig for sigOf's
// eager call-site resolution (funcRefTypes). Every registration must land
// at the fn's push position — the funcref table maps slot i to the i-th
// function of the module.
export type IndexRegistrar = {
  next: number,
  slots: Map<string, number>,
  funcRefTypes: Map<number, number>,
};

// Phase 4 — static layout: immutable anyref globals with constant
// initializers — deduped number literals, PI, string literals, true/false
// i31s, unit, one $CLO per surviving builtin, and per-handle case tables
// ($ELEMS of flat [opid, fnIdx, fsize, nparams] i31 quadruples). Every
// static allocates one global index; buildModule turns its descriptor into
// the initializer.
export type Layout = {
  statics: StaticDesc[],
  // Unit/bool statics (unit = the global's initial ref.null any).
  unitRef: ValueRef,
  trueRef: ValueRef,
  falseRef: ValueRef,
  // PI constant global (only when the program references PI).
  piG: number,
  numStatics: Map<string, number>,   // "width:value" literal key → static global idx
  strStatics: Map<string, number>,   // literal value → static global idx
  cloOffsets: Map<string, number>,   // builtin name → static $CLO global idx
  hdlTableOff: Map<number, number>,  // handle plan index → case-table static global idx
  // Terminal K_RET cell (direct-fn dcall fallbacks chain here; its fragment
  // returns the param the dispatcher delivered).
  terminalCellG: number,
  // Handler-boundary sentinel (immutable K_BND cell) and the mutable
  // hctx global (the innermost $HDLCTX entry; null at top level). The
  // sentinel's global index comes after every static; hctx after it.
  bndG: number,
  ctxG: number,
};
