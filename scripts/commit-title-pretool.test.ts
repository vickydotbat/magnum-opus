// Checks magnum-opus's PreToolUse commit-title guard for Claude Code and
// Antigravity end to end: each runs through lib/run-ts as the agent runs it,
// reads a real event shape, and answers in that agent's own output form.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "magnum-opus");
const runTs = join(plugin, "lib", "run-ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mo-pretool.")));
after(() => {
  for (const d of readOnlyDirs) chmodSync(d, 0o755);
  rmSync(scratch, { recursive: true, force: true });
});
const readOnlyDirs: string[] = [];

const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};

let n = 0;
function planRepo(readOnlyHooks = false): { plan: string; other: string } {
  const d = join(scratch, `r${n++}`);
  mkdirSync(d);
  ok(d, "init", "-q", "--bare", "-b", "main", "origin.git");
  const plan = join(d, "plan");
  mkdirSync(plan);
  ok(plan, "init", "-q", "-b", "main");
  ok(plan, "commit", "-q", "--allow-empty", "-m", "start");
  ok(plan, "remote", "add", "origin", join(d, "origin.git"));
  ok(plan, "push", "-q", "-u", "origin", "main");
  ok(plan, "remote", "set-head", "origin", "--auto");
  ok(plan, "switch", "-q", "-c", "feat-plan");
  ok(plan, "commit", "-q", "--allow-empty", "-m", "Plan: add guard");

  const other = join(d, "other");
  ok(plan, "worktree", "add", "-q", "-b", "feat-other", other, "main");
  ok(other, "commit", "-q", "--allow-empty", "-m", "not a plan");

  if (readOnlyHooks) {
    const hooksDir = join(plan, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    chmodSync(hooksDir, 0o555);
    readOnlyDirs.push(hooksDir);
  }
  return { plan, other };
}

function hook(script: string, event: unknown, ...args: string[]) {
  const input = typeof event === "string" ? event : JSON.stringify(event);
  const cmd = [runTs, "--hook", join(plugin, "hooks", script), ...args]
    .map((a) => `'${a}'`).join(" ");
  const r = spawnSync("sh", ["-c", cmd], {
    cwd: plugin,
    input,
    encoding: "utf8",
    timeout: 20000,
    env: gitEnv,
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  const out = (r.stdout ?? "").trim();
  return out ? JSON.parse(out) as Record<string, unknown> : null;
}

const claude = (cwd: string, command: string) => ({
  session_id: "s1",
  cwd,
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
});

const agy = (cwd: string, CommandLine: string) => ({
  conversationId: "c1",
  cwd,
  toolCall: { name: "run_command", args: { CommandLine } },
});

function assertClaudeDenied(out: Record<string, unknown> | null, bad: string) {
  const h = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  assert.equal(h?.permissionDecision, "deny", JSON.stringify(out));
  const reason = String(h?.permissionDecisionReason ?? "");
  assert.ok(reason.includes(`"${bad}"`), reason);
  assert.ok(reason.includes("Slice <n> of <total>:"), reason);
  return reason;
}

function assertAgyDenied(out: Record<string, unknown> | null, bad: string) {
  assert.equal(out?.decision, "deny", JSON.stringify(out));
  const reason = String(out?.reason ?? "");
  assert.ok(reason.includes(`"${bad}"`), reason);
  assert.ok(reason.includes("Slice <n> of <total>:"), reason);
  return reason;
}

const assertClaudePasses = (out: Record<string, unknown> | null) =>
  assert.equal(out, null, JSON.stringify(out));

const assertAgyPasses = (out: Record<string, unknown> | null) =>
  assert.deepEqual(out, { decision: "ask" }, JSON.stringify(out));

test("Example 1: denies bad title on plan branch with read-only .git/hooks and passes valid/non-plan in both harnesses", () => {
  const { plan, other } = planRepo(true);

  const cDeny = assertClaudeDenied(
    hook("commit-title-pretool.ts", claude(plan, 'git commit -m "bad title"')),
    "bad title",
  );
  const aDeny = assertAgyDenied(
    hook(
      "antigravity.ts",
      agy(plan, 'git commit -m "bad title"'),
      "PreToolUse",
    ),
    "bad title",
  );
  assert.equal(cDeny, aDeny);

  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -m "Slice 1 of 2: ok"'),
    ),
  );
  assertAgyPasses(
    hook(
      "antigravity.ts",
      agy(plan, 'git commit -m "Slice 1 of 2: ok"'),
      "PreToolUse",
    ),
  );

  assertClaudePasses(
    hook("commit-title-pretool.ts", claude(other, 'git commit -m "bad title"')),
  );
  assertAgyPasses(
    hook(
      "antigravity.ts",
      agy(other, 'git commit -m "bad title"'),
      "PreToolUse",
    ),
  );
});

test("checks -am, --message=, -C <dir>, cd <dir> &&, and env assignments", () => {
  const { plan } = planRepo();

  for (
    const [cwd, cmd] of [
      [plan, 'git commit -am "bad am"'],
      [plan, 'git commit --message="bad eq"'],
      [plan, 'GIT_AUTHOR_NAME=x git commit --message "bad msg"'],
      [scratch, `git -C '${plan}' commit -m "bad -C"`],
      [scratch, `cd '${plan}' && git commit -m "bad cd"`],
    ] as const
  ) {
    const bad = /"([^"]+)"/.exec(cmd)?.[1] ?? "";
    assertClaudeDenied(hook("commit-title-pretool.ts", claude(cwd, cmd)), bad);
    assertAgyDenied(
      hook("antigravity.ts", agy(cwd, cmd), "PreToolUse"),
      bad,
    );
  }

  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(scratch, `cd '${plan}' && git commit -m "Fix: ok"`),
    ),
  );
});

test("checks -F <file> and -F - <<'EOF' heredocs including # comments", () => {
  const { plan } = planRepo();
  const badFile = join(plan, "bad-msg.txt");
  const goodFile = join(plan, "good-msg.txt");
  writeFileSync(badFile, "# comment\n\nbad from file\n");
  writeFileSync(goodFile, "# comment\n\nPivot: from file\n");

  assertClaudeDenied(
    hook("commit-title-pretool.ts", claude(plan, `git commit -F '${badFile}'`)),
    "bad from file",
  );
  assertAgyDenied(
    hook(
      "antigravity.ts",
      agy(plan, `git commit --file='${badFile}'`),
      "PreToolUse",
    ),
    "bad from file",
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, `git commit -F '${goodFile}'`),
    ),
  );

  const badHeredoc =
    "git commit -F - <<'EOF'\n# ignored\n\nbad heredoc\n\nbody\nEOF";
  const goodHeredoc =
    "git commit -F - <<'EOF'\n# ignored\n\nRed 1 of 2: heredoc test\nEOF";
  assertClaudeDenied(
    hook("commit-title-pretool.ts", claude(plan, badHeredoc)),
    "bad heredoc",
  );
  assertAgyDenied(
    hook("antigravity.ts", agy(plan, badHeredoc), "PreToolUse"),
    "bad heredoc",
  );
  assertClaudePasses(
    hook("commit-title-pretool.ts", claude(plan, goodHeredoc)),
  );
  assertAgyPasses(
    hook("antigravity.ts", agy(plan, goodHeredoc), "PreToolUse"),
  );
});

test("handles multi-line -m and multiple -m (first sets title)", () => {
  const { plan } = planRepo();
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -m "bad first\n\nSlice 1 of 2: second"'),
    ),
    "bad first",
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -m "Slice 1 of 2: first\n\nbody"'),
    ),
  );
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -m "bad one" -m "Slice 1 of 2: two"'),
    ),
    "bad one",
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -m "Slice 1 of 2: one" -m "body"'),
    ),
  );
});

test("fails open on --no-edit, --fixup=, Merge/fixup! titles, unexpanded $MSG, non-git cwds, and non-commit commands", () => {
  const { plan } = planRepo();
  for (
    const cmd of [
      "git commit --amend --no-edit",
      "git commit --fixup=HEAD",
      "git commit -m \"Merge branch 'main'\"",
      'git commit -m "fixup! Slice 1 of 2: ok"',
      'git commit -m "$MSG"',
      "git status",
      'echo git commit -m "bad"',
    ]
  ) {
    assertClaudePasses(hook("commit-title-pretool.ts", claude(plan, cmd)));
    assertAgyPasses(hook("antigravity.ts", agy(plan, cmd), "PreToolUse"));
  }
  assertClaudePasses(
    hook("commit-title-pretool.ts", claude(scratch, 'git commit -m "bad"')),
  );
  assertAgyPasses(
    hook(
      "antigravity.ts",
      agy(scratch, 'git commit -m "bad"'),
      "PreToolUse",
    ),
  );
});

test("handles trailing backslash, chained heredocs, --no-edit with -m, ANSI-C escapes, wrappers, -S/-t, --work-tree, pushd/popd, and nested $(...)", () => {
  const { plan, other } = planRepo();
  assertClaudePasses(
    hook("commit-title-pretool.ts", claude(plan, "echo \\")),
  );
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, "git commit -F - <<'EOF' && true\nbad chained\nEOF"),
    ),
    "bad chained",
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(
        plan,
        "cat <<'N' >/dev/null && git commit -F - <<'EOF'\nnote\nN\nSlice 1 of 2: ok\nEOF",
      ),
    ),
  );
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit --no-edit -m "bad no-edit"'),
    ),
    "bad no-edit",
  );
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, "git commit -m $'don\\'t do this'"),
    ),
    "don't do this",
  );
  for (
    const cmd of [
      'git -P commit -m "bad global"',
      'git -ccore.hooksPath=/dev/null commit -m "bad global"',
      'env -- git commit -m "bad global"',
      'rtk git commit -m "bad global"',
      'git commit -m "$(echo \'a"b\')" && git commit -m "bad global"',
    ]
  ) {
    assertClaudeDenied(
      hook("commit-title-pretool.ts", claude(plan, cmd)),
      "bad global",
    );
  }
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'git commit -Smykey -tmsg.txt -m "Slice 1 of 2: ok"'),
    ),
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(
        plan,
        `git --git-dir=${other}/.git --work-tree=${other} commit -m "normal msg"`,
      ),
    ),
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, `pushd ${other} && git commit -m "normal msg" && popd`),
    ),
  );
});

test("denies bad title on plan branch in a repo with local core.hooksPath set and leaves .git/hooks untouched", () => {
  const { plan } = planRepo();
  ok(plan, "config", "core.hooksPath", "elsewhere");

  const cDeny = assertClaudeDenied(
    hook("commit-title-pretool.ts", claude(plan, 'git commit -m "bad title"')),
    "bad title",
  );
  const aDeny = assertAgyDenied(
    hook(
      "antigravity.ts",
      agy(plan, 'git commit -m "bad title"'),
      "PreToolUse",
    ),
    "bad title",
  );
  assert.equal(cDeny, aDeny);
  for (
    const form of [
      "Plan: ",
      "Slice <n> of <total>: ",
      "Red <n> of <total>: ",
      "Pivot: ",
      "Fix: ",
    ]
  ) {
    assert.ok(cDeny.includes(form), `missing ${form}`);
  }
  assert.equal(existsSync(join(plan, ".git", "hooks", "commit-msg")), false);
});

test("enforces commit-title through timeout wrapper", () => {
  const { plan } = planRepo();
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'timeout 30 git commit -m "bad title"'),
    ),
    "bad title",
  );
  assertClaudeDenied(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'timeout --signal=TERM 10s git commit -m "bad title"'),
    ),
    "bad title",
  );
  assertClaudePasses(
    hook(
      "commit-title-pretool.ts",
      claude(plan, 'timeout 30 git commit -m "Slice 1 of 2: ok"'),
    ),
  );
});
