// proves: distill/hand-over
// Checks lib/plan-page.ts against a real git branch, with a stand-in opener.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// Slice 2 of the branch's own plan: the active slice's latest status.
git("switch", "-q", "-c", "blocked", "trunk");
git(
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "Plan: Sync notes",
  "-m",
  "Slices, riskiest first:\n1. Notes sync.\n2. Retries when the network drops.",
);
git("commit", "-q", "--allow-empty", "-m", "Slice 1 of 2: Notes sync");
git("commit", "-q", "--allow-empty", "-m", "Red 2 of 2: retry");
git(
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "Pivot: Blocked on timeout <5s>",
  "-m",
  "Blocker: the retry test hangs past <5s>\nChecked: the clock stub\nState: red test kept\nNext: fake timers",
);

test("on a blocked branch, the chat shows slice 1 done and the latest blocker under slice 2", () => {
  const r = spawnSync(runTs, [script, "trunk", "blocked", "--chat"], {
    cwd: repo,
    encoding: "utf8",
    env: gitEnv,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1\. \[done\] Notes sync\./);
  assert.match(
    r.stdout,
    /2\. Retries when the network drops\.\n {3}- Pivot: Blocked on timeout <5s>\n {3}- Blocker: the retry test hangs past <5s>\n {3}- Checked: the clock stub\n {3}- State: red test kept\n {3}- Next: fake timers/,
  );
  assert.doesNotMatch(r.stdout, /Red 2 of 2: retry/);
});

test("on a blocked branch, the page shows the same blocker under slice 2, escaped", () => {
  const r = spawnSync(runTs, [script, "trunk", "blocked"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...gitEnv,
      TMPDIR: pages,
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "",
      SSH_CONNECTION: "",
      SSH_TTY: "",
      SSH_CLIENT: "",
      MO_OPEN: "true",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const m = /^page: (.*)$/m.exec(r.stdout);
  assert.ok(m, r.stdout);
  const page = readFileSync(m[1] ?? "", "utf8");
  assert.match(
    page,
    /<li class="done">Notes sync\.<\/li><li>Retries when the network drops\.<ul class="status"><li>Pivot: Blocked on timeout &lt;5s&gt;<\/li><li>Blocker: the retry test hangs past &lt;5s&gt;<\/li><li>Checked: the clock stub<\/li><li>State: red test kept<\/li><li>Next: fake timers<\/li><\/ul><\/li>/,
  );
  assert.doesNotMatch(page, /<5s>/);
});

const twoSlices = {
  subject: "Plan: X",
  body: "Slices, riskiest first:\n1. A\n2. B",
};
const blocker = {
  subject: "Pivot: Blocked on a flaky clock",
  body: "Blocker: clock\nChecked: stub\nState: red\nNext: fake it",
};

test("a blocker before slice 1 is built attaches to slice 1", () => {
  const p = foldPlan([twoSlices, blocker]);
  assert.match(markdown(p), /1\. A\n {3}- Pivot: Blocked on a flaky clock\n/);
  assert.match(
    html(p),
    /<li>A<ul class="status"><li>Pivot: Blocked on a flaky clock<\/li>/,
  );
});

test("with every slice done, no slice shows a status", () => {
  const p = foldPlan([
    twoSlices,
    { subject: "Slice 1 of 2: A", body: "" },
    { subject: "Red 2 of 2: B", body: "" },
    { subject: "Slice 2 of 2: B", body: "" },
    { subject: "Fix: B broke", body: "" },
  ]);
  assert.doesNotMatch(markdown(p), /\n {3}- /);
  assert.doesNotMatch(html(p), /class="status"/);
});

test("a plan-only Pivot stays under Changed and gives no slice status", () => {
  const p = foldPlan([
    twoSlices,
    { subject: "Pivot: B goes second", body: "The order changed." },
  ]);
  assert.match(markdown(p), /Changed since the plan[^\n]*\n- B goes second/);
  assert.doesNotMatch(markdown(p), /\n {3}- /);
  assert.doesNotMatch(html(p), /class="status"/);
});

test("a Red or a Fix in the active slice shows as its latest status", () => {
  const red = foldPlan([
    twoSlices,
    { subject: "Slice 1 of 2: A", body: "" },
    { subject: "Red 2 of 2: B fails", body: "" },
  ]);
  assert.match(markdown(red), /2\. B\n {3}- Red 2 of 2: B fails/);
  const fix = foldPlan([
    twoSlices,
    { subject: "Red 1 of 2: A fails", body: "" },
    { subject: "Fix: the runner crashed", body: "" },
  ]);
  assert.match(markdown(fix), /1\. A\n {3}- Fix: the runner crashed/);
  assert.doesNotMatch(markdown(fix), /Red 1 of 2/);
});

test("a Fix after a slice's commit, before the next slice's Red, gives the next slice no status", () => {
  const p = foldPlan([
    twoSlices,
    { subject: "Slice 1 of 2: A", body: "" },
    { subject: "Fix: slice 1 left a typo", body: "" },
  ]);
  assert.doesNotMatch(markdown(p), /\n {3}- /);
  assert.doesNotMatch(html(p), /class="status"/);
});

test("a Red numbered for another slice gives the active slice no status", () => {
  const p = foldPlan([
    twoSlices,
    { subject: "Slice 1 of 2: A", body: "" },
    { subject: "Red 1 of 2: A again", body: "" },
  ]);
  assert.doesNotMatch(markdown(p), /\n {3}- /);
  assert.doesNotMatch(html(p), /class="status"/);
});

test("a blocker from before the last slice stays with that slice, not the next", () => {
  const p = foldPlan([
    twoSlices,
    blocker,
    { subject: "Slice 1 of 2: A", body: "" },
  ]);
  assert.doesNotMatch(markdown(p), /\n {3}- /);
});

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

test("when opener exits 1 with a display, stdout includes page: alongside Markdown and keeps HTML", () => {
  const r = run({ DISPLAY: ":0", MO_OPEN: "false" });
  assert.equal(r.status, 0, r.stderr);
  const m = /^page: (.*)$/m.exec(r.stdout);
  assert.ok(m, `expected page: line in stdout:\n${r.stdout}`);
  const htmlFile = readFileSync(m[1] ?? "", "utf8");
  assert.match(htmlFile, /<!doctype html>/);
  assert.match(r.stdout, /^# Sync notes/m);
});

test("when opener times out with a display, stdout includes page: alongside Markdown and keeps HTML", () => {
  const slowOpener = join(pages, "slow-opener.sh");
  writeFileSync(slowOpener, "#!/bin/sh\nsleep 5\n");
  chmodSync(slowOpener, 0o755);
  const r = run({
    WAYLAND_DISPLAY: "wayland-0",
    MO_OPEN: slowOpener,
    MO_OPEN_TIMEOUT_MS: "50",
  });
  assert.equal(r.status, 0, r.stderr);
  const m = /^page: (.*)$/m.exec(r.stdout);
  assert.ok(m, `expected page: line in stdout:\n${r.stdout}`);
  const htmlFile = readFileSync(m[1] ?? "", "utf8");
  assert.match(htmlFile, /<!doctype html>/);
  assert.match(r.stdout, /^# Sync notes/m);
});

test("--chat skips opener even with a display and prints Markdown only", () => {
  const r = run({ DISPLAY: ":0", MO_OPEN: "false" }, "--chat");
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^page: /m);
  assert.match(r.stdout, /^# Sync notes/m);
});

test("non-integer MO_OPEN_TIMEOUT_MS falls back to default without crashing", () => {
  const r = run({ DISPLAY: ":0", MO_OPEN: "true", MO_OPEN_TIMEOUT_MS: "50.5" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^page: /m);
});

test("when xdg-open fails with WAYLAND_DISPLAY set and MO_OPEN unset, stdout includes page: and keeps HTML", () => {
  const bin = mkdtempSync(join(pages, "bin-"));
  const xdgOpen = join(bin, "xdg-open");
  writeFileSync(xdgOpen, "#!/bin/sh\nexit 1\n");
  chmodSync(xdgOpen, 0o755);
  const r = run({
    WAYLAND_DISPLAY: "wayland-0",
    MO_OPEN: "",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /xdg-open did not open the page/);
  assert.match(r.stdout, /^# Sync notes/m);
  const m = /^page: (.*)$/m.exec(r.stdout);
  assert.ok(m, `expected page: line in stdout:\n${r.stdout}`);
  const htmlFile = readFileSync(m[1] ?? "", "utf8");
  assert.match(htmlFile, /<!doctype html>/);
});
