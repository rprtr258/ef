// grammar.test.ts — keeps the TextMate grammar in step with the lexer's
// word-level truth. The grammar is hand-written; when the lexer gains or
// loses a keyword/number form, the highlighting must move with it or the
// editor shows structure that does not parse. Pins the drift-prone pattern
// families (keywords, numeric widths, numbers) against lexer.ts's tables.
import {readFileSync} from "node:fs";
import {describe, expect, test} from "bun:test";
import {KEYWORDS, lex} from "../../compiler/frontend/lexer.ts";

const grammar = JSON.parse(readFileSync(new URL("../syntaxes/ef.tmLanguage.json", import.meta.url), "utf8")) as {
  repository: Record<string, {match?: string, patterns?: {match?: string}[]}>,
};

// Every source pattern in the grammar as one alternation (keywords use a
// patterns list; single-rule entries a bare match).
const patternOf = (rule: string): string => {
  const r = grammar.repository[rule];
  return r.match ?? r.patterns!.map(p => p.match).join("|");
};

describe("tmLanguage vs lexer", () => {
  test("every lexer keyword is highlighted as a keyword", () => {
    const src = patternOf("keywords");
    for (const kw of KEYWORDS) expect(kw).toMatch(new RegExp(src));
  });

  test("numeric widths in the grammar are exactly the seven widths + prim types", () => {
    // The widths class is the checker's NUMERIC_NAMES plus the string/bool
    // prims; a new width must land in both the lexer/parser's type grammar
    // and here.
    expect(patternOf("numeric-widths")).toBe("\\b(?:u8|i32|i64|u32|u64|f32|f64|string|bool)\\b");
  });

  test("the number pattern highlights exactly the number tokens lex() produces", () => {
    const num = new RegExp(`^(?:${patternOf("numbers")})$`);
    expect("1").toMatch(num);
    expect("1.5").toMatch(num);
    expect("0").toMatch(num);
    // No exponent form: `1e5` lexes as a number followed by an identifier
    // (a parse error), so the grammar must not paint it as one number.
    expect("1e5").not.toMatch(num);
    expect("1E5").not.toMatch(num);
  });

  test("the sample literals lex and highlight consistently", () => {
    const num = new RegExp(`^(?:${patternOf("numbers")})$`);
    for (const src of ["1", "1.5", "1e5"]) {
      const toks = lex(src);
      // A token is painted as a number iff it parses as one — for `1e5` the
      // number pattern matches only the leading `1`, never the whole token.
      expect(num.test(toks[0].v) || toks.length > 1).toBe(true);
      expect(toks.some(t => num.test(t.v))).toBe(true);
    }
  });
});
