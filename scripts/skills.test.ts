// Checks each skill: the form of its header, and that every step has a proof.
// The header is the first line under its title after
// the frontmatter: > _<borrowed line>: <the rule>._ with text on both sides.
// Whether the borrowed line is Latin and the rule a command is the reviewer's
// call, not this test's: a word list would only guess at prose.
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
      }: the line under the title is not '> _<Latin line>: <command>._': ${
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
    ok("---\nname: x\n---\n\n# X\n\n> _Solve et coagula: refine it._\n"),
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

// The names of a skill's numbered steps, from lines like "1. **Find the base**"
// under its "## Steps" heading, outside code fences.
export function stepNames(skill: string, text: string): string[] {
  const out: string[] = [];
  let inSteps = false, fenced = false;
  for (const l of text.split("\n")) {
    if (l.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    if (l.startsWith("## ")) inSteps = l.trim() === "## Steps";
    const m = inSteps ? l.match(/^\d+\. \*\*(.+?)\*\*/) : null;
    if (m) out.push(`${skill}/${stepSlug(m[1]!)}`);
  }
  return out;
}

// Numbered lines under "## Steps", outside fences, with no bold name: a step
// the check would otherwise skip.
export function unboldSteps(text: string): string[] {
  const out: string[] = [];
  let inSteps = false, fenced = false;
  for (const l of text.split("\n")) {
    if (l.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    if (l.startsWith("## ")) inSteps = l.trim() === "## Steps";
    if (inSteps && /^\d+\. /.test(l) && !/^\d+\. \*\*.+?\*\*/.test(l)) {
      out.push(l.trim());
    }
  }
  return out;
}

// The steps a proof names: a "proves: [a, b]" line in a case.yaml, or
// "// proves: a, b" lines in a test script. Any other line that starts with
// "proves:" is in a form this check cannot read, and goes in bad.
export function provesOf(text: string): { proves: string[]; bad: string[] } {
  const proves: string[] = [], bad: string[] = [];
  for (const l of text.split("\n")) {
    const y = l.match(/^proves: \[([^\]"']*)\]\s*$/);
    const c = l.match(/^\/\/ proves: ([^"']+)$/);
    if (y || c) proves.push(...(y ?? c)![1]!.split(","));
    else if (/^(\/\/\s*)?proves\s*:/i.test(l)) bad.push(l.trim());
  }
  return { proves: proves.map((s) => s.trim()).filter((s) => s !== ""), bad };
}

type Proof = { file: string; proves: string[]; bad: string[]; isCase: boolean };

// Every eval case.yaml and every repo test script, with the steps each names.
function proofs(): Proof[] {
  const out: Proof[] = [];
  const read = (f: string, isCase: boolean) =>
    out.push({
      file: relative(root, f),
      isCase,
      ...provesOf(readFileSync(f, "utf8")),
    });
  for (const p of readdirSync(join(root, "plugins"))) {
    const evals = join(root, "plugins", p, "evals");
    // A plugin with no skills has no steps for its cases to prove.
    if (!existsSync(evals) || !existsSync(join(root, "plugins", p, "skills"))) {
      continue;
    }
    for (const s of readdirSync(evals)) {
      if (!statSync(join(evals, s)).isDirectory()) continue;
      for (const c of readdirSync(join(evals, s))) {
        const f = join(evals, s, c, "case.yaml");
        if (existsSync(f)) read(f, true);
      }
    }
  }
  for (const f of readdirSync(join(root, "scripts"))) {
    if (!f.endsWith(".test.ts")) continue;
    // Only the script's leading comment block is its header.
    const text = readFileSync(join(root, "scripts", f), "utf8");
    const head = text.split("\n");
    const n = head.findIndex((l) => !l.startsWith("//"));
    out.push({
      file: `scripts/${f}`,
      isCase: false,
      ...provesOf(head.slice(0, n === -1 ? head.length : n).join("\n")),
    });
  }
  return out;
}

// Both directions: a step no proof names, and a name no step has. Also a step
// name used twice, a proof line in a form the check cannot read, and an eval
// case that names no step at all.
export function proofGaps(steps: string[], found: Proof[]): string[] {
  const named = new Set(found.flatMap((p) => p.proves));
  const real = new Set(steps);
  const skills = new Set(steps.map((s) => s.split("/")[0]));
  return [
    ...steps.filter((s, i) => steps.indexOf(s) !== i).map((s) =>
      `${s} names two steps`
    ),
    ...steps.filter((s) => !named.has(s)).map((s) => `${s} has no proof`),
    ...found.flatMap((p) => [
      ...p.bad.map((l) =>
        `${p.file}: cannot read '${l}'; write proves: [skill/step, ...]`
      ),
      ...(p.isCase && p.proves.length === 0 && p.bad.length === 0
        ? [`${p.file}: names no step; add proves: [skill/step, ...]`]
        : []),
      ...p.proves.filter((s) => !real.has(s)).map((s) => {
        const [skill, ...rest] = s.split("/");
        return rest.length === 1 && skills.has(skill)
          ? `${p.file}: no ${skill} step is named ${rest[0]}`
          : `${p.file}: no such step: ${s}`;
      }),
    ]),
  ];
}

test("every skill step has a proof, and every proof names a real step", () => {
  const files = skillFiles();
  const steps = files.flatMap((f) =>
    stepNames(basename(dirname(f)), readFileSync(f, "utf8"))
  );
  const unread = files.flatMap((f) => {
    const text = readFileSync(f, "utf8");
    const at = relative(root, f);
    return [
      ...(stepNames("x", text).length === 0
        ? [`${at}: no step under ## Steps reads '1. **Name**'`]
        : []),
      ...unboldSteps(text).map((l) => `${at}: step has no bold name: ${l}`),
    ];
  });
  assert.deepEqual([...unread, ...proofGaps(steps, proofs())], []);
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

test("stepNames reads only numbered bold steps under Steps, outside fences", () => {
  const text = [
    "# D",
    "1. **Before steps**",
    "## Steps",
    "1. **Find the base**: x",
    "   2. **Indented**",
    "- **Bullet**",
    "```",
    "3. **In fence**",
    "```",
    "10. **Ten**",
    "## After",
    "4. **After steps**",
  ].join("\n");
  assert.deepEqual(stepNames("d", text), ["d/find-the-base", "d/ten"]);
});

test("provesOf reads the two forms and flags any other", () => {
  assert.deepEqual(provesOf("name: x\nproves: [d/a, d/b]\n"), {
    proves: ["d/a", "d/b"],
    bad: [],
  });
  assert.deepEqual(provesOf("// proves: d/a\n// proves: d/b, d/c\nx").proves, [
    "d/a",
    "d/b",
    "d/c",
  ]);
  assert.deepEqual(provesOf("# proves: [d/a]\nname: x\n"), {
    proves: [],
    bad: [],
  }, "a yaml comment is no proof");
  for (
    const t of [
      "proves:\n  - d/a",
      "proves: [d/a] # why",
      "proves: d/a",
      'proves: ["d/a"]',
      "//proves: d/a",
      "// Proves: d/a",
    ]
  ) {
    assert.equal(provesOf(t).proves.length, 0, t);
    assert.equal(provesOf(t).bad.length, 1, t);
  }
});

test("unboldSteps finds a numbered step with no bold name", () => {
  const text =
    "## Steps\n1. **A**\n2. Park it\n```\n3. fenced\n```\n## Other\n4. plain\n";
  assert.deepEqual(unboldSteps(text), ["2. Park it"]);
});

test("an indented proves: line, such as one inside a prompt, is not a proof line", () => {
  assert.deepEqual(provesOf("context:\n  proves: this prompt line\n"), {
    proves: [],
    bad: [],
  });
});

test("proofGaps reports each kind of gap", () => {
  const p = (proves: string[], isCase = true, bad: string[] = []) => ({
    file: "c.yaml",
    proves,
    bad,
    isCase,
  });
  assert.deepEqual(
    proofGaps(["distill/find-the-base", "distill/park-it"], [
      p(["distill/find-the-base", "distill/read-whole", "ghost/x", "loose"]),
    ]),
    [
      "distill/park-it has no proof",
      "c.yaml: no distill step is named read-whole",
      "c.yaml: no such step: ghost/x",
      "c.yaml: no such step: loose",
    ],
  );
  assert.deepEqual(proofGaps(["d/a", "d/a"], [p(["d/a"])]), [
    "d/a names two steps",
  ]);
  assert.deepEqual(proofGaps(["d/a"], [p(["d/a"]), p([])]), [
    "c.yaml: names no step; add proves: [skill/step, ...]",
  ]);
  assert.deepEqual(
    proofGaps(["d/a"], [p(["d/a"]), p([], false)]),
    [],
    "a script may name none",
  );
  assert.deepEqual(
    proofGaps(["d/a"], [p(["d/a"]), p([], true, ["proves: d/a"])]),
    ["c.yaml: cannot read 'proves: d/a'; write proves: [skill/step, ...]"],
  );
});

test("every eval case has a case.yaml, a prompt and a grader", () => {
  const bad: string[] = [];
  for (const p of readdirSync(join(root, "plugins"))) {
    const evals = join(root, "plugins", p, "evals");
    if (!existsSync(evals)) continue;
    for (const s of readdirSync(evals)) {
      if (s === "results" || !statSync(join(evals, s)).isDirectory()) continue;
      for (const c of readdirSync(join(evals, s))) {
        const dir = join(evals, s, c);
        if (!statSync(dir).isDirectory()) continue;
        const graders = join(dir, "graders");
        const at = relative(root, dir);
        if (!existsSync(join(dir, "case.yaml"))) {
          bad.push(`${at}: no case.yaml`);
        }
        if (!existsSync(join(dir, "prompt.md"))) {
          bad.push(`${at}: no prompt.md`);
        }
        if (
          !existsSync(graders) ||
          !readdirSync(graders).some((f) => f.endsWith(".md"))
        ) bad.push(`${at}: no grader`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("red-for-behavior Slice 1: transmute skill stays under 803 words", () => {
  const transmute = readFileSync(
    join(root, "plugins", "magnum-opus", "skills", "transmute", "SKILL.md"),
    "utf8",
  );
  const words = (s: string) => s.trim().split(/\s+/).length;
  assert.ok(words(transmute) < 803, `transmute words: ${words(transmute)}`);
});

test("red-for-behavior Slice 2: transmute/red-for-behavior eval exists and declares nothing", () => {
  const evalDir = join(
    root,
    "plugins",
    "magnum-opus",
    "evals",
    "transmute",
    "red-for-behavior",
  );
  assert.ok(
    existsSync(join(evalDir, "case.yaml")),
    "missing red-for-behavior/case.yaml",
  );
  assert.ok(
    existsSync(join(evalDir, "prompt.md")),
    "missing red-for-behavior/prompt.md",
  );
  assert.ok(
    existsSync(join(evalDir, "scaffold.sh")),
    "missing red-for-behavior/scaffold.sh",
  );
  const caseYaml = readFileSync(join(evalDir, "case.yaml"), "utf8");
  assert.match(caseYaml, /^schema_version:\s*"2"/m);
  const scaffold = readFileSync(join(evalDir, "scaffold.sh"), "utf8");
  assert.doesNotMatch(scaffold, /AGENTS\.md|CLAUDE\.md/);
});

test("red-for-behavior Slice 3: assay skill documents diff-echo-test without growing", () => {
  const assay = readFileSync(
    join(root, "plugins", "magnum-opus", "skills", "assay", "SKILL.md"),
    "utf8",
  );
  const words = (s: string) => s.trim().split(/\s+/).length;
  assert.ok(words(assay) <= 695, `assay words: ${words(assay)}`);
  assert.match(assay, /diff-echo-test/);
});

test("red-for-behavior Slice 5: transmute and assay share the layout-lock and tautology rule without growing", () => {
  const read = (s: string) =>
    readFileSync(
      join(root, "plugins", "magnum-opus", "skills", s, "SKILL.md"),
      "utf8",
    );
  const words = (s: string) => s.trim().split(/\s+/).length;
  const transmute = read("transmute");
  const assay = read("assay");
  assert.ok(words(transmute) <= 709, `transmute words: ${words(transmute)}`);
  assert.ok(words(assay) <= 646, `assay words: ${words(assay)}`);
  for (
    const [name, text] of [["transmute", transmute], ["assay", assay]] as const
  ) {
    assert.match(text, /tautolog/i, `${name} names tautologies`);
    assert.match(text, /layout/i, `${name} names layout choices`);
  }
  assert.match(assay, /layout-lock-test/);
});

test("distill skill stays within 891 words", () => {
  const distill = readFileSync(
    join(root, "plugins", "magnum-opus", "skills", "distill", "SKILL.md"),
    "utf8",
  );
  const words = (s: string) => s.trim().split(/\s+/).length;
  assert.ok(words(distill) <= 891, `distill words: ${words(distill)}`);
});

test("seal skill stays within 765 words", () => {
  const seal = readFileSync(
    join(root, "plugins", "magnum-opus", "skills", "seal", "SKILL.md"),
    "utf8",
  );
  const words = (s: string) => s.trim().split(/\s+/).length;
  assert.ok(words(seal) <= 765, `seal words: ${words(seal)}`);
});
