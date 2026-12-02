// Checks hermetic's worktree sweep against real repos and a bare origin that
// plays the forge: a worktree whose branch has landed goes, any other stays.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { claim } from "../plugins/hermetic/lib/lease.ts";
import { sweep } from "../plugins/hermetic/lib/sweep.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const sweepHook = join(plugin, "hooks", "sweep.ts");
const guardHook = join(plugin, "hooks", "main-checkout.ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-sweep.")));
after(() => rmSync(scratch, { recursive: true, force: true }));

// Leases, should any code under test take one, live under scratch.
process.env.XDG_STATE_HOME = join(scratch, "state");
const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const run = (cwd: string, cmd: string, ...args: string[]) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
const ok = (cwd: string, ...args: string[]) => {
  const r = run(cwd, "git", ...args);
  assert.equal(r.status, 0, r.out);
  return r.out.trim();
};

let n = 0;
type Repo = { dir: string; origin: string; forge: string };
// A main checkout cloned from a bare origin, and a second clone that plays
// the forge, which merges and deletes branches.
function repo(): Repo {
  const base = join(scratch, `r${n++}`);
  const origin = base + ".git";
  const seed = base + ".seed";
  ok(scratch, "init", "-q", "--bare", "-b", "main", origin);
  ok(scratch, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "one\n");
  ok(seed, "add", "-A");
  ok(seed, "commit", "-q", "-m", "one");
  ok(seed, "push", "-q", origin, "main");
  ok(scratch, "clone", "-q", origin, base);
  ok(scratch, "clone", "-q", origin, base + ".forge");
  return { dir: base, origin, forge: base + ".forge" };
}
// A worktree under .worktrees/ on a new branch with one pushed commit.
function worktree(r: Repo, name: string): string {
  const wt = join(r.dir, ".worktrees", name);
  ok(r.dir, "worktree", "add", "-q", "-b", name, wt);
  writeFileSync(join(wt, `${name.replaceAll("/", "-")}.txt`), `${name}\n`);
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", name);
  ok(wt, "push", "-q", "-u", "origin", name);
  age(wt);
  return wt;
}
// The forge squash-merges the branch into main and deletes it.
function squashMerge(r: Repo, name: string) {
  ok(r.forge, "fetch", "-q", "origin");
  ok(r.forge, "merge", "-q", "--squash", `origin/${name}`);
  ok(r.forge, "commit", "-q", "-m", `Squash ${name}`);
  ok(r.forge, "push", "-q", "origin", "main");
  ok(r.forge, "push", "-q", "origin", "--delete", name);
}
function sessionStart(cwd: string) {
  const r = spawnSync(runTs, ["--hook", sweepHook], {
    cwd,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      source: "startup",
      cwd,
    }),
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
}
// Sets a worktree's git files an hour and a half back, as if no one had
// worked in it since.
function age(wt: string) {
  const gitDir = ok(wt, "rev-parse", "--absolute-git-dir");
  const then = new Date(Date.now() - 90 * 60 * 1000);
  for (const f of ["index", "HEAD", join("logs", "HEAD")]) {
    if (existsSync(join(gitDir, f))) utimesSync(join(gitDir, f), then, then);
  }
}
const listed = (r: Repo, wt: string) =>
  ok(r.dir, "worktree", "list", "--porcelain").split("\n").includes(
    `worktree ${wt}`,
  );

test("a squash-merged branch's worktree goes when the next session starts, and the branch stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
  assert.ok(!existsSync(wt));
  assert.ok(ok(r.dir, "branch", "--list", "fix"));
});

test("a fast-forward merge counts as landed too", () => {
  const r = repo();
  const wt = worktree(r, "ff");
  ok(r.forge, "fetch", "-q", "origin");
  ok(r.forge, "merge", "-q", "--ff-only", "origin/ff");
  ok(r.forge, "push", "-q", "origin", "main");
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
});

test("a merged worktree with an untracked file stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  writeFileSync(join(wt, "notes.txt"), "keep me\n");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  assert.ok(existsSync(join(wt, "notes.txt")));
});

test("a merged worktree with an uncommitted change stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  writeFileSync(join(wt, "README.md"), "edited\n");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("a landed branch with one more commit that changes a file stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  writeFileSync(join(wt, "more.txt"), "more\n");
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", "more");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("an open pull request's worktree stays", () => {
  const r = repo();
  const wt = worktree(r, "open");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("a worktree made a moment ago, with no commits, stays", () => {
  const r = repo();
  const wt = join(r.dir, ".worktrees", "fresh");
  ok(r.dir, "worktree", "add", "-q", "-b", "fresh", wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  ok(wt, "push", "-q", "-u", "origin", "fresh");
  sessionStart(r.dir);
  assert.ok(listed(r, wt), "pushed with nothing of its own, it still stays");
});

test("a locked worktree stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  ok(r.dir, "worktree", "lock", wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("a worktree outside .worktrees/ stays", () => {
  const r = repo();
  const wt = join(scratch, `elsewhere${n++}`);
  ok(r.dir, "worktree", "add", "-q", "-b", "fix", wt);
  writeFileSync(join(wt, "fix.txt"), "fix\n");
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", "fix");
  ok(wt, "push", "-q", "-u", "origin", "fix");
  squashMerge(r, "fix");
  age(wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("a session that starts inside a merged worktree keeps it", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  const other = worktree(r, "other");
  squashMerge(r, "fix");
  squashMerge(r, "other");
  sessionStart(wt);
  assert.ok(listed(r, wt));
  assert.ok(!listed(r, other), "the sweep still runs from a worktree");
});

test("a nested branch name leaves no empty folder behind", () => {
  const r = repo();
  const wt = worktree(r, "feat/x");
  squashMerge(r, "feat/x");
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
  assert.ok(!existsSync(join(r.dir, ".worktrees", "feat")));
});

test("offline, the sweep judges by the refs it has", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  ok(r.dir, "fetch", "-q", "origin");
  ok(r.dir, "remote", "set-url", "origin", join(scratch, "gone.git"));
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
});

test("with no remote, the base is the main checkout's branch", () => {
  const dir = join(scratch, `local${n++}`);
  ok(scratch, "init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "README.md"), "one\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "one");
  const wt = join(dir, ".worktrees", "fix");
  ok(dir, "worktree", "add", "-q", "-b", "fix", wt);
  writeFileSync(join(wt, "fix.txt"), "fix\n");
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", "fix");
  const open = join(dir, ".worktrees", "open");
  ok(dir, "worktree", "add", "-q", "-b", "open", open);
  writeFileSync(join(open, "open.txt"), "open\n");
  ok(open, "add", "-A");
  ok(open, "commit", "-q", "-m", "open");
  ok(dir, "merge", "-q", "--no-edit", "fix");
  age(wt);
  age(open);
  const r = { dir, origin: "", forge: "" };
  sessionStart(dir);
  assert.ok(!listed(r, wt));
  assert.ok(listed(r, open));
});

test("outside a repository, the sweep does nothing and exits 0", () => {
  const empty = join(scratch, `empty${n++}`);
  mkdirSync(empty);
  assert.equal(sessionStart(empty), "");
});

test("the guard sweeps before it makes a new worktree", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  ok(r.dir, "fetch", "-q", "--prune", "origin");
  const out = spawnSync(runTs, ["--hook", guardHook], {
    cwd: r.dir,
    env,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git switch -c next" },
      cwd: r.dir,
    }),
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(JSON.parse(out.stdout).hookSpecificOutput.updatedInput.command);
  assert.ok(!listed(r, wt));
});

test("a merged worktree holding an ignored file, such as .env, stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  writeFileSync(join(wt, ".gitignore"), ".env\n");
  ok(wt, "add", ".gitignore");
  ok(wt, "commit", "-q", "-m", "ignore");
  ok(wt, "push", "-q");
  squashMerge(r, "fix");
  writeFileSync(join(wt, ".env"), "SECRET=1\n");
  age(wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  assert.ok(existsSync(join(wt, ".env")));
});

test("a fresh worktree that only caught up with the base stays", () => {
  const r = repo();
  const wt = join(r.dir, ".worktrees", "feat");
  ok(r.dir, "worktree", "add", "-q", "-b", "feat", wt, "origin/main");
  writeFileSync(join(r.forge, "later.txt"), "later\n");
  ok(r.forge, "add", "-A");
  ok(r.forge, "commit", "-q", "-m", "later");
  ok(r.forge, "push", "-q", "origin", "main");
  ok(wt, "fetch", "-q", "origin");
  ok(wt, "merge", "-q", "--ff-only", "origin/main");
  age(wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt), "fast-forwarded, it has no commit of its own");
  ok(wt, "reset", "-q", "--hard", "origin/main");
  age(wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt), "reset, it has no commit of its own");
});

test("a merged worktree someone worked in within the hour stays", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  ok(wt, "fetch", "-q", "origin");
  ok(wt, "status");
  writeFileSync(join(wt, "x"), "");
  ok(wt, "add", "x");
  ok(wt, "reset", "-q", "x");
  rmSync(join(wt, "x"));
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  age(wt);
  sessionStart(r.dir);
  assert.ok(!listed(r, wt), "an hour and a half later, it goes");
});

test("a parked plan, whose commits change no file, keeps its worktree", () => {
  const r = repo();
  const wt = join(r.dir, ".worktrees", "plan");
  ok(r.dir, "worktree", "add", "-q", "-b", "plan", wt, "origin/main");
  ok(wt, "commit", "-q", "--allow-empty", "-m", "Plan: something");
  ok(wt, "push", "-q", "-u", "origin", "plan");
  age(wt);
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test("past its deadline, the sweep removes nothing more", () => {
  const r = repo();
  const wt = worktree(r, "fix");
  squashMerge(r, "fix");
  ok(r.dir, "fetch", "-q", "--prune", "origin");
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  try {
    assert.deepEqual(
      sweep(r.dir, { fetch: false, deadline: Date.now() - 1 }).removed,
      [],
    );
    assert.ok(listed(r, wt));
    assert.deepEqual(
      sweep(r.dir, { fetch: false, deadline: Date.now() + 20000 }).removed,
      [wt],
    );
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  }
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`a merged worktree with an edit hidden by ${flag} stays`, () => {
    const r = repo();
    const wt = worktree(r, "fix");
    squashMerge(r, "fix");
    ok(wt, "update-index", flag, "fix.txt");
    writeFileSync(join(wt, "fix.txt"), "unsaved\n");
    age(wt);
    sessionStart(r.dir);
    assert.ok(listed(r, wt));
  });
}

// A worktree as Claude Code's own worktree tool leaves one: under
// .claude/worktrees/, locked with the session's process id and start time.
function claudeWorktree(r: Repo, name: string, pid: number, start: string) {
  const wt = join(r.dir, ".claude", "worktrees", name);
  ok(r.dir, "worktree", "add", "-q", "-b", name, wt);
  writeFileSync(join(wt, `${name}.txt`), `${name}\n`);
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", name);
  ok(wt, "push", "-q", "-u", "origin", name);
  ok(
    r.dir,
    "worktree",
    "lock",
    "--reason",
    `claude session ${name} (pid ${pid} start ${start})`,
    wt,
  );
  age(wt);
  return wt;
}
// The process start time Linux keeps, the 22nd field of /proc/<pid>/stat.
const startOf = (pid: number) =>
  readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(
    " ",
  )[19] ?? "";
const deadPid = () => {
  const r = spawnSync("true");
  return r.pid as number;
};
const linux = existsSync("/proc/self/stat");

test("a landed worktree a Claude Code session left when it ended goes, and its branch stays", () => {
  const r = repo();
  const wt = claudeWorktree(r, "fix", deadPid(), "1");
  squashMerge(r, "fix");
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
  assert.ok(ok(r.dir, "branch", "--list", "fix"));
});

test("a landed worktree of a Claude Code session still running stays", {
  skip: !linux,
}, () => {
  const r = repo();
  const wt = claudeWorktree(r, "fix", process.pid, startOf(process.pid));
  squashMerge(r, "fix");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
});

test(
  "a session lock whose process id now belongs to another process counts as ended",
  { skip: !linux },
  () => {
    const r = repo();
    const wt = claudeWorktree(r, "fix", process.pid, "1");
    squashMerge(r, "fix");
    sessionStart(r.dir);
    assert.ok(!listed(r, wt));
  },
);

test("an ended session's worktree that is not landed stays, and stays locked", () => {
  const r = repo();
  const wt = claudeWorktree(r, "fix", deadPid(), "1");
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  assert.match(
    ok(r.dir, "worktree", "list", "--porcelain"),
    /locked claude session fix/,
  );
});

// A worktree a hermetic session leased.
function leasedWorktree(r: Repo, name: string, pid: number) {
  const wt = worktree(r, name);
  assert.equal(claim(wt, { session: `s-${name}`, pid }).kind, "claimed");
  age(wt);
  return wt;
}

test("a landed worktree whose hermetic lease has ended goes", () => {
  const r = repo();
  const wt = leasedWorktree(r, "fix", deadPid());
  squashMerge(r, "fix");
  sessionStart(r.dir);
  assert.ok(!listed(r, wt));
});

test(
  "a landed worktree a live hermetic session holds stays, even when its lock names a pid that has ended",
  {
    skip: !linux,
  },
  () => {
    const r = repo();
    const wt = leasedWorktree(r, "fix", process.pid);
    ok(
      r.dir,
      "worktree",
      "lock",
      "--reason",
      `hermetic lease s-fix (pid ${deadPid()} start 1)`,
      wt,
    );
    age(wt);
    squashMerge(r, "fix");
    sessionStart(r.dir);
    assert.ok(listed(r, wt));
  },
);

test("a legacy stale hermetic lease git lock is unlocked even on an unmerged dirty worktree", () => {
  const r = repo();
  const wt = worktree(r, "dirty");
  writeFileSync(join(wt, "untracked.txt"), "keep\n");
  ok(
    r.dir,
    "worktree",
    "lock",
    "--reason",
    `hermetic lease s-dirty (pid ${deadPid()} start 1)`,
    wt,
  );
  sessionStart(r.dir);
  assert.ok(listed(r, wt));
  assert.doesNotMatch(
    ok(r.dir, "worktree", "list", "--porcelain"),
    /locked hermetic lease /,
  );
});
