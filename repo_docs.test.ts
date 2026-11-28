// repo_docs.test.ts — the machine-enforced half of "keep the layout docs in
// step" (AGENTS.md's working rule): every compiler source file is named in
// AGENTS.md's module map, every file AGENTS.md names exists, and every
// relative link in README.md/AGENTS.md resolves to a real file and heading
// anchor. Docs drift (a moved module, a renamed section) fails CI instead of
// waiting for a reader to trip over it.
import {existsSync, readdirSync, readFileSync, statSync} from "node:fs";
import {dirname, join, relative, resolve} from "node:path";
import {describe, expect, test} from "bun:test";

const ROOT = resolve(import.meta.dir);

// Every .ts file under a directory, skipping node_modules and build output.
function tsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === "dist" || e === ".git") continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (e.endsWith(".ts")) out.push(relative(ROOT, p));
  }
  return out;
}

describe("AGENTS.md module map", () => {
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  // Names mentioned anywhere in AGENTS.md (module list, architecture items,
  // tests list — all count as documented).
  const mentioned = new Set([...agents.matchAll(/[A-Za-z0-9_./-]+\.ts\b/g)]
    .map(m => m[0])
    .filter(p => !p.startsWith(".") && !p.includes("*"))); // drop glob tails (*.test.ts)
  const mentionedBasenames = new Set([...mentioned].map(p => p.split("/").pop()!));

  test("every compiler source file appears in the module map", () => {
    const files = tsFiles(join(ROOT, "compiler")).filter(f => !f.endsWith(".test.ts") && !f.startsWith("compiler/scripts"));
    const undocumented = files.filter(f => !mentionedBasenames.has(f.split("/").pop()!));
    expect(undocumented).toEqual([]);
  });

  test("every .ts file AGENTS.md names exists", () => {
    const onDisk = new Set(tsFiles(ROOT).map(f => f.split("/").pop()!));
    const missing = [...mentioned].filter(p => {
      const base = p.split("/").pop()!;
      // A bare basename is satisfied by any file of that name (mentions like
      // `cli.ts` name the compiler module); a path must resolve in the repo
      // or its node_modules (the eslint-rules package's own rule files).
      return onDisk.has(base) ? false
        : p.includes("/") ? !existsSync(join(ROOT, p)) && !existsSync(join(ROOT, "node_modules", p))
        : true;
    });
    expect(missing).toEqual([]);
  });
});

// GitHub-style anchor slugs for markdown headings: lowercase, strip
// punctuation (keeping word chars, hyphens, spaces), spaces → hyphens.
function headingSlugs(md: string): Set<string> {
  const slugs = new Set<string>();
  for (const m of md.matchAll(/^#{1,6} (.+)$/gm)) {
    slugs.add(m[1].toLowerCase()
      .replace(/[^\p{L}\p{N} -]/gu, "")
      .replace(/ /g, "-"));
  }
  return slugs;
}

describe("README/AGENTS relative links", () => {
  for (const doc of ["README.md", "AGENTS.md"]) {
    test(`${doc}: every relative link resolves to a file and anchor`, () => {
      const md = readFileSync(join(ROOT, doc), "utf8");
      const broken: string[] = [];
      for (const m of md.matchAll(/\]\(([^)#\s]+)(#[^)\s]*)?\)/g)) {
        const path = m[1], hash = m[2] as string | undefined; // optional group: absent at runtime
        if (/^[a-z]+:\/\//.test(path)) continue; // external URL
        const target = resolve(dirname(join(ROOT, doc)), path);
        if (!existsSync(target)) {
          broken.push(`${path} (no file)`);
          continue;
        }
        if (hash !== undefined && statSync(target).isFile() && target.endsWith(".md")) {
          const anchor = hash.slice(1);
          if (!headingSlugs(readFileSync(target, "utf8")).has(anchor))
            broken.push(`${path}${hash} (no anchor)`);
        }
      }
      expect(broken).toEqual([]);
    });
  }
});
