// analysis.ts — frontend passes shared by the wasm backend and the
// interpreter. The static checks below pin builtin_table.ts's internal
// consistency (sig shapes, arities, op order) and its agreement with the
// runtime impls in builtins.ts; the behavior tests pin the binding order
// the wasm tree-shake relies on.
import {describe, expect, test} from "bun:test";
import {parseProgram} from "./parser.ts";
import {globalEnv, IMPL_KEYS} from "../builtins.ts";
import {builtinParamNames} from "../builtin_table.ts";
import {NATIVE_IMPLS} from "../backend/interpreter/eval.ts";
import {BUILTIN_TABLE} from "../builtin_table.ts";
import {newUnifier} from "./unify.ts";
import {BUILTINS, EFFECT_OPS, NATIVE_BUILTINS, classifyBuiltinRefs, collectEffectOps} from "./analysis.ts";
import {OP_NEG} from "../ops.ts";

const refs = (src: string) => classifyBuiltinRefs(parseProgram(src)).refs;
const vals = (src: string) => classifyBuiltinRefs(parseProgram(src)).values;
const ops = (src: string) => collectEffectOps(parseProgram(src)).ops;
const anyOp = (src: string) => collectEffectOps(parseProgram(src)).hasPerform;

describe("builtin_table (static checks)", () => {
  test("EFFECT_OPS is pinned in op-table order (opids 0..n-1 before program ops)", () => {
    expect(EFFECT_OPS).toEqual(["Read", "Write", "Println", "Out", "Exit", "Wait", "Random"]);
  });

  test("BUILTINS names == globalEnv bindings (operators + non-effect, non-native builtins)", () => {
    // CPS natives' impls live in the interpreter (eval.ts's NATIVE_IMPLS),
    // seeded per exec — globalEnv binds only builtins.ts's impl rows.
    const surface = new Set(BUILTINS.filter(b => !NATIVE_BUILTINS.has(b.name)).map(b => b.name));
    const env = new Set(globalEnv().vars.keys());
    expect([...surface].sort()).toEqual([...env].sort());
  });

  test("BUILTINS arities spot checks (operator rows included)", () => {
    const arity = (name: string) => BUILTINS.find(b => b.name === name)?.params;
    expect(arity("args")).toBe(0);
    expect(arity("PI")).toBe(0);
    expect(arity(OP_NEG)).toBe(1);
    expect(arity("range")).toBe(3);
    expect(arity("map")).toBe(2);
  });

  test("every effect row declares a concrete sig (params annotated, ret typed)", () => {
    for (const d of BUILTIN_TABLE) {
      if (d.kind !== "effect") continue;
      // Parser sigs may leave parameters unannotated; builtin sigs must not.
      expect(d.sig.params.every(p => p !== null)).toBe(true);
      expect(d.sig.ret.tag).not.toBe("var");
    }
  });

  test("every fn/native row's params matches its checker sig arity", () => {
    const uni = newUnifier();
    for (const d of BUILTIN_TABLE) {
      if (d.kind !== "fn" && d.kind !== "native") continue;
      const t = typeof d.t === "function" ? d.t(uni) : d.t;
      if (t.tag !== "fun") throw new Error(`builtin ${d.name}: sig must be a fun type`);
      expect(d.params).toBe(t.params.length);
    }
  });

  test("pnames match the declared arity when present", () => {
    for (const d of BUILTIN_TABLE) {
      if (d.kind === "effect" || d.kind === "value" || d.pnames === undefined) continue;
      expect(d.pnames.length).toBe(d.params);
    }
  });

  test("impl keys and table rows cover each other per kind (no orphaned impls)", () => {
    // builtins.ts's `builtins` derivation throws at module init on a table
    // row with no impl row; this audit pins the orphaned direction — an
    // impl row whose key matches no table row is silently dead there — and
    // re-checks coverage as a test-level backstop. The CPS natives' impls
    // live in eval.ts and audit by the same rule against NATIVE_IMPLS.
    for (const kind of ["fn", "value", "effect"] as const) {
      const tableNames = BUILTIN_TABLE.filter(d => d.kind === kind).map(d => d.name).sort();
      expect([...IMPL_KEYS[kind]].sort()).toEqual(tableNames);
    }
    const nativeNames = BUILTIN_TABLE.filter(d => d.kind === "native").map(d => d.name).sort();
    expect(Object.keys(NATIVE_IMPLS).sort()).toEqual(nativeNames);
  });
});

describe("builtinRefs (tree-shake pass)", () => {
  test("references in call position and as arguments", () => {
    expect(refs("len(map(fn(x) { x }, [1]))")).toEqual(new Set(["len", "map"]));
  });

  test("shadowing at top level keeps the builtin unreferenced", () => {
    expect(refs("char :: fn(x: i64): i64 { x }; char(97)")).toEqual(new Set());
  });

  test("self-recursive const reads its own binding, not the builtin", () => {
    expect(refs("len :: len;")).toEqual(new Set());
  });

  test("block-scoped shadowing (nested lambda bodies as blocks)", () => {
    expect(refs("fn() { len :: 1; len }")).toEqual(new Set());
    expect(refs("f :: fn() { len :: 1; len }; len([1])"))
      .toEqual(new Set(["len"])); // only the outer use reaches the builtin
  });

  test("lambda params shadow", () => {
    expect(refs("fn(len: i64): i64 { len }")).toEqual(new Set());
  });

  test("handler case params and resume binder shadow", () => {
    // The case param `len` shadows the builtin inside the case body; the
    // handle body's `len([1])` is a genuine builtin reference.
    expect(refs("Foo :: effect(n: i64): i64; handle { Foo!(len([1])) } case Foo(len) => k { len }"))
      .toEqual(new Set(["len"]));
    expect(refs("Foo :: effect(n: i64): i64; handle { Foo!(1) } case Foo(len) => k { len }"))
      .toEqual(new Set());
  });

  test("builtins inside never-called lambdas still count (no user-code DCE)", () => {
    expect(refs("fn() { sqrt(2) }")).toEqual(new Set(["sqrt"]));
  });
});

describe("classifyBuiltinRefs (pool-closure / operator-trampoline split)", () => {
  test("only unstamped operators need dynamic dispatch", () => {
    const prog = parseProgram("1 + 2");
    const stamps = prog.nodes.map(e => e.t === "app" ? {numKind: "i64"} : undefined);
    expect(classifyBuiltinRefs(prog, stamps)).toEqual({refs: new Set(["+"]), values: new Set()});
    expect(classifyBuiltinRefs(prog).values).toEqual(new Set(["+"]));
  });

  test("callee position is a call site, not a value use", () => {
    expect(vals("len(map(fn(x) { x }, [1]))")).toEqual(new Set());
  });

  test("argument and binding positions are value uses", () => {
    expect(vals("map(len, [[1]]); f :: concat;"))
      .toEqual(new Set(["len", "concat"]));
  });

  test("both positions mark value use", () => {
    expect(vals("map(map, [[1]])")).toEqual(new Set(["map"]));
  });

  test("shadowing keeps the builtin out (mirrors builtinRefs)", () => {
    expect(vals("len :: 1; len")).toEqual(new Set());
    expect(vals("len :: len;")).toEqual(new Set());
    expect(vals("fn(len: i64): i64 { len }")).toEqual(new Set());
  });

  test("value use inside a non-callee child still counts", () => {
    // A bare builtin sym inside a lambda body is a value reference, even
    // when the lambda itself is a call argument; a builtin in the inner
    // app's callee position would not be.
    expect(vals("map(fn(xs) { len }, [[1]])")).toEqual(new Set(["len"]));
  });
});

describe("collectEffectOps (op discovery)", () => {
  test("performed ops in first-appearance order, builtin names included", () => {
    expect(ops("A :: effect(): i64; B :: effect(): i64; A!(); B!(); A!()")).toEqual(["A", "B"]);
    expect(ops("Println!(1)")).toEqual(["Println"]);
  });

  test("a handler's case ops intern before ops in its body", () => {
    expect(ops("A :: effect(): i64; B :: effect(): i64; handle { A!() } case B() => k { 1 }"))
      .toEqual(["B", "A"]);
  });

  test("Return is a pseudo-case, never an op", () => {
    expect(ops("A :: effect(): i64; handle { 7 } case Return(v) => k { v }")).toEqual([]);
  });

  test("ops inside nested lambdas/blocks/conditions are found", () => {
    expect(ops("A :: effect(): i64; fn() { if (true) { while (false) { A!() } } }"))
      .toEqual(["A"]);
  });
});

describe("hasPerform (import liveness)", () => {
  test("handler without performs is perform-free", () => {
    expect(anyOp("A :: effect(): i64; handle { 1 } case A() => k { 2 }")).toBe(false);
  });

  test("a perform anywhere (lambda body, call argument, condition) counts", () => {
    expect(anyOp("A :: effect(): i64; fn() { A!() }")).toBe(true);
    expect(anyOp("A :: effect(): i64; len([A!()])")).toBe(true);
    expect(anyOp("A :: effect(): i64; if (A!() == 1) { 2 } else { 3 }")).toBe(true);
    expect(anyOp("A :: effect(): i64; handle { 1 } case A() => k { 2 } case Return(v) => k { v }"))
      .toBe(false);
  });
});

describe("builtinParamNames (LSP hover text)", () => {
  for (const [name, expected] of [
    ["sub", ["xs", "from", "to"]],
    ["map", ["f", "xs"]],
    ["Read", undefined], // effect entries carry sigs, not pnames
    ["+", undefined], // operators live in env.ts, not the builtin table
  ] as [string, string[] | undefined][]) {
    test(`${name} -> ${expected === undefined ? "undefined" : expected.join(", ")}`, () => {
      expect(builtinParamNames(name)).toEqual(expected);
    });
  }
});
