// The commit-title rule, decided once (ADR-0002). On a plan branch, the branch
// whose first commit past the default branch is a Plan commit, a title takes
// one of five forms. Every other branch keeps its own style.
//   commit-title.ts check <message file>   exits 1 with a steer on a bad title
//   commit-title.ts install                writes the repo's commit-msg hook
// install writes the hook only where it is free: no commit-msg hook of the
// repo's own, and no core.hooksPath in the repo's or the person's config. It
// changes no git config.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function gitIn(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
) {
  const run = (args: string[]) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return (...args: string[]) => run(args);
}

export const marker = "# magnum-opus commit-title hook";

export const forms = [
  "Plan: <purpose>",
  "Slice <n> of <total>: <what a user can watch work>",
  "Red <n> of <total>: <the failing tests>",
  "Pivot: <what changed in the plan>",
  "Fix: <what broke>",
];

// git writes these titles itself, so they pass on any branch.
const gitOwn =
  /^(Merge |(fixup|squash|amend)! |Revert "|Reapply "|Squashed commit of the following:)/;

// The title is the first line that is neither blank nor a comment.
export function titleOf(message: string): string {
  for (const line of message.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    return line.trimEnd();
  }
  return "";
}

export function titleOk(title: string): boolean {
  if (gitOwn.test(title)) return true;
  if (/^(Plan|Pivot|Fix): \S/.test(title)) return true;
  const m = /^(?:Slice|Red) ([1-9]\d*) of ([1-9]\d*): \S/.exec(title);
  return m !== null && Number(m[1]) <= Number(m[2]);
}

const run = gitIn(process.cwd());
const git = (...a: string[]) => {
  const r = run(...a);
  return r.status === 0 ? r.out.trim() : null;
};

// The branch's own first commit past the default branch, read from the
// remote's HEAD. First parents only, so a merged-in branch's older commits
// never stand in for it.
export function onPlanBranch(cwd = process.cwd()): boolean {
  const r = gitIn(cwd);
  const g = (...a: string[]) => {
    const res = r(...a);
    return res.status === 0 ? res.out.trim() : null;
  };
  const base = g("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (!base) return false;
  const first = g("rev-list", "--first-parent", "--reverse", base + "..HEAD")
    ?.split("\n")[0];
  if (!first) return false;
  return g("log", "-1", "--format=%s", first)?.startsWith("Plan: ") ?? false;
}

export function steer(title: string): string {
  return `commit-title: "${title}" is not a title this plan branch takes. Use one of:\n` +
    forms.map((f) => "  " + f).join("\n");
}

function check(file: string): number {
  const title = titleOf(readFileSync(file, "utf8"));
  if (titleOk(title) || !onPlanBranch()) return 0;
  console.error(steer(title));
  return 1;
}

const q = (s: string) => "'" + s.split("'").join("'\\''") + "'";

export function hookText(plugin: string): string {
  return `#!/bin/sh
${marker}: the build step wrote it, and rewrites it only while this line stays.
plugin=${q(plugin)}
if [ -x "$plugin/lib/run-ts" ] && [ -f "$plugin/hooks/commit-title.ts" ]; then
  exec "$plugin/lib/run-ts" --hook "$plugin/hooks/commit-title.ts" check "$1"
fi
note="$(git rev-parse --git-dir)/magnum-opus-moved"
if [ ! -e "$note" ]; then
  echo "commit-title: the plugin moved, so titles go unchecked. Run the build step again to put the check back." >&2
  : > "$note"
fi
exit 0
`;
}

function install(): number {
  // A hooksPath from git's command line, as a sandboxed shell sets, belongs to
  // that shell, not the repo: the hook still goes in, for every other shell.
  // Every value is read, since the command line's would hide the repo's own.
  // Exit 1 means none is set; any other failure is read as hooks of its own.
  const r = run("config", "--show-scope", "--get-all", "core.hooksPath");
  const scopes = r.status === 0
    ? r.out.trim().split("\n").map((l) => l.split("\t")[0])
    : [];
  const shellOnly = scopes.length > 0 &&
    scopes.every((s) => s === "command");
  if ((r.status !== 0 && r.status !== 1) || (scopes.length && !shellOnly)) {
    console.log(
      "commit-title: the title check is off, since core.hooksPath gives this repo its own hooks.",
    );
    return 0;
  }
  if (!git("symbolic-ref", "--short", "refs/remotes/origin/HEAD")) {
    console.log(
      "commit-title: the title check is off, since this repo has no default branch to compare against. Run git remote set-head origin --auto, then install again.",
    );
    return 0;
  }
  const gitDir = git("rev-parse", "--git-dir");
  const common = git("rev-parse", "--git-common-dir");
  const hooks = common && join(common, "hooks");
  if (!hooks || !gitDir) {
    console.error("commit-title: not in a git repo.");
    return 2;
  }
  const file = join(hooks, "commit-msg");
  const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const want = hookText(plugin);
  const existing = existsSync(file) ? readFileSync(file, "utf8") : null;
  if (existing !== null && !existing.includes(marker)) {
    console.log(
      "commit-title: the title check is off, since this repo already has a commit-msg hook.",
    );
    return 0;
  }
  if (existing !== want) {
    try {
      mkdirSync(hooks, { recursive: true });
      writeFileSync(file, want);
      chmodSync(file, 0o755);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EROFS" || code === "EACCES" || code === "EPERM") {
        // A sandboxed shell mounts the hooks folder read-only; PreToolUse
        // enforces commit titles instead.
        return 0;
      }
      console.log(
        "commit-title: the title check is off, since this shell cannot write git hooks. To put it in, run this in your own terminal, in this repo:\n  " +
          [
            join(plugin, "lib", "run-ts"),
            fileURLToPath(import.meta.url),
            "install",
          ].map(q).join(" "),
      );
      return 0;
    }
  }
  try {
    rmSync(join(gitDir, "magnum-opus-moved"), { force: true });
  } catch {
    // ignore if .git is read-only
  }
  console.log(
    shellOnly
      ? "commit-title: the title check is in, but this shell turns git hooks off, so it runs only where git runs hooks."
      : "commit-title: the title check is on for plan branches.",
  );
  return 0;
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "check" && arg) process.exit(check(arg));
  if (cmd === "install") process.exit(install());
  console.error("usage: commit-title.ts check <message file> | install");
  process.exit(2);
}
