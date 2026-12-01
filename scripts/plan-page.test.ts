// proves: distill/hand-over
// Checks lib/plan-page.ts against a real git branch, with a stand-in opener.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  foldPlan,
  graph,
  hasDisplay,
  html,
  markdown,
} from "../plugins/magnum-opus/lib/plan-page.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const script = join(root, "plugins", "magnum-opus", "lib", "plan-page.ts");
const repo = mkdtempSync(join(tmpdir(), "mo-plan."));
const pages = mkdtempSync(join(tmpdir(), "mo-pages."));
// Git reads no config of the host's: empty, not deleted, since Deno's
// spawnSync keeps a parent variable a test deletes.
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_PARAMETERS: "",
  GIT_CONFIG_COUNT: "0",
};
after(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(pages, { recursive: true, force: true });
});

const git = (...a: string[]) => {
  const r = spawnSync("git", [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    ...a,
  ], {
    cwd: repo,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.equal(r.status, 0, r.stderr);
};
git("init", "-q", "-b", "trunk");
git("commit", "-q", "--allow-empty", "-m", "start");
git("switch", "-q", "-c", "sync");
git(
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "Plan: Sync notes <fast>",
  "-m",
  "Slices, riskiest first:\n1. notes.py sync uploads and downloads,\n   and a second machine sees the notes.\n2. Retries when the network drops.\n\nFlags:\n- Format: JSON, because the files are JSON.\n\nNot doing: a web view.",
);
git(
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "Slice 1 of 2: Notes sync between two machines",
);
git(
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "Pivot: Retry three times, not five",
  "-m",
  "Five made a dropped network hang.",
);

function run(env: Record<string, string>, ...extra: string[]) {
  // Empty, not deleted: Deno's spawnSync keeps a parent variable a test deletes.
  const blank = {
    DISPLAY: "",
    WAYLAND_DISPLAY: "",
    SSH_CONNECTION: "",
    SSH_TTY: "",
    SSH_CLIENT: "",
    MO_OPEN: "",
  };
  return spawnSync(runTs, [script, "trunk", "sync", ...extra], {
    cwd: repo,
    encoding: "utf8",
    env: { ...gitEnv, TMPDIR: pages, ...blank, ...env },
  });
}

test("the plan folds its slices, done marks and pivots", () => {
  const r = run({}, "--chat");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# Sync notes <fast>/);
  assert.match(
    r.stdout,
    /1\. \[done\] notes\.py sync uploads and downloads, and a second machine sees the notes\./,
  );
  assert.match(r.stdout, /2\. Retries when/);
  assert.match(
    r.stdout,
    /Changed since the plan[^\n]*\n- Retry three times, not five: Five made[\s\S]*As first planned[\s\S]*Slices/,
  );
});

test("with no display, the plan goes to the chat", () => {
  const r = run({ MO_OPEN: "true" });
  assert.doesNotMatch(r.stdout, /^page: /);
  assert.match(r.stdout, /^# Sync notes/);
});

test("over SSH, the plan goes to the chat even with a display", () => {
  const r = run({ DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4", MO_OPEN: "true" });
  assert.match(r.stdout, /^# Sync notes/);
});

test("with a display, the page opens and holds the graph", () => {
  const r = run({ DISPLAY: ":0", MO_OPEN: "true" });
  assert.equal(r.status, 0, r.stderr);
  const m = /^page: (.*)$/m.exec(r.stdout);
  assert.ok(m, r.stdout);
  const page = readFileSync(m[1] ?? "", "utf8");
  assert.match(page, /<svg[\s\S]*Slice 1: done[\s\S]*Slice 2</);
  assert.match(page, /Sync notes &lt;fast&gt;/);
  assert.doesNotMatch(page, /<fast>/);
});

test("when the page will not open, the plan goes to the chat", () => {
  const r = run({ DISPLAY: ":0", MO_OPEN: "false" });
  assert.match(r.stdout, /^# Sync notes/);
});

test("a branch with no Plan: commit fails with a reason", () => {
  const r = spawnSync(runTs, [script, "trunk", "trunk"], {
    cwd: repo,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no Plan: commit/);
});

test("display rules per platform", () => {
  assert.equal(hasDisplay({}, "linux"), false);
  assert.equal(hasDisplay({ WAYLAND_DISPLAY: "w" }, "linux"), true);
  assert.equal(hasDisplay({}, "darwin"), true);
  assert.equal(hasDisplay({ SSH_TTY: "/dev/pts/1" }, "darwin"), false);
});

test("a plan with no slices still draws", () => {
  const p = foldPlan([{ subject: "Plan: X", body: "Not doing: B." }]);
  assert.equal(p.slices.length, 0);
  assert.match(html(p), /<svg[^>]*width="[1-9]/);
});

test("the page and the chat say the same plan", () => {
  const p = foldPlan([{
    subject: "Plan: X",
    body: "Slices, riskiest first:\n1. A\n\nNot doing: B.",
  }]);
  assert.match(markdown(p), /1\. A[\s\S]*- B\./);
  assert.match(html(p), /<li>A<\/li>[\s\S]*<li>B\.<\/li>/);
});

test("the page follows the system's light or dark theme", () => {
  const p = foldPlan([
    { subject: "Plan: X", body: "Slices, riskiest first:\n1. A\n2. B" },
    { subject: "Slice 1 of 2: A", body: "" },
  ]);
  const page = html(p);
  assert.match(page, /<meta name="color-scheme" content="light dark">/);
  assert.match(page, /:root\{color-scheme:light dark;/);
  assert.match(
    page,
    /@media \(prefers-color-scheme: dark\)\{:root\{--done:[^;]+;--done-text:/,
  );
  assert.match(graph(p), /class="slice done"/);
  assert.doesNotMatch(graph(p), /#[0-9a-f]{3,6}\b/i);
});

test("a Properties block, with its edges indented, folds into one section", () => {
  const body = [
    "Slices, riskiest first:",
    "1. Both writers append to todo.txt",
    "",
    "Properties, per slice:",
    "- 1: for any appends by the CLI and the cron job, todo.txt stays under 1 MB.",
    "  Edges: an append that would reach 1 MB is refused; one byte under is kept.",
    "",
    "Risks:",
    "- None unknown: the file and both writers exist.",
  ].join("\n");
  const p = foldPlan([{ subject: "Plan: A shared to-do file", body }]);
  assert.deepEqual(p.sections.map((s) => s.name), [
    "Slices, riskiest first",
    "Properties, per slice",
    "Risks",
  ]);
  const props = p.sections[1]?.lines ?? [];
  assert.equal(props.length, 1);
  assert.match(props[0] ?? "", /under 1 MB\. Edges: an append/);
  assert.match(markdown(p), /\*\*Properties, per slice\*\*\n- 1: for any/);
});
