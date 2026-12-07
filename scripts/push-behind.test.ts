// Checks hermetic's push check against real repos with a bare origin: a push
// of a branch that lacks the tip of origin's default branch is refused with
// what landed, and every other push runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide } from "../plugins/hermetic/lib/push-behind.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-push.")));
after(() => rmSync(scratch, { recursive: true, force: true }));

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
// decide() runs git in this process, so it reads the same config.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
});

const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};
const commit = (dir: string, path: string, text: string, msg: string) => {
  writeFileSync(join(dir, path), text);
  ok(dir, "add", "-A");
  ok(dir, "commit", "-q", "-m", msg);
};

let n = 0;
// A clone on branch fix, one commit past main. landed() puts a commit on
// origin's main from another clone, so the clone's fix lacks its tip.
function repo() {
  const base = join(scratch, `r${n++}`);
  const origin = base + ".git";
  const seed = base + "-seed";
  const dir = base + "-work";
  ok(scratch, "init", "-q", "--bare", "-b", "main", origin);
  ok(scratch, "init", "-q", "-b", "main", seed);
  commit(seed, "README.md", "one\n", "one");
  ok(seed, "remote", "add", "origin", origin);
  ok(seed, "push", "-q", "origin", "main");
  ok(scratch, "clone", "-q", origin, dir);
  ok(dir, "switch", "-q", "-c", "fix");
  commit(dir, "parse.py", "def parse(): pass\n", "Add parse");
  ok(dir, "push", "-q", "-u", "origin", "fix");
  const landed = (path: string, msg: string) => {
    ok(seed, "pull", "-q", "origin", "main");
    commit(seed, path, msg + "\n", msg);
    ok(seed, "push", "-q", "origin", "main");
  };
  return { dir, origin, seed, landed };
}

const tipOf = (dir: string, ref: string) =>
  ok(dir, "ls-remote", "origin", ref).split(/\s/)[0];

type ClaudeOut = {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
};
function claudeHook(cwd: string, command: string): ClaudeOut {
  const r = spawnSync(runTs, [
    "--hook",
    join(plugin, "hooks", "push-behind.ts"),
  ], {
    cwd,
    env,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      cwd,
    }),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const text = r.stdout.trim();
  return text ? JSON.parse(text) as ClaudeOut : {};
}
function agyHook(
  cwd: string,
  tool: string,
  args: Record<string, unknown>,
): { decision?: string; reason?: string; overwrite?: Record<string, string> } {
  const r = spawnSync(
    runTs,
    ["--hook", join(plugin, "hooks", "antigravity.ts"), "PreToolUse"],
    {
      cwd,
      env,
      input: JSON.stringify({
        conversationId: "c1",
        cwd,
        toolCall: { name: tool, args },
      }),
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
}

test("a push of a branch that lacks origin/main's tip is refused, naming each landed commit, and origin keeps the old tip", () => {
  const r = repo();
  r.landed("style.md", "Retire oldParse");
  const before = tipOf(r.dir, "refs/heads/fix");
  commit(r.dir, "parse.py", "def parse(): return 1\n", "Parse returns one");
  const out = claudeHook(r.dir, "git push").hookSpecificOutput;
  assert.equal(out?.permissionDecision, "deny");
  assert.match(out?.permissionDecisionReason ?? "", /Retire oldParse/);
  assert.match(out?.permissionDecisionReason ?? "", /rebase/);
  assert.match(out?.permissionDecisionReason ?? "", /--force-with-lease=fix:/);
  assert.equal(tipOf(r.dir, "refs/heads/fix"), before);
});

test("when main changed only files the branch never touched, the refusal says Disjoint: no shared file", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const v = decide("git push origin fix", r.dir);
  assert.equal(v.kind, "refuse");
  assert.match(
    v.kind === "refuse" ? v.message : "",
    /Disjoint: no shared file/,
  );
});

test("when both sides changed a file, the refusal names it", () => {
  const r = repo();
  r.landed("parse.py", "Rewrite parse");
  const v = decide("git push", r.dir);
  assert.equal(v.kind, "refuse");
  assert.match(v.kind === "refuse" ? v.message : "", /parse\.py/);
  assert.doesNotMatch(v.kind === "refuse" ? v.message : "", /Disjoint/);
});

test("with origin unreachable, the push runs and the agent is told it was not checked", () => {
  const r = repo();
  renameSync(r.origin, r.origin + ".gone");
  const out = claudeHook(r.dir, "git push").hookSpecificOutput;
  assert.equal(out?.permissionDecision, undefined);
  assert.match(out?.additionalContext ?? "", /not checked/);
});

test("a push of a branch that holds origin/main's tip runs unchanged", () => {
  const r = repo();
  assert.deepEqual(claudeHook(r.dir, "git push"), {});
  r.landed("style.md", "Style guide");
  ok(r.dir, "fetch", "-q", "origin");
  ok(r.dir, "rebase", "-q", "origin/main");
  assert.deepEqual(claudeHook(r.dir, "git push --force-with-lease"), {});
});

test("a remote that never answers lets the push through within 15 seconds", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const hang = join(scratch, "hang.sh");
  writeFileSync(hang, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(hang, 0o755);
  ok(r.dir, "config", "remote.origin.uploadpack", hang);
  const t = Date.now();
  const out = claudeHook(r.dir, "git push").hookSpecificOutput;
  assert.ok(Date.now() - t < 15000, `took ${Date.now() - t} ms`);
  assert.equal(out?.permissionDecision, undefined);
  assert.match(out?.additionalContext ?? "", /not checked/);
});

test("the default branch itself, a delete, a dry run and another remote pass", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  ok(r.dir, "remote", "add", "fork", r.origin);
  for (
    const c of [
      "git push origin main",
      "git push origin HEAD:main",
      "git push origin --delete fix",
      "git push origin :fix",
      "git push -n origin fix",
      "git push fork fix",
      "git push --all origin",
      "git push --tags",
      'git push origin "$B"',
      "git status",
    ]
  ) assert.equal(decide(c, r.dir).kind, "pass", c);
});

test("pushes the main-checkout parser reads are refused too: refspecs, -C, cd, wrappers and sh -c", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const up = dirname(r.dir);
  const name = r.dir.slice(up.length + 1);
  for (
    const [c, cwd] of [
      ["git push origin HEAD", r.dir],
      ["git push origin fix:fix", r.dir],
      ["git push origin +HEAD:refs/heads/fix", r.dir],
      ["git push -u origin fix", r.dir],
      [`git -C ${name} push`, up],
      [`cd ${name} && git push`, up],
      ["env A=1 timeout 60 git push", r.dir],
      ["sh -c 'git push origin fix'", r.dir],
      ["rtk git push origin fix", r.dir],
      ["rtk proxy git push origin fix", r.dir],
      ["rtk summary git push origin fix", r.dir],
      ["rtk run -c 'git push origin fix'", r.dir],
      ["git commit -q --allow-empty -m x && git push", r.dir],
    ]
  ) assert.equal(decide(c as string, cwd as string).kind, "refuse", c);
});

test("under Antigravity's event form, a push of a branch that lacks origin/main's tip is denied", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const out = agyHook(r.dir, "run_command", { CommandLine: "git push" });
  assert.equal(out.decision, "deny");
  assert.match(out.reason ?? "", /Style guide/);
  assert.deepEqual(
    agyHook(r.dir, "run_command", { CommandLine: "git status" }),
    { decision: "ask" },
  );
});

test("under Antigravity's event form, a branch change in the main checkout is denied with a worktree steer", () => {
  const r = repo();
  ok(r.dir, "switch", "-q", "main");
  const out = agyHook(r.dir, "run_command", { CommandLine: "git switch -c x" });
  assert.equal(out.decision, "deny");
  assert.match(out.reason ?? "", /worktree add/);
});

test("abbreviated and bundled forms of a delete or a dry run pass, as git reads them", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  for (
    const c of [
      "git push --del origin fix",
      "git push --dry origin fix",
      "git push -nf origin fix",
      "git push -fd origin fix",
    ]
  ) assert.equal(decide(c, r.dir).kind, "pass", c);
});

test("--repo names the remote only when no repository follows the options, as git reads it", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  ok(r.dir, "remote", "add", "fork", r.origin);
  assert.equal(decide("git push --repo=origin", r.dir).kind, "refuse");
  assert.equal(decide("git push --repo=origin fork fix", r.dir).kind, "pass");
});

test("a cd inside a subshell does not move the push that follows it", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const other = join(scratch, `elsewhere${n++}`);
  ok(scratch, "init", "-q", other);
  assert.equal(
    decide(`(cd ${other} && true); git push origin fix`, r.dir).kind,
    "refuse",
  );
});

test("the refusal's steps, followed as written, bring the named branch up to date, and can be followed twice", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  ok(r.dir, "switch", "-q", "main");
  const steps = (v: ReturnType<typeof decide>) =>
    v.kind === "refuse" ? v.message : "";
  // The git command a numbered step gives.
  const step = (msg: string, n: number) => {
    const line = msg.split("\n").find((l) => l.startsWith(n + ". ")) ?? "";
    return /git [^,]*?(?=\.?$|, )/.exec(line)?.[0] ?? "";
  };
  const sh = (cwd: string, cmd: string) => {
    const x = spawnSync("sh", ["-c", cmd], { cwd, env, encoding: "utf8" });
    assert.equal(x.status, 0, cmd + "\n" + x.stdout + x.stderr);
  };
  // The branch is checked out nowhere: step 0 adds a worktree on it.
  let msg = steps(decide("git push origin fix", r.dir));
  const add = /git worktree add (\S+) fix, then cd (\S+)\./.exec(msg);
  assert.ok(add, msg);
  sh(r.dir, "git worktree add " + add[1] + " fix");
  const wt = add[2] as string;
  // Now it is checked out there: step 0 points at that worktree instead.
  msg = steps(decide("git push origin fix", r.dir));
  assert.ok(msg.includes("fix is checked out in " + wt), msg);
  sh(wt, step(msg, 1));
  sh(wt, step(msg, 1));
  sh(wt, "git rebase -q origin/main");
  sh(wt, step(msg, 5));
  sh(wt, step(msg, 6));
  assert.equal(decide("git push origin fix", r.dir).kind, "pass");
});

test("a refusal for a push of a commit that is no branch can be followed as written", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  ok(r.dir, "switch", "-q", "main");
  const sha = spawnSync("git", ["rev-parse", "fix"], {
    cwd: r.dir,
    env,
    encoding: "utf8",
  }).stdout.trim();
  const v = decide(`git push origin ${sha}:fix`, r.dir);
  const msg = v.kind === "refuse" ? v.message : "";
  const step = (n: number) => {
    const line = msg.split("\n").find((l) => l.startsWith(n + ". ")) ?? "";
    return /git [^,]*?(?=\.?$|, )/.exec(line)?.[0] ?? "";
  };
  const sh = (cwd: string, cmd: string) => {
    const x = spawnSync("sh", ["-c", cmd], { cwd, env, encoding: "utf8" });
    assert.equal(x.status, 0, cmd + "\n" + x.stdout + x.stderr);
  };
  const add = /(git worktree add --detach \S+ \S+), then cd (\S+)\./.exec(msg);
  assert.ok(add, msg);
  sh(r.dir, add[1] as string);
  const wt = add[2] as string;
  sh(wt, step(1));
  sh(wt, "git rebase -q origin/main");
  sh(wt, step(5));
  sh(wt, step(6));
  assert.equal(decide("git push origin HEAD:fix", wt).kind, "pass");
});

test("under Antigravity's event form, an offline push returns decision ask with the notice preserved, not allow", () => {
  const r = repo();
  ok(r.dir, "switch", "-q", "main");
  renameSync(r.origin, r.origin + ".gone");
  const out = agyHook(r.dir, "run_command", {
    CommandLine: "git push origin fix; git status",
  });
  assert.equal(out.decision, "ask");
  assert.notEqual(out.decision, "allow");
  assert.match(String(out.reason ?? ""), /not checked/);
});

test("Slice 4: behind-push refusal prints landed-intent log, authority-table step, stacked --onto guidance within 40 lines, and fresh remote tip", () => {
  const r = repo();
  // Push fix first, then advance origin/fix from another clone without fetching locally.
  ok(r.dir, "push", "-q", "origin", "fix");
  const other = join(scratch, `other-dst-${Date.now()}`);
  ok(scratch, "clone", "-q", r.origin, other);
  ok(other, "switch", "-q", "fix");
  writeFileSync(join(other, "remote-fix.txt"), "updated\n");
  ok(other, "add", "remote-fix.txt");
  ok(other, "commit", "-q", "-m", "remote update on fix");
  ok(other, "push", "-q", "origin", "fix");
  const freshDstTip = ok(other, "rev-parse", "HEAD");
  // Land 25 commits with multi-line bodies on origin/main.
  for (let i = 0; i < 25; i++) {
    r.landed(
      `landed-${i}.txt`,
      `PR #${i}: landed change\n\nBody line 1\nBody line 2`,
    );
  }
  const v = decide("git push origin fix", r.dir);
  assert.equal(v.kind, "refuse");
  const msg = (v as { kind: "refuse"; message: string }).message;
  const lines = msg.split("\n");
  assert.ok(
    lines.length <= 40,
    `expected <= 40 lines, got ${lines.length}:\n${msg}`,
  );
  assert.match(msg, /git log --first-parent/);
  assert.match(msg, /authority|owns/i);
  assert.match(msg, /--onto origin\/main <[^>]+>/);
  assert.ok(
    msg.includes(`--force-with-lease=fix:${freshDstTip}`),
    `expected fresh remote tip ${freshDstTip} in:\n${msg}`,
  );
});

test("wrapped, quoted, bundled -o, subshell-adjacent and multi-repo pushes are still caught", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const offline = repo();
  renameSync(offline.origin, offline.origin + ".gone");
  for (
    const [c, cwd] of [
      ["sh -c -- 'git push origin fix'", r.dir],
      ["rtk run -c -- 'git push origin fix'", r.dir],
      ["git p\\ush origin fix", r.dir],
      ["git 'pu'sh origin fix", r.dir],
      ["git push -fo opt origin fix", r.dir],
      [`(ls); cd ${r.dir} && git push`, offline.dir],
      [`git -C ${offline.dir} push && git -C ${r.dir} push`, offline.dir],
      ["echo $(grep '(' f) && git push origin fix", r.dir],
      ['echo "$(echo "a b" && git push origin fix)"', r.dir],
    ]
  ) {
    assert.equal(decide(c as string, cwd as string).kind, "refuse", c);
  }
});

test("pushing to main from a worktree passes even when origin/main is ahead", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  assert.equal(decide("git push origin HEAD:main", r.dir).kind, "pass");
  assert.equal(decide("git push origin main", r.dir).kind, "pass");
});

test("Slice 1: mkdir+cd into a new subfolder of a behind repo still catches git push", () => {
  const r = repo();
  r.landed("style.md", "Style guide");
  const offline = repo();
  renameSync(offline.origin, offline.origin + ".gone");
  assert.equal(
    decide(`mkdir -p ${r.dir}/sub && cd ${r.dir}/sub && git push`, offline.dir)
      .kind,
    "refuse",
  );
  assert.equal(
    decide(`mkdir ${r.dir}/sub || cd ${r.dir}/sub && git push`, offline.dir)
      .kind,
    "notice",
  );
});
