import {test, expect, describe} from "bun:test";
import {parseProgram} from "./parser.ts";
import {checkProgram} from "./types.ts";
import {prepare} from "./pipeline.ts";
import {showT} from "./type_display.ts";

// typeOf: the checker's resolved type for the program's last expression.
// prepare throws on any type error before reaching this, so a successful
// call is itself the "typechecks" assertion.
function typeOf(src: string): string {
  return showT(prepare(src).checked.lastType);
}

describe("effect rows check by subset, not equality", () => {
  test("a function with fewer effects checks against a parameter typed with more", () => {
    // Contravariant subsumption: the declared row is the context's upper
    // bound, not an exact match.
    expect(() => typeOf(`
      E :: effect(): i64;
      U :: effect(): i64;
      run :: fn (f): i64 ! { E, U } { f() };
      g :: fn(): i64 ! { E } { E!() };
      handle { run(g) } case E(n) => k { n } case U(n) => k { n }
    `)).not.toThrow();
  });

  test("a callee performing outside the parameter's row is rejected", () => {
    expect(() => typeOf(`
      E :: effect(): i64;
      U :: effect(): i64;
      run :: fn (f): i64 ! { E } { f() };
      g :: fn(): i64 ! { E, U } { E!(); U!() };
      handle { run(g) } case E(n) => k { n } case U(n) => k { n }
    `)).toThrow("effect mismatch: { E } ≠ { E, U }");
  });

  test("the empty row needs no special case: pure fn into an effectful context", () => {
    expect(() => typeOf(`
      E :: effect(): i64;
      f :: fn(): i64 ! { E } { if (true) { 1 } else { E!(); 2 } };
      g :: fn(): i64 ! { } { 7 };
      h :: fn(p: () -> i64 ! { E }): i64 { p() };
      handle { h(if (true) { f } else { g }) } case E(n) => k { n }
    `)).not.toThrow();
  });

  test("an effectful value against a ∅-typed context is a mismatch", () => {
    // Letting it through would let the value's performed effects vanish
    // from the ambient row — the branch join keeps the FIRST branch's row.
    expect(() => typeOf(`
      E :: effect(): i64;
      f :: if (true) { fn(): i64 ! { } { 1 } } else { fn(): i64 ! { E } { E!() } };
      handle { f() } case E(n) => k { n }
    `)).toThrow("effect mismatch: {  } ≠ { E }");
  });
});

test("numeric reads keep per-use widths on the checker stamps", () => {
  const prog = parseProgram("x :: 42; y: i32 = x; z: f64 = x; x");
  for (const node of prog.nodes) Object.freeze(node);
  const {stamps} = checkProgram(prog);
  const reads = prog.nodes.flatMap((e, id) => e.t === "sym" ? [stamps[id]] : []);
  expect(reads).toEqual([
    {numKind: "i32", adaptFrom: "i64"},
    {numKind: "f64", adaptFrom: "i64"},
    {numKind: "i64"},
  ]);
});

test("tuple expectations reach nested fields, call arguments and return values", () => {
  const {prog, checked} = prepare(`
    pair :: fn(p: [i64, i64]): [i64, i64] { [p.0, p.1] };
    x: [[i64, i64], [i64, i64]] = [[1, 2], pair([3, 4])];
  `);
  const shapes = prog.nodes.flatMap((e, id) => e.t === "arr" ? [checked.stamps[id]?.arrKind] : []);
  expect(shapes).toEqual(["tup", "tup", "tup", "tup"]);
});

test("checking a mismatched tuple return preserves the nested lambda annotation", () => {
  const prog = parseProgram("fn(): [i64, i64] { fn(): i64 { 1 } }");
  for (const node of prog.nodes) Object.freeze(node);
  expect(() => checkProgram(prog)).toThrow("Type mismatch");
});

describe("numeric widths of lambda parameters", () => {
  test("a nested lambda can constrain an outer parameter", () => {
    expect(() => typeOf("outer :: fn(x) { fn(y) { x + x } };")).toThrow("e.g. x: i64");
    expect(() => typeOf("outer :: fn(x) { fn(y) { y + y } };")).not.toThrow();
  });

  test("a later equality can join a parameter to a numeric operand", () => {
    expect(() => typeOf("f :: fn(a, b) { b + b; a == b };")).toThrow("e.g. a: i64");
  });
});
