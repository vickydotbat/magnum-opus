// Checks hermetic's main-checkout hook against real repos: a branch change in
// the main checkout becomes a worktree, and everything else passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide } from "../plugins/hermetic/lib/main-checkout.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const hook = join(plugin, "hooks", "main-checkout.ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-guard.")));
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
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
});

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
// A main checkout on main with one commit, pushed to a bare origin.
function repo(): string {
  const dir = join(scratch, `r${n++}`);
  const origin = dir + ".git";
  ok(scratch, "init", "-q", "--bare", "-b", "main", origin);
  ok(scratch, "init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "README.md"), "one\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "one");
  ok(dir, "remote", "add", "origin", origin);
  ok(dir, "push", "-q", "-u", "origin", "main");
  return dir;
}

type Out = {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    updatedInput?: { command?: string; description?: string };
    additionalContext?: string;
  };
};
// Runs the main-checkout decision directly (subprocess adapter is covered by
// hermetic-hooks.test.ts and the invalid-JSON test below).
function hookOn(
  cwd: string,
  command: string,
  tool = "Bash",
  session?: string,
): Out {
  if (tool !== "Bash") return {};
  const d = decide(command, cwd, {
    worktreeTool: "your EnterWorktree tool",
    deadline: Date.now() + 8000,
    ...(session ? { who: { session } } : {}),
  });
  if (d.kind === "rewrite") {
    return {
      hookSpecificOutput: {
        updatedInput: { command: d.command, description: "d" },
        additionalContext: d.message,
      },
    };
  }
  if (d.kind === "refuse") {
    return {
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: d.message,
      },
    };
  }
  return {};
}
// Runs a rewritten command, then the agent's next command, in one shell, as
// the agent's shell would.
const shell = (cwd: string, ...lines: string[]) =>
  run(cwd, "bash", "-c", lines.join("\n"));
const branchOf = (dir: string) => ok(dir, "branch", "--show-current");

test("a new branch in the main checkout becomes a worktree the agent moves into", () => {
  const dir = repo();
  const out = hookOn(dir, "git switch -c fix").hookSpecificOutput;
  const cmd = out?.updatedInput?.command;
  assert.ok(cmd, "the command is rewritten");
  assert.equal(
    out?.updatedInput?.description,
    "d",
    "the rest of the input stays",
  );
  assert.equal(
    out?.permissionDecision,
    undefined,
    "the normal permission flow applies",
  );
  const r = shell(dir, cmd, "git branch --show-current");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /fix\s*$/);
  assert.equal(branchOf(dir), "main");
  assert.equal(branchOf(join(dir, ".worktrees", "fix")), "fix");
  assert.match(out?.additionalContext ?? "", /\.worktrees\/fix/);
});

test("git checkout -b keeps the start point it names", () => {
  const dir = repo();
  const base = ok(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "README.md"), "two\n");
  ok(dir, "commit", "-q", "-am", "two");
  const cmd = hookOn(dir, "git checkout -b fix origin/main").hookSpecificOutput
    ?.updatedInput?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(ok(join(dir, ".worktrees", "fix"), "rev-parse", "HEAD"), base);
  assert.equal(branchOf(dir), "main");
});

test("switching to an existing branch opens it in a worktree", () => {
  const dir = repo();
  ok(dir, "branch", "other");
  const cmd = hookOn(dir, "git checkout other").hookSpecificOutput?.updatedInput
    ?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(branchOf(join(dir, ".worktrees", "other")), "other");
  assert.equal(branchOf(dir), "main");
});

test("a branch open in another worktree is refused, naming that worktree", () => {
  const dir = repo();
  ok(dir, "worktree", "add", "-q", "-b", "fix", join(dir, ".worktrees", "fix"));
  const out = hookOn(dir, "git switch fix").hookSpecificOutput;
  assert.equal(out?.permissionDecision, "deny");
  assert.match(out?.permissionDecisionReason ?? "", /\.worktrees\/fix/);
});

test("after a rewrite, git status in the main checkout lists no .worktrees/ folder", () => {
  const dir = repo();
  const cmd = hookOn(dir, "git switch -c fix").hookSpecificOutput?.updatedInput
    ?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(ok(dir, "status", "--porcelain"), "");
});

test("a rewrite says uncommitted changes stay in the main checkout", () => {
  const dir = repo();
  writeFileSync(join(dir, "README.md"), "edited\n");
  const out = hookOn(dir, "git switch -c fix").hookSpecificOutput;
  assert.ok(out?.updatedInput?.command);
  assert.match(out?.additionalContext ?? "", /uncommitted/);
});

test("file restores pass untouched", () => {
  const dir = repo();
  for (
    const cmd of [
      "git checkout -- README.md",
      "git checkout HEAD -- README.md",
      "git checkout README.md",
      "git checkout HEAD README.md",
      "git checkout --ours README.md",
      "git checkout -p",
    ]
  ) {
    assert.deepEqual(hookOn(dir, cmd), {}, cmd);
  }
  writeFileSync(join(dir, "README.md"), "edited\n");
  assert.equal(shell(dir, "git checkout -- README.md").status, 0);
  assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "one\n");
});

test("commands in a linked worktree pass", () => {
  const dir = repo();
  const wt = join(dir, ".worktrees", "fix");
  ok(dir, "worktree", "add", "-q", "-b", "fix", wt);
  ok(dir, "branch", "other");
  assert.deepEqual(hookOn(dir, "git -C .worktrees/fix switch other"), {});
  assert.deepEqual(hookOn(wt, "git switch -c more"), {});
  assert.deepEqual(hookOn(dir, "cd .worktrees/fix && git switch other"), {});
});

test("commands that change no branch pass", () => {
  const dir = repo();
  for (
    const cmd of [
      "ls",
      "git status",
      "git switch main",
      "git checkout",
      "git log --oneline | head",
      "echo git switch -c x",
    ]
  ) {
    assert.deepEqual(hookOn(dir, cmd), {}, cmd);
  }
  assert.deepEqual(hookOn(dir, "git switch -c fix", "Read"), {});
});

test("outside a git repository every command passes", () => {
  assert.deepEqual(hookOn(scratch, "git switch -c fix"), {});
});

test("a rewrite keeps the rest of the command, run in the worktree", () => {
  const dir = repo();
  const cmd = hookOn(dir, "git checkout -b n && git push -q -u origin n")
    .hookSpecificOutput?.updatedInput?.command;
  assert.ok(cmd);
  const r = shell(dir, cmd, "git branch --show-current");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /n\s*$/);
  assert.ok(ok(dir, "ls-remote", "origin", "n"));
  assert.equal(branchOf(dir), "main");
});

test("a cd into the main checkout before the switch is kept", () => {
  const dir = repo();
  const cmd = hookOn(scratch, `cd ${dir} && git switch -c fix`)
    .hookSpecificOutput?.updatedInput?.command;
  assert.ok(cmd);
  assert.equal(shell(scratch, cmd).status, 0);
  assert.equal(branchOf(join(dir, ".worktrees", "fix")), "fix");
});

test("start points, redirects and tracking read as git reads them", () => {
  const dir = repo();
  const first = ok(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "README.md"), "two\n");
  ok(dir, "commit", "-q", "-am", "two");
  ok(dir, "push", "-q");
  ok(dir, "push", "-q", "origin", "HEAD:refs/heads/x");
  ok(dir, "fetch", "-q");
  const cases: [string, string, string][] = [
    ["git switch -c a HEAD~1", "a", first],
    ["git switch -c b 2>&1", "b", ok(dir, "rev-parse", "HEAD")],
    ["git checkout --track origin/x", "x", ok(dir, "rev-parse", "origin/x")],
  ];
  for (const [command, name, sha] of cases) {
    const cmd = hookOn(dir, command).hookSpecificOutput?.updatedInput?.command;
    assert.ok(cmd, command);
    const r = shell(dir, cmd);
    assert.equal(r.status, 0, r.out);
    assert.equal(ok(join(dir, ".worktrees", name), "rev-parse", "HEAD"), sha);
  }
  assert.equal(branchOf(dir), "main");
});

// Lands a commit on origin's main from another clone, so the main checkout's
// view of origin is stale until it fetches. Returns the new tip.
function landOnOrigin(dir: string): string {
  const other = join(scratch, `other${n++}`);
  ok(scratch, "clone", "-q", join(dir + ".git"), other);
  writeFileSync(join(other, "landed.md"), "landed\n");
  ok(other, "add", "-A");
  ok(other, "commit", "-q", "-m", "landed");
  ok(other, "push", "-q", "origin", "main");
  return ok(other, "rev-parse", "HEAD");
}

test("a new branch with no start point starts at origin's default branch, fetched now, and tracks nothing", () => {
  const dir = repo();
  const tip = landOnOrigin(dir);
  const cmd = hookOn(dir, "git switch -c fix").hookSpecificOutput?.updatedInput
    ?.command;
  assert.ok(cmd);
  const r = shell(dir, cmd);
  assert.equal(r.status, 0, r.out);
  const wt = join(dir, ".worktrees", "fix");
  assert.equal(ok(wt, "rev-parse", "HEAD"), tip);
  assert.notEqual(
    run(wt, "git", "rev-parse", "--abbrev-ref", "fix@{u}").status,
    0,
  );
  writeFileSync(join(wt, "fix.md"), "fix\n");
  ok(wt, "add", "-A");
  ok(wt, "commit", "-q", "-m", "fix");
  ok(wt, "push", "-q", "-u", "origin", "fix");
  assert.equal(branchOf(dir), "main");
});

test("a new branch started from the local default branch starts at origin's, fetched now", () => {
  const dir = repo();
  const tip = landOnOrigin(dir);
  for (
    const [c, name] of [["git checkout -b a main", "a"], [
      "git switch -c b main",
      "b",
    ]]
  ) {
    const cmd = hookOn(dir, c as string).hookSpecificOutput?.updatedInput
      ?.command;
    assert.ok(cmd, c);
    assert.equal(shell(dir, cmd).status, 0);
    assert.equal(
      ok(join(dir, ".worktrees", name as string), "rev-parse", "HEAD"),
      tip,
      c,
    );
  }
});

test("a new branch started from origin's default branch starts at its tip, fetched now", () => {
  const dir = repo();
  const tip = landOnOrigin(dir);
  for (
    const [c, name] of [["git switch -c a origin/main", "a"], [
      "git checkout -b b refs/remotes/origin/main",
      "b",
    ]]
  ) {
    const cmd = hookOn(dir, c as string).hookSpecificOutput?.updatedInput
      ?.command;
    assert.ok(cmd, c);
    assert.equal(shell(dir, cmd).status, 0);
    assert.equal(
      ok(join(dir, ".worktrees", name as string), "rev-parse", "HEAD"),
      tip,
      c,
    );
  }
});

test("a new branch with no start point, made while the main checkout is on another branch, starts there, as git does", () => {
  const dir = repo();
  ok(dir, "switch", "-q", "-c", "parent");
  writeFileSync(join(dir, "parent.md"), "parent\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "parent");
  const parent = ok(dir, "rev-parse", "HEAD");
  landOnOrigin(dir);
  const cmd = hookOn(dir, "git switch -c child").hookSpecificOutput
    ?.updatedInput?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(
    ok(join(dir, ".worktrees", "child"), "rev-parse", "HEAD"),
    parent,
  );
});

test("--no-track with no start point starts at origin's default branch, fetched now", () => {
  const dir = repo();
  const tip = landOnOrigin(dir);
  const cmd = hookOn(dir, "git switch -c fix --no-track").hookSpecificOutput
    ?.updatedInput?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(ok(join(dir, ".worktrees", "fix"), "rev-parse", "HEAD"), tip);
});

test("a start point other than the default branch stays as named, since it may be a stack's parent", () => {
  const dir = repo();
  ok(dir, "branch", "parent");
  landOnOrigin(dir);
  const parent = ok(dir, "rev-parse", "parent");
  const cmd = hookOn(dir, "git switch -c child parent").hookSpecificOutput
    ?.updatedInput?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(
    ok(join(dir, ".worktrees", "child"), "rev-parse", "HEAD"),
    parent,
  );
});

test("offline, a new branch starts at origin's default branch as last fetched, when the clone knows which branch that is", () => {
  const dir = repo();
  ok(dir, "remote", "set-head", "origin", "main");
  writeFileSync(join(dir, "local.md"), "unpushed\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "unpushed on main");
  const known = ok(dir, "rev-parse", "origin/main");
  rmSync(dir + ".git", { recursive: true, force: true });
  const out = hookOn(dir, "git switch -c fix").hookSpecificOutput;
  assert.ok(out?.updatedInput?.command);
  assert.equal(shell(dir, out.updatedInput.command).status, 0);
  assert.equal(ok(join(dir, ".worktrees", "fix"), "rev-parse", "HEAD"), known);
  assert.match(out?.additionalContext ?? "", /as last fetched/);
});

test("offline, with no record of origin's default branch, a new branch starts where git would", () => {
  const dir = repo();
  writeFileSync(join(dir, "local.md"), "unpushed\n");
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", "unpushed on main");
  const head = ok(dir, "rev-parse", "HEAD");
  rmSync(dir + ".git", { recursive: true, force: true });
  const cmd = hookOn(dir, "git switch -c fix").hookSpecificOutput?.updatedInput
    ?.command;
  assert.ok(cmd);
  assert.equal(shell(dir, cmd).status, 0);
  assert.equal(ok(join(dir, ".worktrees", "fix"), "rev-parse", "HEAD"), head);
});

test("git checkout -B and git switch -C on the current branch in the main checkout are refused", () => {
  const dir = repo();
  writeFileSync(join(dir, "two.txt"), "two\n");
  ok(dir, "add", "two.txt");
  ok(dir, "commit", "-q", "-m", "two");
  for (
    const cmd of [
      "git checkout -B main HEAD~1",
      "git switch -C main HEAD~1",
      "git checkout -B main origin/main",
    ]
  ) {
    const out = hookOn(dir, cmd);
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", cmd);
  }
});

test("wrapped, expanded and trailing-dash forms are caught", () => {
  const dir = repo();
  ok(dir, "branch", "feat");
  for (
    const cmd of [
      "git checkout feat --",
      "/usr/bin/git checkout feat",
      "env git checkout feat",
      "timeout 30 git switch feat",
      "git checkout $BR",
      'git checkout "$BR"',
      "git checkout $(git rev-parse feat)",
      "sh -c 'git switch feat'",
      "rtk git switch feat",
      "rtk -v proxy git checkout feat",
      "rtk err git switch feat",
      "rtk run git checkout feat",
      "rtk run -c 'git switch feat'",
      "timeout 5 sh -c 'git switch feat'",
    ]
  ) {
    assert.notDeepEqual(hookOn(dir, cmd), {}, cmd);
  }
  assert.equal(branchOf(dir), "main");
});

test("heredocs, line continuations and blocks read as the shell reads them", () => {
  const dir = repo();
  ok(dir, "branch", "feat");
  for (
    const cmd of [
      "git checkout feat && cat <<EOF\ndon't\nEOF",
      "cat <<'EOF' > /dev/null\nit's\nEOF\ngit checkout feat",
      "git checkout \\\n  feat",
      "{ git checkout feat; }",
      "if true; then git checkout feat; fi",
      "for b in feat; do git checkout $b; done",
      "git checkout @{-1}",
      "cd nowhere 2>/dev/null; git checkout feat",
      "git checkout 'feat",
    ]
  ) {
    assert.notDeepEqual(hookOn(dir, cmd), {}, cmd);
  }
  assert.deepEqual(hookOn(dir, "cat <<EOF\ngit checkout feat\nEOF"), {});
  assert.equal(branchOf(dir), "main");
});

test("a branch change after other commands is rewritten in place", () => {
  const dir = repo();
  ok(dir, "branch", "feat");
  for (
    const [cmd, name] of [
      ["git fetch -q && git checkout feat", "feat"],
      ["git checkout \\\n  -b n4", "n4"],
      ["if true; then git switch -c n5; fi", "n5"],
    ]
  ) {
    const out = hookOn(dir, cmd as string).hookSpecificOutput?.updatedInput
      ?.command;
    assert.ok(out, cmd);
    const r = shell(dir, out, "git branch --show-current");
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, new RegExp(`${name}\\s*$`), cmd);
  }
  assert.equal(branchOf(dir), "main");
});

test("a guard that breaks lets the command through", () => {
  assert.deepEqual(hookOn(scratch, "git switch -c fix", "Bash"), {});
  const r = spawnSync(runTs, ["--hook", hook], {
    env,
    input: "not json",
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("a branch change it cannot rewrite is refused with the worktree steer", () => {
  const dir = repo();
  for (
    const cmd of [
      "git switch -c fix | cat",
      "git switch --detach HEAD",
      "git checkout HEAD~0",
      "git switch -",
      "git switch --orphan fresh",
      "git switch -c $NAME",
    ]
  ) {
    const out = hookOn(dir, cmd).hookSpecificOutput;
    assert.equal(out?.permissionDecision, "deny", cmd);
    assert.match(out?.permissionDecisionReason ?? "", /git worktree add/, cmd);
  }
  assert.equal(branchOf(dir), "main");
  assert.ok(!existsSync(join(dir, ".worktrees", "fix")));
});

test("when the shell cannot make the worktree, the command stops and steers to the agent's own worktree tool", () => {
  const dir = repo();
  ok(dir, "branch", "other");
  // As under Claude Code's sandbox, which keeps the agent's shell from
  // writing to .git/worktrees/.
  const locked = join(dir, ".git", "worktrees");
  mkdirSync(locked);
  chmodSync(locked, 0o555);
  try {
    for (
      const cmd of [
        "git switch -c fix; echo ran > after.txt",
        "git checkout -b fix origin/main && echo ran > after.txt",
        "git checkout other\necho ran > after.txt",
      ]
    ) {
      const out = hookOn(dir, cmd).hookSpecificOutput?.updatedInput?.command;
      assert.ok(out, cmd);
      const r = shell(dir, out);
      assert.notEqual(r.status, 0, cmd);
      assert.match(r.out, /EnterWorktree/, cmd);
      assert.ok(!existsSync(join(dir, "after.txt")), `${cmd}: the rest ran`);
      assert.equal(
        ok(dir, "branch", "--list", "fix"),
        "",
        `${cmd}: a branch was left`,
      );
      assert.ok(!existsSync(join(dir, ".worktrees", "fix")), cmd);
      assert.equal(branchOf(dir), "main");
    }
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("a new branch that already exists passes, so git refuses it itself", () => {
  const dir = repo();
  ok(dir, "branch", "fix");
  assert.deepEqual(hookOn(dir, "git switch -c fix"), {});
  assert.deepEqual(hookOn(dir, "git checkout -b fix"), {});
});

test("when git cannot make the branch inside the new worktree, the worktree goes and the rest does not run", () => {
  const dir = repo();
  ok(dir, "branch", "a");
  const cmd = hookOn(dir, "git switch -c a/b; echo ran > after.txt")
    .hookSpecificOutput?.updatedInput?.command;
  assert.ok(cmd);
  const r = shell(dir, cmd);
  assert.notEqual(r.status, 0, r.out);
  assert.ok(!existsSync(join(dir, "after.txt")), "the rest ran");
  assert.ok(!existsSync(join(dir, ".worktrees", "a")), "a worktree was left");
  assert.doesNotMatch(ok(dir, "worktree", "list"), /\.worktrees/);
});

test("--track with no start point tracks the current branch, as git does", () => {
  const dir = repo();
  const cmd = hookOn(dir, "git switch --track -c t").hookSpecificOutput
    ?.updatedInput?.command;
  assert.ok(cmd);
  const r = shell(dir, cmd);
  assert.equal(r.status, 0, r.out);
  assert.equal(
    ok(
      join(dir, ".worktrees", "t"),
      "rev-parse",
      "--abbrev-ref",
      "@{upstream}",
    ),
    "main",
  );
});

test("a branch change inside a subshell is refused", () => {
  const dir = repo();
  for (
    const cmd of [
      "(git switch -c s; echo in); echo out",
      "( git checkout -b s )",
    ]
  ) {
    assert.equal(
      hookOn(dir, cmd).hookSpecificOutput?.permissionDecision,
      "deny",
      cmd,
    );
  }
});

test("a start point git cannot find passes, so git refuses it itself", () => {
  const dir = repo();
  assert.deepEqual(hookOn(dir, "git switch -c f nonexist"), {});
  assert.deepEqual(hookOn(dir, "git checkout -b f nonexist"), {});
});

// A stand-in gh on PATH, so the commands run with no forge or network.
function withGh(dir: string): Record<string, string | undefined> {
  const bin = join(dir + ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho '#7 a pull request'\n");
  chmodSync(join(bin, "gh"), 0o755);
  return { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

test("Slice 3: a command run from the main checkout that changes nothing there passes and runs", () => {
  const dir = repo();
  const away = join(scratch, `away${n++}`);
  mkdirSync(away);
  writeFileSync(join(away, "a"), "a\n");
  const runs = (cmd: string) => {
    assert.deepEqual(hookOn(dir, cmd, "Bash", "s3"), {}, cmd);
    const r = spawnSync("bash", ["-c", cmd], {
      cwd: dir,
      env: withGh(dir),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, cmd + r.stdout + r.stderr);
    return r.stdout;
  };
  assert.match(runs("gh pr list"), /#7 a pull request/);
  runs(`cd ${away} && cp a b`);
  assert.ok(existsSync(join(away, "b")));
  runs("frobnicate-not-a-tool --all || true");
  for (const cmd of ["gh pr list > notes.txt", "gh pr list | tee notes.txt"]) {
    const out = hookOn(dir, cmd, "Bash", "s3").hookSpecificOutput;
    assert.equal(out?.permissionDecision, "deny", cmd);
    assert.match(out?.permissionDecisionReason ?? "", /main checkout/, cmd);
  }
  assert.ok(!existsSync(join(dir, "notes.txt")));
});

test("Slice 3: git symbolic-ref reading a ref passes, and setting or deleting one is still refused", () => {
  const dir = repo();
  ok(dir, "remote", "set-head", "origin", "main");
  for (
    const cmd of [
      "git symbolic-ref --short refs/remotes/origin/HEAD",
      "git symbolic-ref -q HEAD",
      // The base-branch lookup a planning agent runs first.
      "git remote -v; git fetch --prune origin 2>&1; git symbolic-ref --short refs/remotes/origin/HEAD 2>&1 || { git remote set-head origin --auto && git symbolic-ref --short refs/remotes/origin/HEAD; }; git log --oneline",
    ]
  ) assert.deepEqual(hookOn(dir, cmd, "Bash", "s3"), {}, cmd);
  for (
    const cmd of [
      "git symbolic-ref HEAD refs/heads/other",
      "git symbolic-ref -m why HEAD refs/heads/other",
      "git symbolic-ref --delete refs/remotes/origin/HEAD",
      "git symbolic-ref -d HEAD",
    ]
  ) {
    assert.equal(
      hookOn(dir, cmd, "Bash", "s3").hookSpecificOutput?.permissionDecision,
      "deny",
      cmd,
    );
  }
});

test("Slice 4: a session in its worktree removes a kept fixture repo under the temp folder", () => {
  const own = repo();
  ok(own, "worktree", "add", "-q", "-b", "w", join(".worktrees", "w"));
  const wt = join(own, ".worktrees", "w");
  assert.deepEqual(hookOn(wt, "touch claimed.txt", "Bash", "s4a"), {});
  const fixture = repo();
  const cmd = `rm -rf ${fixture}`;
  assert.deepEqual(hookOn(wt, cmd, "Bash", "s4a"), {}, cmd);
  assert.equal(shell(wt, cmd).status, 0);
  assert.ok(!existsSync(fixture));
});

test("Slice 4: a session started in a temp fixture still gets the worktree on git switch -c, and its main checkout stays guarded", () => {
  const fixture = repo();
  const out = hookOn(fixture, "git switch -c fix", "Bash", "s4b")
    .hookSpecificOutput;
  assert.match(out?.updatedInput?.command ?? "", /worktree add/);
  const w = hookOn(fixture, "touch y.txt", "Bash", "s4b").hookSpecificOutput;
  assert.equal(w?.permissionDecision, "deny");
  assert.match(w?.permissionDecisionReason ?? "", /main checkout/);
});

// A main checkout, the session's own worktree .worktrees/w, which it has
// claimed, and a clean leftover worktree .worktrees/old.
function leftover(session: string) {
  const top = repo();
  ok(top, "worktree", "add", "-q", "-b", "w", join(".worktrees", "w"));
  ok(top, "worktree", "add", "-q", "-b", "old", join(".worktrees", "old"));
  const wt = join(top, ".worktrees", "w");
  assert.deepEqual(hookOn(wt, "touch claimed.txt", "Bash", session), {});
  return { top, wt, old: join(top, ".worktrees", "old") };
}

test("Slice 5: a session removes a clean leftover worktree no live session holds", () => {
  const { wt, old } = leftover("s5a");
  const cmd = `git worktree remove ${old}`;
  assert.deepEqual(hookOn(wt, cmd, "Bash", "s5a"), {}, cmd);
  const r = shell(wt, cmd);
  assert.equal(r.status, 0, r.out);
  assert.ok(!existsSync(old));
});

test("Slice 5: a leftover holding only gitignored files or nested .git is removed; tracked edit plus gitignored is refused", () => {
  for (
    const [name, setUp] of [
      ["ignored-file", (l: ReturnType<typeof leftover>) => {
        writeFileSync(join(l.top, ".git", "info", "exclude"), "*.log\n");
        writeFileSync(join(l.old, "run.log"), "x\n");
      }],
      ["ignored-nested-git", (l: ReturnType<typeof leftover>) => {
        writeFileSync(join(l.top, ".git", "info", "exclude"), "vendor/\n");
        mkdirSync(join(l.old, "vendor"), { recursive: true });
        ok(join(l.old, "vendor"), "init", "-q");
      }],
    ] as const
  ) {
    const l = leftover(`s5-${name}`);
    setUp(l);
    const cmd = `git worktree remove ${l.old}`;
    assert.deepEqual(hookOn(l.wt, cmd, "Bash", `s5-${name}`), {}, name);
    const r = shell(l.wt, cmd);
    assert.equal(r.status, 0, `${name}: ${r.out}`);
    assert.ok(!existsSync(l.old), name);
  }

  const l = leftover("s5-tracked-and-ignored");
  writeFileSync(join(l.top, ".git", "info", "exclude"), "*.log\n");
  writeFileSync(join(l.old, "run.log"), "x\n");
  writeFileSync(join(l.old, "README.md"), "changed\n");
  const cmd = `git worktree remove ${l.old}`;
  const out = hookOn(l.wt, cmd, "Bash", "s5-tracked-and-ignored")
    .hookSpecificOutput;
  assert.equal(out?.permissionDecision, "deny");
  assert.match(out?.permissionDecisionReason ?? "", /worktree remove --force/);
  assert.ok(existsSync(l.old));
});

test("Slice 5: a leftover with work in it, locked or forced is refused, naming the person's command", () => {
  const cases: [string, (l: ReturnType<typeof leftover>) => string, RegExp][] =
    [
      ["untracked", (l) => {
        writeFileSync(join(l.old, "new.txt"), "x\n");
        return `git worktree remove ${l.old}`;
      }, /worktree remove --force/],
      ["uncommitted", (l) => {
        writeFileSync(join(l.old, "README.md"), "changed\n");
        return `git worktree remove ${l.old}`;
      }, /worktree remove --force/],
      ["locked", (l) => {
        ok(l.top, "worktree", "lock", l.old);
        return `git worktree remove ${l.old}`;
      }, /worktree remove --force --force/],
      [
        "forced",
        (l) => `git worktree remove --force ${l.old}`,
        /worktree remove --force/,
      ],
    ];
  for (const [name, setUp, steer] of cases) {
    const l = leftover(`s5-${name}`);
    const cmd = setUp(l);
    const out = hookOn(l.wt, cmd, "Bash", `s5-${name}`).hookSpecificOutput;
    assert.equal(out?.permissionDecision, "deny", name);
    assert.match(out?.permissionDecisionReason ?? "", steer, name);
    assert.ok(existsSync(l.old), name);
  }
});

test("Slice 5: a leftover worktree already missing on disk may be removed", () => {
  const l = leftover("s5-missing");
  rmSync(l.old, { recursive: true, force: true });
  const cmd = `git worktree remove ${l.old}`;
  assert.deepEqual(hookOn(l.wt, cmd, "Bash", "s5-missing"), {}, cmd);
});

test("Slice 6: a rewritten branch change names git -C on the new worktree", () => {
  const dir = repo();
  const wt = join(dir, ".worktrees", "feat");
  const out =
    hookOn(dir, "git switch -c feat", "Bash", "s6").hookSpecificOutput;
  assert.match(out?.additionalContext ?? "", new RegExp(`git -C ${wt}`));
});

test("Slice 6: after a rewritten branch change, git commit in the main checkout is refused naming git -C, which lands on the new branch", () => {
  const dir = repo();
  const wt = join(dir, ".worktrees", "feat");
  const out =
    hookOn(dir, "git switch -c feat", "Bash", "s6").hookSpecificOutput;
  const made = shell(dir, out?.updatedInput?.command ?? "false");
  assert.equal(made.status, 0, made.out);
  const commit = "git commit -q --allow-empty -m two";
  const refused = hookOn(dir, commit, "Bash", "s6").hookSpecificOutput;
  assert.equal(refused?.permissionDecision, "deny");
  assert.match(
    refused?.permissionDecisionReason ?? "",
    new RegExp(`git -C ${wt}`),
  );
  const there = `git -C ${wt} commit -q --allow-empty -m two`;
  assert.deepEqual(hookOn(dir, there, "Bash", "s6"), {});
  assert.equal(shell(dir, there).status, 0);
  assert.equal(ok(wt, "log", "-1", "--format=%s"), "two");
  assert.equal(ok(wt, "branch", "--show-current"), "feat");
  assert.equal(ok(dir, "log", "-1", "--format=%s"), "one");
  assert.equal(branchOf(dir), "main");
});

test("Slice 6: a rewrite whose worktree was never made names no worktree", () => {
  const dir = repo();
  hookOn(dir, "git switch -c feat", "Bash", "s6-none");
  const refused =
    hookOn(dir, "git commit -q --allow-empty -m x", "Bash", "s6-none")
      .hookSpecificOutput;
  assert.equal(refused?.permissionDecision, "deny");
  assert.doesNotMatch(refused?.permissionDecisionReason ?? "", /git -C/);
});

test("Slice 6: another session's rewrite is not this session's worktree", () => {
  const dir = repo();
  const out = hookOn(dir, "git switch -c feat", "Bash", "s6-other")
    .hookSpecificOutput;
  assert.equal(shell(dir, out?.updatedInput?.command ?? "false").status, 0);
  const refused =
    hookOn(dir, "git commit -q --allow-empty -m x", "Bash", "s6-me")
      .hookSpecificOutput;
  assert.equal(refused?.permissionDecision, "deny");
  assert.doesNotMatch(refused?.permissionDecisionReason ?? "", /git -C/);
});

test("Slice 1: mkdir+cd tracking passes created paths and -p ancestors, and leaves dir unchanged across || or uncreated dirs", () => {
  const dir = repo();
  const base = join(scratch, `mkdir-cd-${Date.now()}`);
  const sub = join(base, "sim", "sub");
  const parent = join(base, "sim");
  assert.deepEqual(
    hookOn(dir, `mkdir -p ${sub} && cd ${sub} && echo x > f`, "Bash", "s1-mk"),
    {},
  );
  assert.deepEqual(
    hookOn(
      dir,
      `mkdir -p ${sub} && cd ${parent} && echo x > f`,
      "Bash",
      "s1-mk",
    ),
    {},
  );
  assert.equal(
    hookOn(
      dir,
      `mkdir ${parent} || cd ${parent} && echo x > f`,
      "Bash",
      "s1-mk",
    )
      .hookSpecificOutput?.permissionDecision,
    "deny",
  );
  assert.equal(
    hookOn(dir, `cd ${base}/missing && echo x > f`, "Bash", "s1-mk")
      .hookSpecificOutput?.permissionDecision,
    "deny",
  );
  assert.equal(
    hookOn(
      dir,
      `mkdir ${base}/missing/sub && cd ${base}/missing/sub && echo x > f`,
      "Bash",
      "s1-mk",
    )
      .hookSpecificOutput?.permissionDecision,
    "deny",
  );
});
