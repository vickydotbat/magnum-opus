// Local memory: notes a clone keeps in a hidden git ref that never leaves the
// machine.
//   lib/run-ts lib/memory.ts setup
//   lib/run-ts lib/memory.ts read <name>
//   lib/run-ts lib/memory.ts append <name> <text>
// The memory is one ref, refs/magnum-opus/memory, with a history of its own.
// Every worktree of a clone shares it, and clones and git push --all skip it.
// setup creates the ref and installs a pre-push git hook that refuses any push
// naming it. A repo whose hooks another tool owns (core.hooksPath), or that has
// a pre-push hook already, keeps its hooks: setup refuses and prints the lines
// to add. The memory holds named text files, each written as a new commit
// whose ref update names the old tip, so a write that raced another starts
// over on the new tip instead of losing it.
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

type Result = { status: number; out: string; err: string };
// A git run in one folder: git(...args), or git.input(stdin, ...args).
export type Git = {
  (...args: string[]): Result;
  input(stdin: string, ...args: string[]): Result;
};

export function gitIn(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): Git {
  const run = (input: string | undefined, args: string[]): Result => {
    const r = spawnSync("git", args, { cwd, env, input, encoding: "utf8" });
    return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return Object.assign((...args: string[]) => run(undefined, args), {
    input: (stdin: string, ...args: string[]) => run(stdin, args),
  });
}

function check(r: Result, args: string[]): string {
  if (r.status !== 0) {
    throw new Error(r.err.trim() || "git " + args[0] + " failed");
  }
  return r.out.trim();
}
const must = (git: Git, ...args: string[]) => check(git(...args), args);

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

const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

function tip(git: Git): string {
  const r = git("rev-parse", "-q", "--verify", REF + "^{commit}");
  if (r.status !== 0) {
    throw new Error("this clone has no local memory yet: run setup first");
  }
  return r.out.trim();
}

function named(name: string): string {
  if (!NAME.test(name)) throw new Error("not a memory name: " + name);
  return name;
}

export function read(git: Git, name: string): string {
  const at = tip(git);
  const r = git("cat-file", "blob", at + ":" + named(name));
  return r.status === 0 ? r.out : "";
}

// Waits without a timer, so a synchronous retry loop runs on Deno and Node.
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const TRIES = 5;

// Sets file name to change(its text), retried up to TRIES times when another
// writer moves the memory first.
export function update(
  git: Git,
  name: string,
  change: (text: string) => string,
): void {
  named(name);
  for (let i = 0; i < TRIES; i++) {
    const old = tip(git);
    const r = git("cat-file", "blob", old + ":" + name);
    const text = change(r.status === 0 ? r.out : "");
    const blob = check(git.input(text, "hash-object", "-w", "--stdin"), [
      "hash-object",
    ]);
    const entries = must(git, "ls-tree", old).split("\n").filter((l) =>
      l && l.split("\t")[1] !== name
    );
    entries.push("100644 blob " + blob + "\t" + name);
    const tree = check(git.input(entries.join("\n") + "\n", "mktree"), [
      "mktree",
    ]);
    const commit = must(
      git,
      ...identity(git),
      "commit-tree",
      tree,
      "-p",
      old,
      "-m",
      "Update " + name,
    );
    if (git("update-ref", REF, commit, old).status === 0) return;
    pause(10 + Math.floor(Math.random() * 40));
  }
  throw new Error(
    "another writer kept changing the memory, so " + name +
      " was not written after " + TRIES + " tries",
  );
}

export function append(git: Git, name: string, line: string): void {
  update(git, name, (text) => text + line.replace(/\n+$/, "") + "\n");
}

function main(argv: string[]): number {
  const [cmd, name, ...rest] = argv;
  const git = gitIn(process.cwd());
  if (cmd === "read" && name) {
    process.stdout.write(read(git, name));
    return 0;
  }
  if (cmd === "append" && name && rest.length) {
    append(git, name, rest.join(" "));
    return 0;
  }
  if (cmd === "setup") {
    const r = setup(git);
    (r.ok ? console.log : console.error)(r.message);
    return r.ok ? 0 : 1;
  }
  console.error(
    "usage: memory.ts setup | read <name> | append <name> <text>",
  );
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
