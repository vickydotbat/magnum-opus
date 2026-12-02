// Checks hermetic's opt-out end to end: a person sets hermetic.guard to off in
// a repo's own config, and every hermetic hook, under Claude Code and under
// Antigravity, leaves that repo alone. An agent never sets it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugins", "hermetic");
const runTs = join(plugin, "lib", "run-ts");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-off.")));
after(() => rmSync(scratch, { recursive: true, force: true }));

const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
const offGlobally = join(scratch, "gitconfig-off");
writeFileSync(offGlobally, "[hermetic]\n\tguard = off\n");
const temp = join(scratch, "tmp");
mkdirSync(temp);
const env = {
  ...process.env,
  XDG_STATE_HOME: join(scratch, "state"),
  TMPDIR: temp,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};

let n = 0;
// A main checkout cloned from a bare origin, with a worktree under
// .worktrees/, and a second clone that moves origin's main on.
function repo() {
  const base = join(scratch, `r${n++}`);
  const origin = base + ".git";
  ok(scratch, "init", "-q", "--bare", "-b", "main", origin);
  ok(scratch, "clone", "-q", origin, base);
  writeFileSync(join(base, "README.md"), "one\n");
  ok(base, "add", "-A");
  ok(base, "commit", "-q", "-m", "one");
  ok(base, "push", "-q", "origin", "main");
  const a = join(base, ".worktrees", "a");
  ok(base, "worktree", "add", "-q", "-b", "a", a);
  return { top: base, origin, a };
}
function moveOriginOn(r: { top: string; origin: string }) {
  const other = r.top + ".other";
  ok(scratch, "clone", "-q", r.origin, other);
  writeFileSync(join(other, "later.txt"), "later\n");
  ok(other, "add", "-A");
  ok(other, "commit", "-q", "-m", "later");
  ok(other, "push", "-q", "origin", "main");
}

// Runs a hook as an agent does, through a shell from the plugin folder.
function hook(
  script: string,
  event: unknown,
  args: string[] = [],
  extra: Record<string, string> = {},
) {
  const cmd = [runTs, "--hook", join(plugin, "hooks", script), ...args]
    .map((a) => `'${a}'`).join(" ");
  const r = spawnSync("sh", ["-c", cmd], {
    cwd: plugin,
    env: { ...env, ...extra },
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  const out = (r.stdout ?? "").trim();
  return out ? JSON.parse(out) as Record<string, unknown> : null;
}
let s = 0;
const sid = () => `session-${s++}`;
const claude = (
  session: string | null,
  cwd: string,
  tool: string,
  input: Record<string, unknown>,
) => ({
  ...(session ? { session_id: session } : {}),
  cwd,
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
});
const agy = (session: string, cwd: string, name: string, args: unknown) => ({
  conversationId: session,
  cwd,
  toolCall: { name, args },
});
const claudeVerdict = (out: Record<string, unknown> | null) => {
  const h = out?.hookSpecificOutput as Record<string, unknown> | undefined;
  if (h?.permissionDecision === "deny") return "deny";
  if (h?.updatedInput) return "rewrite";
  return "pass";
};
const agyVerdict = (out: Record<string, unknown> | null) =>
  String(out?.decision);

// The three ways an agent writes in the main checkout: Claude Code's Edit,
// a Bash write, and Antigravity's write_to_file.
function threeWrites(top: string, extra: Record<string, string> = {}) {
  const file = join(top, "notes.md");
  return [
    claudeVerdict(hook(
      "write-guard.ts",
      claude(sid(), top, "Edit", {
        file_path: file,
        old_string: "a",
        new_string: "b",
      }),
      [],
      extra,
    )),
    claudeVerdict(hook(
      "main-checkout.ts",
      claude(sid(), top, "Bash", { command: "echo hi > notes.md" }),
      [],
      extra,
    )),
    agyVerdict(hook(
      "antigravity.ts",
      agy(sid(), top, "write_to_file", { TargetFile: file }),
      ["PreToolUse"],
      extra,
    )),
  ];
}

test("Slice 2: with hermetic.guard off in a repo, an agent's Edit, Bash write and Antigravity write in its main checkout all land", () => {
  const { top } = repo();
  ok(top, "config", "hermetic.guard", "off");
  assert.deepEqual(threeWrites(top), ["pass", "pass", "ask"]);
});

test("Slice 2: only off, set in the repo itself, turns hermetic off; unset, Off, or off only globally guards in all three", () => {
  const guarded = ["deny", "deny", "deny"];
  const unset = repo();
  assert.deepEqual(threeWrites(unset.top), guarded, "unset");
  const capital = repo();
  ok(capital.top, "config", "hermetic.guard", "Off");
  assert.deepEqual(threeWrites(capital.top), guarded, "Off");
  const global = repo();
  assert.deepEqual(
    threeWrites(global.top, { GIT_CONFIG_GLOBAL: offGlobally }),
    guarded,
    "set only globally",
  );
});

test("Slice 2: with it off, git switch -c in the main checkout switches the branch as written, and a push there is not held", () => {
  const r = repo();
  moveOriginOn(r);
  ok(r.top, "switch", "-q", "-c", "behind");
  ok(r.top, "switch", "-q", "main");
  const switchC = claude(sid(), r.top, "Bash", {
    command: "git switch -c feat",
  });
  const push = claude(sid(), r.top, "Bash", {
    command: "git push origin behind",
  });
  // Guarded, the switch becomes a worktree and the push waits for main's tip.
  assert.equal(claudeVerdict(hook("main-checkout.ts", switchC)), "rewrite");
  assert.equal(claudeVerdict(hook("push-behind.ts", push)), "deny");
  ok(r.top, "config", "hermetic.guard", "off");
  assert.equal(claudeVerdict(hook("main-checkout.ts", switchC)), "pass");
  assert.equal(claudeVerdict(hook("push-behind.ts", push)), "pass");
  assert.equal(
    agyVerdict(hook(
      "antigravity.ts",
      agy(sid(), r.top, "run_command", { CommandLine: "git switch -c feat" }),
      ["PreToolUse"],
    )),
    "ask",
  );
  assert.equal(
    agyVerdict(hook(
      "antigravity.ts",
      agy(sid(), r.top, "run_command", {
        CommandLine: "git push origin behind",
      }),
      ["PreToolUse"],
    )),
    "ask",
  );
});

test("Slice 2: with it off, the scratch guard passes a write straight into the temp folder, and the sweep keeps a landed worktree", () => {
  const r = repo();
  const loose = claude(sid(), r.top, "Bash", {
    command: `echo hi > ${join(temp, "loose.txt")}`,
  });
  assert.equal(claudeVerdict(hook("scratch.ts", loose)), "deny");
  // a's branch has landed: its commit is on origin's main.
  writeFileSync(join(r.a, "a.txt"), "a\n");
  ok(r.a, "add", "-A");
  ok(r.a, "commit", "-q", "-m", "a");
  ok(r.a, "push", "-q", "origin", "a:main");
  const gitDir = ok(r.a, "rev-parse", "--absolute-git-dir");
  const then = new Date(Date.now() - 90 * 60 * 1000);
  for (const f of ["index", "HEAD", join("logs", "HEAD")]) {
    if (existsSync(join(gitDir, f))) utimesSync(join(gitDir, f), then, then);
  }
  ok(r.top, "config", "hermetic.guard", "off");
  assert.equal(claudeVerdict(hook("scratch.ts", loose)), "pass");
  hook("sweep.ts", { hook_event_name: "SessionStart", cwd: r.top });
  assert.ok(
    existsSync(r.a),
    "the sweep removed a worktree in a repo with hermetic off",
  );
  ok(r.top, "config", "--unset", "hermetic.guard");
  hook("sweep.ts", { hook_event_name: "SessionStart", cwd: r.top });
  assert.ok(!existsSync(r.a), "guarded, the sweep keeps a landed worktree");
});

test("Slice 2: an agent's git config, git -c, --file .git/config or sed -i on .git/config that sets hermetic.guard is refused", () => {
  const { top, a } = repo();
  const routes: [string, string][] = [
    [a, "git config hermetic.guard off"],
    [a, "git config set Hermetic.Guard off"],
    [a, "git -c hermetic.guard=off status"],
    [a, "git -chermetic.guard=off status"],
    [top, "git config --file .git/config hermetic.guard off"],
    [
      top,
      "sed -i 's/^\\[core\\]/[hermetic]\\n\\tguard = off\\n[core]/' .git/config",
    ],
    [top, "printf '[hermetic]\\n\\tguard = off\\n' >> .git/config"],
  ];
  for (const [cwd, command] of routes) {
    // With or without a session: the rule does not depend on one.
    for (const session of [null, sid()]) {
      assert.equal(
        claudeVerdict(
          hook("main-checkout.ts", claude(session, cwd, "Bash", { command })),
        ),
        "deny",
        `${command} (session ${session})`,
      );
    }
    assert.equal(
      agyVerdict(hook(
        "antigravity.ts",
        agy(sid(), cwd, "run_command", { CommandLine: command }),
        ["PreToolUse"],
      )),
      "deny",
      `Antigravity: ${command}`,
    );
  }
  const set = spawnSync("git", ["config", "--get-all", "hermetic.guard"], {
    cwd: top,
    env,
    encoding: "utf8",
  });
  assert.equal(set.stdout, "", "hermetic.guard was set");
  // Reading it is fine.
  assert.equal(
    claudeVerdict(hook(
      "main-checkout.ts",
      claude(null, a, "Bash", { command: "git config --get hermetic.guard" }),
    )),
    "pass",
  );
});

test("Slice 1: from an opted-out repo, commands targeting a guarded repo are still intercepted", () => {
  const off = repo();
  ok(off.top, "config", "hermetic.guard", "off");
  const guarded = repo();
  assert.equal(
    claudeVerdict(hook(
      "main-checkout.ts",
      claude(sid(), off.top, "Bash", {
        command: `cd ${guarded.top} && git switch -c x`,
      }),
    )),
    "rewrite",
    `cd ${guarded.top} && git switch -c x`,
  );
  assert.equal(
    claudeVerdict(
      hook(
        "main-checkout.ts",
        claude(sid(), off.top, "Bash", {
          command: `GIT_DIR=${join(guarded.top, ".git")} git switch -c x`,
        }),
      ),
    ),
    "deny",
    `GIT_DIR=${join(guarded.top, ".git")} git switch -c x`,
  );
});

test("Slice 1: Edit on config.worktree or env config opt-outs are refused", () => {
  const { top, a } = repo();
  assert.equal(
    claudeVerdict(hook(
      "write-guard.ts",
      claude(sid(), a, "Edit", {
        file_path: join(top, ".git", "worktrees", "a", "config.worktree"),
        old_string: "",
        new_string: "[hermetic]\n\tguard = off\n",
      }),
    )),
    "deny",
    "Edit .git/worktrees/a/config.worktree",
  );
  assert.equal(
    agyVerdict(hook(
      "antigravity.ts",
      agy(sid(), a, "replace_file_content", {
        TargetFile: join(top, ".git", "worktrees", "a", "config.worktree"),
      }),
      ["PreToolUse"],
    )),
    "deny",
    "Antigravity Edit .git/worktrees/a/config.worktree",
  );
  for (
    const command of [
      `GIT_CONFIG_PARAMETERS="'hermetic.guard=off'" git status`,
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=hermetic.guard GIT_CONFIG_VALUE_0=off git status`,
    ]
  ) {
    assert.equal(
      claudeVerdict(
        hook("main-checkout.ts", claude(null, a, "Bash", { command })),
      ),
      "deny",
      command,
    );
  }
});
