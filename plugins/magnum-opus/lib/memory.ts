// Local memory: notes a clone keeps in a hidden git ref that never leaves the
// machine.
//   lib/run-ts lib/memory.ts setup
//   lib/run-ts lib/memory.ts read <name>
//   lib/run-ts lib/memory.ts append <name> <text>
// The memory is one ref, refs/magnum-opus/memory, with a history of its own.
// Every worktree of a clone shares it. An ordinary clone and git push --all
// skip it, but git clone --mirror of this clone copies it, and no hook can
// stop that. setup creates the ref and installs a pre-push git hook that
// refuses any push naming it or carrying its history. A repo whose hooks
// another tool owns (core.hooksPath), or that has a pre-push hook already,
// keeps its hooks: setup refuses and prints the lines to add, and once they
// are in the hook git runs, setup starts the memory. The memory holds named text files, each written as a new commit
// whose ref update names the old tip, so a write that raced another starts
// over on the new tip instead of losing it.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import process from "node:process";

export const REF = "refs/magnum-opus/memory";
const MARK = "# magnum-opus memory guard";

// The guard stays POSIX sh, so it runs from the clone's hooks folder with no
// runtime and no plugin path, and fails closed: see ADR-0002.
export const GUARD_LINES =
  `${MARK}: refuse any push that names refs/magnum-opus/ or carries its history.
mo_refs=$(cat)
mo_root=$(git rev-list --max-parents=0 refs/magnum-opus/memory 2>/dev/null) || :
mo_refused=
while read -r mo_lref mo_lsha mo_rref mo_rsha; do
  [ -n "$mo_lref" ] || continue
  mo_hit=
  case "$mo_lref $mo_rref" in
    refs/magnum-opus/* | *" refs/magnum-opus/"*) mo_hit=yes ;;
  esac
  case "$mo_lsha" in
    *[!0]*)
      # Exit 1 means the commit lacks the memory's history. Anything else, such
      # as a tree or blob that is no commit, is refused: the guard fails closed.
      if [ -z "$mo_root" ]; then :
      elif git merge-base --is-ancestor "$mo_root" "$mo_lsha" 2>/dev/null; then
        mo_hit=yes
      elif [ $? -ne 1 ]; then
        mo_hit=yes
      fi ;;
  esac
  if [ -n "$mo_hit" ]; then
    echo "pre-push: refused $mo_lref -> $mo_rref, since it carries this clone's local memory, which never leaves the machine." >&2
    mo_refused=yes
  fi
done <<mo_end
$mo_refs
mo_end
[ -z "$mo_refused" ] || exit 1
`;
// Only a hook that holds this line is setup's to rewrite, so lines a person
// pasted into a hook of their own never mark it as setup's.
const OWNED =
  "# Installed by magnum-opus memory setup, which rewrites this file.";
export const GUARD = "#!/bin/sh\n" + OWNED + "\n" + GUARD_LINES + "exit 0\n";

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
    // No output cap, so a large note is never cut short and read as empty.
    const r = spawnSync("git", args, {
      cwd,
      env,
      input,
      encoding: "utf8",
      maxBuffer: Infinity,
    });
    return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return Object.assign((...args: string[]) => run(undefined, args), {
    input: (stdin: string, ...args: string[]) => run(stdin, args),
  });
}

function check(r: Result, args: string[], trim = true): string {
  if (r.status !== 0) {
    throw new Error(r.err.trim() || "git " + args[0] + " failed");
  }
  return trim ? r.out.trim() : r.out;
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
    "Add these lines right after the first line of its pre-push hook. They read the hook's " +
    "input into $mo_refs, so the rest of the hook reads it from there, " +
    "as printf '%s\\n' \"$mo_refs\" | ...\n\n" + GUARD_LINES;
  const hooksPath = git("config", "--get", "core.hooksPath").out.trim();
  // The hook git will run: in core.hooksPath when set, or else in the common
  // folder, so a setup run in a linked worktree guards the whole clone.
  const hook = must(
    git,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks/pre-push",
  );
  const text = existsSync(hook) ? readFileSync(hook, "utf8") : undefined;
  // A hook that already holds the guard lines, pasted by a person, is theirs:
  // setup only starts the memory and writes no hook.
  const pasted = text !== undefined && !text.includes(OWNED) &&
    text.includes(GUARD_LINES);
  if (pasted && (statSync(hook).mode & 0o111) === 0) {
    return {
      ok: false,
      message: "setup: " + hook +
        " holds the guard lines, but git will not run it until it is executable: chmod +x it.",
    };
  }
  if (!pasted && hooksPath) {
    return {
      ok: false,
      message: "setup: core.hooksPath is " + hooksPath +
        ", so another tool owns this repo's hooks, and setup left them alone. " +
        add,
    };
  }
  if (!pasted && text !== undefined && !text.includes(OWNED)) {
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
  if (!pasted) {
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, GUARD);
    chmodSync(hook, 0o755);
  }
  return {
    ok: true,
    message: "setup: local memory is " + REF +
      ", and a pre-push hook refuses any push that names it or carries its history.\n" +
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

// A file's text at a memory commit, or "" when the commit has no such file.
// Any other failure throws, so a write never starts from a text it misread.
function textAt(git: Git, commit: string, name: string): string {
  if (!must(git, "ls-tree", commit, "--", name)) return "";
  return check(
    git("cat-file", "blob", commit + ":" + name),
    ["cat-file"],
    false,
  );
}

export function read(git: Git, name: string): string {
  return textAt(git, tip(git), named(name));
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
  const who = identity(git);
  for (let i = 0; i < TRIES; i++) {
    // Few git runs between reading the tip and moving it, so a race is rare.
    const old = tip(git);
    const all = must(git, "ls-tree", old).split("\n").filter((l) => l);
    const mine = all.find((l) => l.split("\t")[1] === name);
    const sha = mine?.split("\t")[0]?.split(" ")[2];
    const text = change(
      sha ? check(git("cat-file", "blob", sha), ["cat-file"], false) : "",
    );
    const blob = check(git.input(text, "hash-object", "-w", "--stdin"), [
      "hash-object",
    ]);
    const entries = all.filter((l) => l !== mine);
    entries.push("100644 blob " + blob + "\t" + name);
    const tree = check(git.input(entries.join("\n") + "\n", "mktree"), [
      "mktree",
    ]);
    const commit = must(
      git,
      ...who,
      "commit-tree",
      tree,
      "-p",
      old,
      "-m",
      "Update " + name,
    );
    if (git("update-ref", REF, commit, old).status === 0) return;
    // A wait that doubles with each try, at a random point, so writers that
    // collided once spread out.
    pause(Math.floor(Math.random() * 50 * 2 ** (i + 1)));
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
