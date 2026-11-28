// prims: the type-shape universe — the `Type` union and its shape types, the
// primitive type constants, and the shared shape constructors. A leaf module
// with no imports, so builtin_table.ts reads types and constructors at init
// time without a runtime dependency on the checker, and type_display.ts
// imports the shapes type-only (unify's unification failure rendering stays
// one-way over this leaf).

export type NumName = "u8" | "i32" | "i64" | "u32" | "u64" | "f32" | "f64" | "int" | "float";

export type Prim = { tag: "prim", name: NumName | "string" | "bool" | "unit" | "type" };
export type ArrT = { tag: "arr", elem: Type };
// Tuples: a fixed-arity record. `name` is null for unnamed fields (`[int, float]`)
// or a label for named fields (`[x: float, y: float]`). Names are structural only
// for field access; unification compares arity + positional types, not names.

export type TupField = { name: string | null, type: Type };

export type TupT = { tag: "tup", fields: TupField[] };
// Effect rows: performed op names plus possibly-unbound effect variables (a
// call to a callee whose row is still unresolved propagates that variable
// into the ambient row, so polymorphic callers stay effect-tracked), with a
// wholly-unbound row standing for row polymorphism. Effect variables unify
// by union-find (see frontend/unify.ts); two concrete rows check by subset — the
// second row (the value's) must be covered by the first row (the context's).
// This lets higher-order builtins be effect-polymorphic:
// `map : ((a) -> b ! e, [a]) -> [b] ! e` for a fresh `e`.

export type EffVar = { tag: "effvar", id: number };
// The effect row of a function type: performed op names (`ops`) plus
// possibly-unbound effect variables (`vars` — unknown effects riding along,
// e.g. from an unannotated HOF parameter). A wholly-unbound row — `map`'s
// `e` in `((a) -> b ! e, [a]) -> [b] ! e` above — is a row with empty `ops`
// and a single fresh variable in `vars`. Constructed via rowOf below — the
// builtin table and the parser build rows with no runtime dependency on the
// checker.

export type Effs = { ops: Set<string>, vars: Set<EffVar> };

export type FunT = { tag: "fun", params: Type[], ret: Type, effs: Effs,
  // Suspension markers discovered during checking — data, not constraints.
  // `contCall`: the FunT is a resume binder's type; invoking it re-enters
  // captured CPS machinery and can suspend (multi-shot). `anyTaint`: an
  // `any` unified into this position (unify is a no-op for `any`, so the
  // row alone cannot vouch for purity). Both force sites typed by this
  // FunT to stay suspending.
  contCall?: true,
  anyTaint?: true,
};
export type Var = { tag: "var", id: number };

export type AnyT = { tag: "any" };

export type Type = Prim | ArrT | TupT | FunT | Var | AnyT;

// "int" / "float" are the untyped numeric-literal types (produced only by
// num literals): `1` accepts any numeric context and defaults to i64, `1.5`
// any float context and defaults to f64. They are not writable in source.
export const INT_NAMES = new Set<NumName>(["u8", "i32", "i64", "u32", "u64"]);
export const FLOAT_NAMES = new Set<NumName>(["f32", "f64"]);
export const NUMERIC_NAMES = new Set<NumName>([...INT_NAMES, ...FLOAT_NAMES, "int", "float"]);

// The numeric width of a resolved type: concrete widths as-is, untyped
// int/float num types lowered to their defaults (int → i64, float → f64 —
// literal defaulting, not width conversion). This is THE backend lowering
// point: stamps.ts and the wasm devirtualizer read widths only through it,
// so untyped num types surviving the checker never leak into codegen;
// type_display.ts renders num types through it too. null for non-numeric
// types.
export function widthOf(t: Type): {w: NumName, concrete: boolean} | null {
  if (t.tag !== "prim") return null;
  const n = t.name as NumName;
  if (INT_NAMES.has(n) || FLOAT_NAMES.has(n)) return {w: n, concrete: true};
  if (n === "int") return {w: "i64", concrete: false};
  if (n === "float") return {w: "f64", concrete: false};
  return null;
}

// The declared signature of an effect (`Op :: effect(args): ret`): the
// parameter types the `Op!(...)` perform passes, the type the perform
// evaluates to (what `resume` injects), and optional display-only param
// names. Pure data over the shapes, so the builtin table and the parser
// hold sigs with no runtime dependency on the checker.
export type EffectSig = {
  params: (Type | null)[],
  ret: Type,
  // Display-only param names (LSP hover): parser sigs keep the source names,
  // builtin sigs name theirs. Rendered as `name: type` per position; absent
  // names render the bare type as before.
  names?: string[],
};

// The seven machine widths. Arithmetic between distinct widths is a type
// error; @as converts. u8 stores one byte (0..255, wrapping).
export const TU8: Prim = {tag: "prim", name: "u8"};
export const TI32: Prim = {tag: "prim", name: "i32"};
export const TI64: Prim = {tag: "prim", name: "i64"};
export const TU32: Prim = {tag: "prim", name: "u32"};
export const TU64: Prim = {tag: "prim", name: "u64"};
export const TF32: Prim = {tag: "prim", name: "f32"};
export const TF64: Prim = {tag: "prim", name: "f64"};
// Untyped numeric literals: `1` and `1.5` carry these until a concrete
// numeric context fixes them; unresolved they default to i64 / f64. Not
// writable in source — only the num literal rule produces them.
export const TINT: Prim = {tag: "prim", name: "int"};
export const TFLOAT: Prim = {tag: "prim", name: "float"};
export const TSTR: Prim = {tag: "prim", name: "string"};
export const TBOOL: Prim = {tag: "prim", name: "bool"};
export const TUNIT: Prim = {tag: "prim", name: "unit"};
// The type of type-parameters: annotation-only (alias definitions like
// `Pair :: fn(a: type, b: type): type {...}`). Nothing at term level
// produces it, so it never reaches the evaluator or the wasm backend.
export const TTYPE: Prim = {tag: "prim", name: "type"};
export const TANY: AnyT = {tag: "any"};

// The type-shape constructors the checker, the unifier, and the builtin
// table use — one definition here because prims is a leaf: a runtime import
// of these from unify.ts/types.ts into builtin_table.ts would tie table init
// to checker init, and those modules read each other's exports.
export function tArr(elem: Type): ArrT { return {tag: "arr", elem}; }
export function tFun(params: Type[], ret: Type, effs: Effs, marks?: {contCall?: true, anyTaint?: true}): FunT {
  const ft: FunT = {tag: "fun", params, ret, effs};
  if (marks?.contCall === true) ft.contCall = true;
  if (marks?.anyTaint === true) ft.anyTaint = true;
  return ft;
}
// A concrete effect row: performed op names (`ops`) plus possibly-unbound
// effect variables (`vars` — an unannotated HOF parameter's unknown effects
// riding along; see frontend/unify.ts's Effs). Here like tFun, so builtin_table.ts and
// parser.ts build rows with no runtime dependency on the checker.
export function rowOf(ops?: Iterable<string>, vars?: Iterable<EffVar>): Effs {
  return {ops: new Set(ops), vars: new Set(vars)};
}
export function tTup(fields: TupField[]): TupT { return {tag: "tup", fields}; }
