// Local memory: notes a clone keeps in a hidden git ref that never leaves the
// machine.
//   lib/run-ts lib/memory.ts setup
// The memory is one ref, refs/magnum-opus/memory, with a history of its own.
// Every worktree of a clone shares it, and clones and git push --all skip it.
// setup creates the ref and installs a pre-push git hook that refuses any push
// naming it. A repo whose hooks another tool owns (core.hooksPath), or that has
// a pre-push hook already, keeps its hooks: setup refuses and prints the lines
// to add.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";

export const REF = "refs/magnum-opus/memory";
const MARK = "# magnum-opus memory guard";

// The guard stays POSIX sh, so it runs from the clone's hooks folder with no
// runtime and no plugin path, and fails closed: see ADR-0002.
export const GUARD_LINES =
  `${MARK}: refuse any push that names refs/magnum-opus/.
refused=
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_ref $remote_ref" in
    refs/magnum-opus/* | *" refs/magnum-opus/"*)
      echo "pre-push: refused $local_ref -> $remote_ref, since refs/magnum-opus/ is this clone's local memory, which never leaves the machine." >&2
      refused=yes ;;
  esac
done
[ -z "$refused" ] || exit 1
`;
export const GUARD = "#!/bin/sh\n" + GUARD_LINES + "exit 0\n";

export type Git = (
  ...args: string[]
) => { status: number; out: string; err: string };

export function gitIn(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): Git {
  return (...args) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
}

function must(git: Git, ...args: string[]): string {
  const r = git(...args);
  if (r.status !== 0) {
    throw new Error(r.err.trim() || "git " + args[0] + " failed");
  }
  return r.out.trim();
}

// Memory commits use the repo's identity, or a stand-in where it has none, so
// a repo with no user.email can still keep memory.
function identity(git: Git): string[] {
  if (git("var", "GIT_COMMITTER_IDENT").status === 0) return [];
  return ["-c", "user.name=magnum-opus", "-c", "user.email=memory@localhost"];
}

export type Setup = { ok: boolean; message: string };

export function setup(git: Git): Setup {
  must(git, "rev-parse", "--git-dir");
  const add =
    "Add these lines to its pre-push hook, before it pushes anything:\n\n" +
    GUARD_LINES;
  const hooksPath = git("config", "--get", "core.hooksPath").out.trim();
  if (hooksPath) {
    return {
      ok: false,
      message: "setup: core.hooksPath is " + hooksPath +
        ", so another tool owns this repo's hooks, and setup left them alone. " +
        add,
    };
  }
  // The common folder, so a setup run in a linked worktree guards the whole clone.
  const common = must(
    git,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const hooks = join(common, "hooks");
  const hook = join(hooks, "pre-push");
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARK)) {
    return {
      ok: false,
      message:
        "setup: this repo has a pre-push hook already, and setup left it alone. " +
        add,
    };
  }
  if (git("rev-parse", "-q", "--verify", REF).status !== 0) {
    const tree = must(git, "mktree");
    const commit = must(
      git,
      ...identity(git),
      "commit-tree",
      tree,
      "-m",
      "Start local memory",
    );
    must(git, "update-ref", REF, commit, "");
  }
  mkdirSync(hooks, { recursive: true });
  writeFileSync(hook, GUARD);
  chmodSync(hook, 0o755);
  return {
    ok: true,
    message: "setup: local memory is " + REF +
      ", and a pre-push hook refuses any push that names it.\n" +
      "git push --no-verify skips that hook, so it can still push the memory.",
  };
}

function main(argv: string[]): number {
  const [cmd] = argv;
  if (cmd === "setup") {
    const r = setup(gitIn(process.cwd()));
    (r.ok ? console.log : console.error)(r.message);
    return r.ok ? 0 : 1;
  }
  console.error("usage: memory.ts setup");
  return 2;
}

if (import.meta.main ?? process.argv[1]?.endsWith("memory.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error("memory: " + (e as Error).message);
    process.exitCode = 1;
  }
}
