// The front-to-back run's state and its push check. scripts/eval
// --front-to-back runs each plugin's front-to-back cases on a commit's own
// plugins, exported from the commit, and records a pass for that commit's
// plugins tree in the repo's git folder. A push that changes a plugin's hooks
// or lib then goes through only when a pass is recorded for the plugins tree
// it pushes.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

// The paths whose change waits for a run: each plugin's hooks, its lib, and
// Antigravity's hooks.json at the plugin's root.
export const TRIGGER = /^plugins\/[^/]+\/(hooks\/|lib\/|hooks\.json$)/;
const ZERO = /^0+$/;
const MARK =
  "# magnum-opus front-to-back push check: scripts/check wrote it, and rewrites it only while this line stays.";

function git(cwd: string, args: string[], input?: string) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

const recordDir = (repo: string) =>
  resolve(
    repo,
    git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out,
    "front-to-back",
  );

export const hasRecord = (repo: string, tree: string) =>
  existsSync(join(recordDir(repo), tree));

export function writeRecord(repo: string, tree: string, commit: string) {
  const dir = recordDir(repo);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, tree), `passed on ${commit}\n`);
}

// The commit's plugins folder, exported from git into a fresh folder, with
// the commit and its plugins tree. Null when the commit has no plugins.
export function exportPlugins(
  repo: string,
  rev = "HEAD",
): { dir: string; commit: string; tree: string } | null {
  const commit = git(repo, ["rev-parse", "--verify", `${rev}^{commit}`]).out;
  const tree = git(repo, ["rev-parse", "--verify", `${commit}:plugins`]);
  if (!commit || !tree.ok) return null;
  const dir = mkdtempSync(join(tmpdir(), "mo-front-to-back."));
  const archive = spawnSync("git", [
    "archive",
    "--format=tar",
    commit,
    "plugins",
  ], {
    cwd: repo,
    maxBuffer: 1 << 30,
  });
  const tar = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout });
  if (archive.status !== 0 || tar.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return { dir: join(dir, "plugins"), commit, tree: tree.out };
}

type HookRun = { where: string; command: string; event: string };

function commands(node: unknown, event: string, out: HookRun[], where: string) {
  if (Array.isArray(node)) {
    for (const n of node) commands(n, event, out, where);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "command" && typeof v === "string") {
        out.push({ where, command: v, event });
      } else commands(v, /^[A-Z]/.test(k) ? k : event, out, where);
    }
  }
  return out;
}

// Fires every hook each plugin declares, in hooks/hooks.json and in
// Antigravity's root hooks.json, once with a harmless event, and returns a line
// for each that crashed, timed out or answered with something that is not
// JSON. A hook that fails open still passes here; one that cannot start fails.
export function smokeHooks(pluginsDir: string): string[] {
  const failures: string[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "mo-hook-smoke."));
  try {
    const env = {
      ...process.env,
      XDG_STATE_HOME: join(scratch, "state"),
      TMPDIR: scratch,
      CLAUDE_ENV_FILE: join(scratch, "env"),
      NO_COLOR: "1",
    };
    for (const name of readdirSync(pluginsDir).sort()) {
      const plugin = join(pluginsDir, name);
      const runs: HookRun[] = [];
      for (
        const [where, file] of [
          ["hooks/hooks.json", join(plugin, "hooks", "hooks.json")],
          ["hooks.json", join(plugin, "hooks.json")],
        ] as const
      ) {
        if (!existsSync(file)) continue;
        try {
          commands(JSON.parse(readFileSync(file, "utf8")), "", runs, where);
        } catch {
          failures.push(`${name}/${where}: not JSON`);
        }
      }
      for (const r of runs) {
        const command = r.command.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin);
        const event = {
          hook_event_name: r.event,
          session_id: "front-to-back-smoke",
          conversationId: "front-to-back-smoke",
          cwd: scratch,
          tool_name: "Bash",
          tool_input: { command: "true" },
          toolCall: { name: "run_command", args: { CommandLine: "true" } },
        };
        const p = spawnSync("sh", ["-c", command], {
          cwd: plugin,
          env,
          encoding: "utf8",
          input: JSON.stringify(event),
          timeout: 30_000,
        });
        const out = (p.stdout ?? "").trim();
        let bad = "";
        if (p.error || p.status !== 0) {
          bad = `exited ${p.status ?? p.signal}: ${
            (p.stderr ?? "").trim().split("\n").slice(-3).join(" | ")
          }`;
        } else if (out) {
          try {
            JSON.parse(out);
          } catch {
            bad = `answered with something that is not JSON: ${
              out.slice(0, 200)
            }`;
          }
        }
        if (bad) {
          failures.push(`${name}/${r.where}: ${r.event} ${r.command} ${bad}`);
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failures;
}

// Reads git's pre-push lines and refuses when a pushed commit changes a
// plugin's hooks or lib and no run has passed on its plugins tree.
export function prePush(
  repo: string,
  remote: string,
  lines: string,
): { ok: true } | { ok: false; message: string } {
  for (const line of lines.split("\n")) {
    const [, local, , remoteSha] = line.trim().split(/\s+/);
    if (!local || ZERO.test(local)) continue; // a delete
    const known = remoteSha && !ZERO.test(remoteSha) &&
      git(repo, ["cat-file", "-e", `${remoteSha}^{commit}`]).ok;
    const changed = git(repo, [
      "log",
      "--format=",
      "--name-only",
      local,
      ...(known ? [`^${remoteSha}`] : []),
      "--not",
      `--remotes=${remote}`,
    ]).out.split("\n");
    const hit = changed.find((f) => TRIGGER.test(f));
    if (!hit) continue;
    const tree = git(repo, ["rev-parse", "--verify", `${local}:plugins`]).out;
    if (tree && hasRecord(repo, tree)) continue;
    return {
      ok: false,
      message:
        `front-to-back: refused. This push changes ${hit}, part of a plugin's hooks or lib, and no front-to-back run has passed on its plugins. ` +
        `Run scripts/eval --front-to-back with ${
          local.slice(0, 12)
        } checked out, which runs each skill in a mock project on that commit's own plugins, then push again.`,
    };
  }
  return { ok: true };
}

// Writes the repo's pre-push hook where it is free: no core.hooksPath and no
// pre-push hook of the repo's own. The hook runs the check from the worktree
// that pushes, and passes where that worktree has no check, as an older
// branch does.
export function install(repo: string): string {
  if (git(repo, ["config", "--get", "core.hooksPath"]).ok) {
    return "front-to-back: the push check is off, since core.hooksPath gives this repo its own hooks.";
  }
  const hooks = resolve(
    repo,
    git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out,
    "hooks",
  );
  const file = join(hooks, "pre-push");
  if (existsSync(file) && !readFileSync(file, "utf8").includes(MARK)) {
    return "front-to-back: the push check is off, since this repo already has a pre-push hook.";
  }
  try {
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      file,
      `#!/bin/sh
${MARK}
top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
run="$top/plugins/magnum-opus/lib/run-ts"
check="$top/scripts/front-to-back.ts"
[ -x "$run" ] && [ -f "$check" ] || exit 0
exec "$run" "$check" pre-push "$@"
`,
    );
    chmodSync(file, 0o755);
  } catch {
    // A sandboxed shell mounts the hooks folder read-only.
    return "front-to-back: the push check is off, since this shell cannot write git hooks.";
  }
  return "front-to-back: the push check is on.";
}
