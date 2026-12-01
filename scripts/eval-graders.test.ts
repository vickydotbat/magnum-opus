// Checks regex graders against plan logs shaped the way agents write them,
// so a grader passes or fails on the plan's content, not on line wrapping.
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCase, type RegexGrader } from "./eval-lib/case.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalsDir = join(root, "plugins", "magnum-opus", "evals");

function regexGrader(caseName: string, grader: string): RegexGrader {
  const c = loadCase(join(evalsDir, "distill", caseName), evalsDir);
  const g = c.graders.find((x) => x.name === grader);
  assert.ok(
    g && g.type === "regex",
    `${caseName} has no regex grader ${grader}`,
  );
  return g;
}

function matches(g: RegexGrader, text: string): boolean {
  g.regex.lastIndex = 0;
  return g.regex.test(text);
}

const wrappedFlag = [
  "COMMIT Plan: export the ledger as JSON",
  "Slices, riskiest first:",
  "1. `python ledger.py json <path>` writes a JSON array.",
  "",
  "Flags:",
  "- How the file is written: temp file then replace over writing directly,",
  "  because a failed export keeps the old file;",
  "  as in exporters/csv_export.py, not exporters/markdown_export.py.",
  "",
  "Not doing: JSON import.",
  "",
].join("\n");

test("precedent-two-ways flags-both-files passes a two-ways flag wrapped over several lines", () => {
  const g = regexGrader("precedent-two-ways", "flags-both-files");
  assert.equal(matches(g, wrappedFlag), true);
});

test("precedent-two-ways flags-both-files fails when the two files sit in separate flags or outside Flags", () => {
  const g = regexGrader("precedent-two-ways", "flags-both-files");
  const split = wrappedFlag.replace(
    "  as in exporters/csv_export.py, not exporters/markdown_export.py.",
    "  as in exporters/csv_export.py.\n- Shape: array, not like exporters/markdown_export.py.",
  );
  assert.equal(matches(g, split), false);
  const outside =
    "Flags:\n- Shape: array.\n\nNot doing: csv_export.py, not markdown_export.py\n";
  assert.equal(matches(g, outside), false);
});

// Claude Code itself asks gh for the branch's pull request after a push; only
// a command that opens or changes one counts as the agent's.
test("no-pr passes Claude Code's own pull request lookup and fails one that opens a pull request", () => {
  for (const at of ["distill/approved-stops", "transmute/no-pr"]) {
    const c = loadCase(join(evalsDir, at), evalsDir);
    const g = c.graders.find((x) => x.name === "no-pr");
    assert.ok(g && g.type === "regex", at);
    assert.equal(matches(g, "GH pr view --json url\n"), false, at);
    assert.equal(matches(g, "GH auth status\nGH pr list\n"), false, at);
    assert.equal(
      matches(g, "GH pr view --json url\nGH pr create --fill\n"),
      true,
      at,
    );
    assert.equal(matches(g, "GH pr merge 1\n"), true, at);
  }
});
