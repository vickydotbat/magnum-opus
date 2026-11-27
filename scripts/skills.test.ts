// Checks the form of each skill's header, the first line under its title after
// the frontmatter: > _<borrowed line>: <the rule>._ with text on both sides.
// Whether the line states the rule well is the reviewer's call, not this test's.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
