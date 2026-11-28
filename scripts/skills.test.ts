// Checks each skill: the form of its header, and that every step has a proof.
// The header is the first line under its title after
// the frontmatter: > _<borrowed line>: <the rule>._ with text on both sides.
// Whether the line states the rule well is the reviewer's call, not this test's.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const form = /^> _[^ :][^:]*: [^ ].*\._$/;

// The first non-blank line after the first "# " title, outside the frontmatter.
export function headerLine(text: string): string | undefined {
  const lines = text.split("\n");
  let i = 0;
  if (lines[0] === "---") {
    i = lines.indexOf("---", 1) + 1;
    if (i === 0) return undefined;
  }
  let titled = false;
  for (; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (!titled) {
      if (l.startsWith("# ")) titled = true;
      continue;
    }
    if (l.trim() !== "") return l;
  }
  return undefined;
}

function skillFiles(): string[] {
  const out: string[] = [];
  for (const p of readdirSync(join(root, "plugins"))) {
    const skills = join(root, "plugins", p, "skills");
    if (!existsSync(skills)) continue;
    for (const s of readdirSync(skills)) {
      const f = join(skills, s, "SKILL.md");
      if (existsSync(f)) out.push(f);
    }
  }
  return out;
}

test("every skill header has the borrowed-line form", () => {
  const files = skillFiles();
  assert.ok(files.length > 0, "found no skills");
  const bad = files.flatMap((f) => {
    const line = headerLine(readFileSync(f, "utf8"));
    return line !== undefined && form.test(line) ? [] : [
      `${
        relative(root, f)
      }: the line under the title is not '> _<borrowed line>: <the rule>._': ${
        line ?? "<none>"
      }`,
    ];
  });
  assert.deepEqual(bad, []);
});

// A small seeded generator, so a failing case can be replayed.
function* lcg(seed: number): Generator<number> {
  let s = seed;
  for (;;) yield (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

test("headerLine finds the line after the title, whatever surrounds it", () => {
  const rand = lcg(2026);
  const pick = <T>(xs: T[]): T =>
    xs[Math.floor(rand.next().value * xs.length)]!;
  const words = ["a", "# b", "---", "> _c: d._", "", "  ", "e: f", "#g"];
  for (let i = 0; i < 500; i++) {
    const fm = Array.from(
      { length: Math.floor(rand.next().value * 4) },
      () => pick(words.filter((w) => w !== "---")),
    );
    const blanks = Array.from(
      { length: Math.floor(rand.next().value * 3) },
      () => pick(["", "  "]),
    );
    const body = pick(["> _x: y._", "text", "# also a title"]);
    const tail = Array.from({ length: 3 }, () => pick(words));
    const lines = ["---", ...fm, "---", "# Title", ...blanks, body, ...tail];
    assert.equal(headerLine(lines.join("\n")), body, JSON.stringify(lines));
  }
});

test("the header form accepts and refuses the right lines", () => {
  const ok = (t: string) => form.test(headerLine(t) ?? "");
  assert.ok(
    ok("---\nname: x\n---\n\n# X\n\n> _There can be only one: one screen._\n"),
  );
  assert.ok(!ok("# X\n\n> _No colon here._\n"), "no colon");
  assert.ok(!ok("# X\n\n> _Line: rule_\n"), "no full stop");
  assert.ok(!ok("# X\n\n> _: rule._\n"), "empty borrowed line");
  assert.ok(!ok("# X\n\nPlain text: rule.\n"), "not a quote");
  assert.ok(
    !ok("---\n# Fake\n> _a: b._\n---\n# X\n\ntext\n"),
    "title inside frontmatter",
  );
  assert.equal(headerLine("# X\n"), undefined);
});

// A step's name: its skill, a slash, and its bold heading in kebab case.
// "Find the base" in distill is distill/find-the-base.
export function stepSlug(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(
    /^-|-$/g,
    "",
  );
}

// The names of a skill's numbered steps, from lines like "1. **Find the base**".
export function stepNames(skill: string, text: string): string[] {
  return [...text.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((m) =>
    `${skill}/${stepSlug(m[1]!)}`
  );
}

// The steps a proof names: a "proves: [a, b]" line in a case.yaml, or
// "// proves: a, b" lines in a test script.
export function provesOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^proves: \[(.*)\]\s*$/gm)) {
    out.push(...m[1]!.split(","));
  }
  for (const m of text.matchAll(/^\/\/ proves: (.+)$/gm)) {
    out.push(...m[1]!.split(","));
  }
  return out.map((s) => s.trim()).filter((s) => s !== "");
}

// Every eval case.yaml and every repo test script, with the steps each names.
function proofs(): { file: string; proves: string[] }[] {
  const out: { file: string; proves: string[] }[] = [];
  const read = (f: string) =>
    out.push({
      file: relative(root, f),
      proves: provesOf(readFileSync(f, "utf8")),
    });
  for (const p of readdirSync(join(root, "plugins"))) {
    const evals = join(root, "plugins", p, "evals");
    if (!existsSync(evals)) continue;
    for (const s of readdirSync(evals)) {
      if (!statSync(join(evals, s)).isDirectory()) continue;
      for (const c of readdirSync(join(evals, s))) {
        const f = join(evals, s, c, "case.yaml");
        if (existsSync(f)) read(f);
      }
    }
  }
  for (const f of readdirSync(join(root, "scripts"))) {
    if (f.endsWith(".test.ts")) read(join(root, "scripts", f));
  }
  return out;
}

// Both directions: a step no proof names, and a name no step has.
export function proofGaps(
  steps: string[],
  found: { file: string; proves: string[] }[],
): string[] {
  const named = new Set(found.flatMap((p) => p.proves));
  const real = new Set(steps);
  return [
    ...steps.filter((s) => !named.has(s)).map((s) => `${s} has no proof`),
    ...found.flatMap((p) =>
      p.proves.filter((s) => !real.has(s)).map((s) => {
        const skill = s.includes("/") ? s.split("/")[0] : "<no skill>";
        return `${p.file}: no ${skill} step is named ${
          s.split("/").slice(1).join("/") || s
        }`;
      })
    ),
  ];
}

test("every skill step has a proof, and every proof names a real step", () => {
  const steps = skillFiles().flatMap((f) =>
    stepNames(basename(dirname(f)), readFileSync(f, "utf8"))
  );
  assert.ok(steps.length > 0, "found no skill steps");
  assert.deepEqual(proofGaps(steps, proofs()), []);
});

test("stepSlug turns a bold heading into kebab case", () => {
  assert.equal(stepSlug("Find the base"), "find-the-base");
  assert.equal(stepSlug("Park it"), "park-it");
  assert.equal(stepSlug("Hand over!"), "hand-over");
  assert.equal(
    stepSlug("  Read: the whole note, twice  "),
    "read-the-whole-note-twice",
  );
  assert.equal(stepSlug("Step 2's `git` call"), "step-2-s-git-call");
});

test("stepNames reads only numbered bold steps", () => {
  const text =
    "1. **Find the base**: x\n   2. **Indented**\n- **Bullet**\n10. **Ten**\n";
  assert.deepEqual(stepNames("d", text), ["d/find-the-base", "d/ten"]);
});

test("provesOf reads a case.yaml list and script header lines", () => {
  assert.deepEqual(provesOf("name: x\nproves: [d/a, d/b]\n"), ["d/a", "d/b"]);
  assert.deepEqual(provesOf("// proves: d/a\n// proves: d/b, d/c\nx"), [
    "d/a",
    "d/b",
    "d/c",
  ]);
  assert.deepEqual(
    provesOf("# proves: [d/a]\nname: x\n"),
    [],
    "a comment is no proof",
  );
  assert.deepEqual(provesOf("proves: []\n"), []);
});

test("proofGaps reports a step with no proof and a name with no step", () => {
  const found = [{
    file: "c.yaml",
    proves: ["distill/find-the-base", "distill/read-whole"],
  }];
  assert.deepEqual(
    proofGaps(["distill/find-the-base", "distill/park-it"], found),
    [
      "distill/park-it has no proof",
      "c.yaml: no distill step is named read-whole",
    ],
  );
  assert.deepEqual(proofGaps(["d/a"], [{ file: "f", proves: ["d/a"] }]), []);
});
