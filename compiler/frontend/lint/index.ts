// lint: run a sequence of lint passes over a parsed program and report issues.
import {parseProgram, type Program} from "../parser.ts";
import {checkProgram, Checked} from "../types.ts";
import lintUnusedArgs from "./unused_args.ts";
import lintDerivedAny from "./derived_any.ts";

// Add more passes to LINT_PASSES; an entry maps the rule name to its pass,
// and each pass's Issue payload is picked up from its generator's yield type,
// so a new pass is one entry here. Passes yield their findings without the
// rule name — index.ts owns it and tags every issue below.
// `lint` typechecks best-effort first: a type-aware pass sees
// per-node inferred types, but a program that fails to check still gets its
// AST-level passes run (the unused-arg rules deliberately cover unchecked
// inputs like shadowing/duplicate params).
const LINT_PASSES = {
  "unused-arg": lintUnusedArgs,
  "derived-any": lintDerivedAny,
};

type LintIssue = {
  [K in keyof typeof LINT_PASSES]: ReturnType<typeof LINT_PASSES[K]> extends Generator<infer Issue>
    ? {rule: K} & Issue
    : never;
}[keyof typeof LINT_PASSES];

// The passes over an already-prepared program: consumers holding prog and
// checked (the LSP's per-change diagnostics) lint without re-parsing.
export function lintProgram(prog: Program, checked: Checked | undefined): LintIssue[] {
  return Object.entries(LINT_PASSES).flatMap(([rule, pass]) =>
    // Object.entries widens the key to string; the cast restores the rule
    // literal — each entry's key and pass come from the same record.
    [...pass(prog, checked)].map((issue) => ({rule, ...issue}) as LintIssue));
}

// The canonical one-line message for an issue — the wording every frontend
// shows (cli's colored report, the LSP's diagnostics, the playground's
// problems panel). `red` styles the offending fragment; the CLI passes its
// styleText red, the other frontends the identity.
export function lintMessage(i: LintIssue, red: (s: string) => string = (s) => s): string {
  return i.rule === "unused-arg"
    ? `${i.who} has unused argument ${red(i.argname)}`
    : `${i.who} is inferred as ${red(i.ty)} (contains \`any\`); add an explicit annotation to silence`;
}

export default function(src: string): LintIssue[] {
  const prog = parseProgram(src);
  let checked: Checked | undefined;
  try {
    checked = checkProgram(prog);
  } catch { /* unchecked programs still get their AST passes */ }
  return lintProgram(prog, checked);
}
