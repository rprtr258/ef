export const KEYWORDS = new Set([
  "fn", "if", "else", "while", "handle", "case",
  "true", "false", "unit", "effect", "type",
]);
// Token character tables (shared with the playground's line tokenizer).
// `::` and `:=` are declaration operators (const / mutable), so they must lex
// as single tokens before `:`.
export const TWO = ["::", ":=", "==", "!=", "<=", ">=", "&&", "||", "=>"];
export const ONE = "()[]{},;<>+-*/!=:%.@";

// A source position: 1-indexed line and column.
export type Loc = { line: number, col: number };

// A half-open source extent: `start` inclusive, `end` exclusive (the last
// consumed token's end). Brackets a subexpression for the LSP's hover
// containment test; backends ignore it.
export type LocRange = { start: Loc, end: Loc };
// `end` is the exclusive end position (one past the token's last source
// char) — parser node extents for the LSP's subexpression hover stamp from it.
export type Tok = { v: string, pos: Loc, end: Loc };

// A failed parse: carries the 1-based extent of the offending token so the
// LSP anchors its diagnostic where the error happened (a plain Error would
// fall back to 0:0).
export class ParseError extends Error {
  constructor(msg: string, public pos: Loc, public end: Loc) { super(msg); }
}

export function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  // Indices where each line begins (line 1 at 0); lets us map a char index to
  // {line, col} without threading counters through the scanner.
  const lineStarts = [0];
  for (let k = 0; k < src.length; k++) if (src[k] === "\n") lineStarts.push(k + 1);
  const posAt = (i: number): Loc => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if ((lineStarts[mid] ?? 0) <= i) lo = mid; else hi = mid - 1; }
    return {line: lo + 1, col: i - lineStarts[lo] + 1};
  };
  // Number/identifier runs share the scan-slice-emit shape; only the run's
  // character class differs (digits allow '.' between them).
  const readRun = (rest: RegExp): void => {
    const start = i;
    let j = i;
    while (j < src.length && rest.test(src[j])) j++;
    toks.push({v: src.slice(start, j), pos: posAt(start), end: posAt(j)});
    i = j;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (" \t\n\r".includes(c)) {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\"") {
      const start = i;
      let j = i + 1;
      while (j < src.length && src[j] !== "\"") {
        if (src[j] === "\\") j++;
        j++;
      }
      toks.push({v: src.slice(start, j + 1), pos: posAt(start), end: posAt(j + 1)});
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO.includes(two)) {
      toks.push({v: two, pos: posAt(i), end: posAt(i + 2)});
      i += 2;
      continue;
    }
    if (ONE.includes(c)) {
      toks.push({v: c, pos: posAt(i), end: posAt(i + 1)});
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) { readRun(/[0-9.]/); continue; }
    if (/[A-Za-z_]/.test(c)) { readRun(/[A-Za-z0-9_]/); continue; }
    throw new ParseError("Bad char: " + c, posAt(i), posAt(i + 1));
  }
  return toks;
}
