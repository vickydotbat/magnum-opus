// Checks hermetic's command guard against real repos: a shell command that
// changes files outside the session's own worktree is refused, and one that
// only reads, or works in the session's own worktree, passes.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { claim, heartbeat, unlock } from "../plugins/hermetic/lib/lease.ts";
import { guard } from "../plugins/hermetic/lib/write-guard.ts";
import {
  decide,
  type Decision,
} from "../plugins/hermetic/lib/main-checkout.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-cmd.")));
const children: number[] = [];
after(() => {
  for (const pid of children) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});
process.env.XDG_STATE_HOME = join(scratch, "state");
const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});
const ok = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
};

let n = 0;
function repo() {
  const top = join(scratch, `r${n++}`);
  ok(scratch, "init", "-q", "-b", "main", top);
  writeFileSync(join(top, "README.md"), "one\n");
  ok(top, "add", "-A");
  ok(top, "commit", "-q", "-m", "init");
  for (const b of ["a", "b"]) {
    ok(top, "worktree", "add", "-q", "-b", b, join(".worktrees", b));
  }
  return {
    top,
    a: join(top, ".worktrees", "a"),
    b: join(top, ".worktrees", "b"),
  };
}
function otherAgent(): number {
  const c = spawn("sleep", ["120"], { stdio: "ignore" });
  children.push(c.pid as number);
  return c.pid as number;
}
let s = 0;
// A session bound to worktree a of a fresh repo.
function boundToA() {
  const r = repo();
  const who = { session: `s${s++}`, pid: process.pid };
  assert.equal(claim(r.a, who).kind, "claimed");
  return { ...r, who };
}
const run = (cmd: string, cwd: string, who: { session: string; pid: number }) =>
  decide(cmd, cwd, { who });
const refused = (d: Decision, ...words: string[]) => {
  assert.equal(d.kind, "refuse", JSON.stringify(d));
  const msg = (d as { message: string }).message;
  for (const w of words) {
    assert.ok(msg.includes(w), `${w} missing from: ${msg}`);
  }
};
const passes = (d: Decision) => assert.equal(d.kind, "pass", JSON.stringify(d));

test("a mutating command in the session's own worktree passes, through git -C or cd", () => {
  const { top, a, who } = boundToA();
  passes(run("git -C .worktrees/a commit --allow-empty -m x", top, who));
  passes(run("cd .worktrees/a && touch x && git add x", top, who));
  passes(run("rm -f notes.txt > log.txt", a, who));
});

test("a read-only command passes anywhere, and git status passes in the main checkout", () => {
  const { top, b, who } = boundToA();
  passes(run("git status", top, who));
  passes(
    run("git log --oneline -3 && git diff main && ls .worktrees/b", top, who),
  );
  passes(run("cat README.md | grep one", b, who));
});

test("rm aimed at a sibling worktree is refused, naming the session's own worktree", () => {
  const { a, who } = boundToA();
  refused(run("rm -rf ../b/README.md", a, who), a, "lease.ts unlock");
});

test("a mutating command in the main checkout is refused", () => {
  const { top, who } = boundToA();
  refused(run("git commit --allow-empty -m x", top, who), top);
  refused(run("touch new.txt", top, who), top);
});

test("a command aimed at another live session's worktree is refused, naming its session, pid and the unlock command", () => {
  const { top, b } = repo();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "other-session", pid }).kind, "claimed");
  refused(
    run("git -C .worktrees/b commit --allow-empty -m x", top, {
      session: "me",
      pid: process.pid,
    }),
    "other-session",
    String(pid),
    "lease.ts unlock",
    b,
  );
});

test("a command the guard cannot read fails open", () => {
  const { top, who } = boundToA();
  passes(run("echo 'unclosed", top, who));
  passes(run("", top, who));
});

test("a redirect into a sibling worktree is refused", () => {
  const { a, who } = boundToA();
  refused(run("echo hi > ../b/x.txt", a, who), a);
  refused(run("echo hi >> ../b/x.txt", a, who), a);
  passes(run("echo hi 2>&1 >/dev/null", a, who));
});

test("after a cd the guard cannot follow, a relative target passes", () => {
  const { top, b, who } = boundToA();
  passes(run('cd "$WT" && touch x', top, who));
  refused(run(`cd "$WT" && touch ${b}/x`, top, who), "refused");
});

test("sh -c runs its command through the same guard", () => {
  const { a, who } = boundToA();
  refused(run("sh -c 'rm ../b/README.md'", a, who), a);
  passes(run("bash -c 'touch here.txt'", a, who));
});

test("cp and mv judge where they write, and mv where it removes from", () => {
  const { a, b, who } = boundToA();
  passes(run(`cp ${b}/README.md copy.md`, a, who));
  refused(run(`cp README.md ${b}/`, a, who), a);
  refused(run(`mv ${b}/README.md .`, a, who), a);
  passes(run("cp -t sub README.md", a, who));
  refused(run(`cp -t ${b} README.md`, a, who), a);
});

test("a branch change in a sibling worktree is refused", () => {
  const { top, a, who } = boundToA();
  refused(run("git -C .worktrees/b switch -c c", top, who), a);
  passes(run("git -C .worktrees/a switch -c c2", top, who));
});

test("git worktree remove of a worktree another live session holds is refused", () => {
  const { top, b } = repo();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "holder", pid }).kind, "claimed");
  refused(
    run("git worktree remove --force .worktrees/b", top, {
      session: "me",
      pid: process.pid,
    }),
    "holder",
  );
  passes(
    run("git worktree add -b c .worktrees/c", top, {
      session: "me",
      pid: process.pid,
    }),
  );
});

test("lease.ts unlock on another live session's worktree is the person's to run; on the session's own it passes", () => {
  const { top, a, b, who } = boundToA();
  const pid = otherAgent();
  assert.equal(claim(b, { session: "holder", pid }).kind, "claimed");
  refused(
    run(`./lib/run-ts ./lib/lease.ts unlock ${b}`, top, who),
    "person",
    "holder",
  );
  passes(run(`./lib/run-ts ./lib/lease.ts unlock ${a}`, top, who));
});

test("a refused command claims nothing, and a passing one in a free worktree claims it", () => {
  const { top, a } = repo();
  const who = { session: "fresh", pid: process.pid };
  refused(run("touch x", top, who), top);
  assert.deepEqual(heartbeat(who), []);
  passes(run("touch x", a, who));
  assert.deepEqual(heartbeat(who).map((l) => l.worktree), [a]);
  assert.equal(readFileSync(join(top, "README.md"), "utf8"), "one\n");
});

test("git checkout restoring files in the main checkout is refused, as in a sibling", () => {
  const { top, b, who } = boundToA();
  refused(run("git checkout -- README.md", top, who), top);
  refused(run("git checkout .", top, who), top);
  refused(run("git checkout HEAD~0 README.md", top, who), top);
  refused(run("git checkout -- README.md", b, who), b);
  passes(run("git checkout -- README.md", join(top, ".worktrees", "a"), who));
});

test("a path under ~ is the home folder's, as the shell reads it", () => {
  const { top, a, who } = boundToA();
  const home = process.env.HOME;
  process.env.HOME = top;
  try {
    refused(run("rm ~/.worktrees/b/README.md", a, who), a);
    refused(run("touch ~/x", a, who), a);
    passes(run("touch ~/.worktrees/a/x", a, who));
    passes(run("touch '~/x'", a, who));
  } finally {
    process.env.HOME = home;
  }
});

test("GIT_WORK_TREE before a git command names the worktree it changes", () => {
  const { a, b, who } = boundToA();
  refused(run("GIT_WORK_TREE=../b git add -A", a, who), a);
  refused(run(`GIT_WORK_TREE=${b} git commit -m x`, a, who), a);
  passes(run("GIT_WORK_TREE=. git add -A", a, who));
});

test("pushd moves like cd, and after popd a relative target passes", () => {
  const { top, a, who } = boundToA();
  refused(run("pushd ../b && rm README.md", a, who), a);
  passes(run("pushd .worktrees/a && touch x", top, who));
  passes(run("pushd ../b && popd && touch x", a, who));
});

test("find -delete and perl -i judge the files they change", () => {
  const { a, who } = boundToA();
  refused(run("find ../b -name '*.md' -delete", a, who), a);
  passes(run("find ../b -name '*.md' -print", a, who));
  passes(run("find . -name '*.tmp' -delete", a, who));
  refused(run("perl -pi -e 's/one/two/' ../b/README.md", a, who), a);
  refused(run("perl -i.bak -pe 's/one/two/' ../b/README.md", a, who), a);
  passes(run("perl -ne 'print' ../b/README.md", a, who));
  passes(run("perl -pi -e 's/one/two/' README.md", a, who));
});

test("a session that moves to a new branch can free its own worktree and take the new one, without the person", () => {
  const { top, a, who } = boundToA();
  const next = join(top, ".worktrees", "next");
  ok(top, "worktree", "add", "-q", "-b", "next", next);
  const v = guard(join(next, "x.txt"), who);
  assert.equal(v.kind, "deny");
  const msg = (v as { message: string }).message;
  assert.ok(msg.includes(a) && msg.includes("lease.ts unlock"), msg);
  passes(run(`./lib/run-ts ./lib/lease.ts unlock ${a}`, next, who));
  unlock(a);
  assert.equal(guard(join(next, "x.txt"), who).kind, "pass");
  assert.deepEqual(heartbeat(who).map((l) => l.worktree), [next]);
});

test("a cd inside a subshell ends with it", () => {
  const { top, a, who } = boundToA();
  passes(run(`(cd ${top} && ls); touch x`, a, who));
  refused(run(`(cd ${top} && touch x); ls`, a, who), top);
  refused(run(`{ cd ${top}; }; touch x`, a, who), top);
});

test("git stash list and show, and git submodule status, only read", () => {
  const { top, a, who } = boundToA();
  passes(run(`git -C ${top} stash list`, a, who));
  passes(run(`git -C ${top} stash show`, a, who));
  passes(run(`git -C ${top} submodule status`, a, who));
  refused(run(`git -C ${top} stash pop`, a, who), top);
});

test("mv -t, tar -C, unzip -d, patch -d and find -exec rm judge the folder they write", () => {
  const { top, a, who } = boundToA();
  refused(run(`mv -t ${top} f`, a, who), top);
  refused(run(`tar xf t.tar -C ${top}`, a, who), top);
  refused(run(`tar -xf t.tar --directory=${top}`, a, who), top);
  refused(run(`unzip t.zip -d ${top}`, a, who), top);
  refused(run(`patch -p1 -d ${top} < p`, a, who), top);
  refused(run(`find ${top} -name f -exec rm {} \\;`, a, who), top);
  passes(run(`tar xf t.tar`, a, who));
  passes(run(`tar cf out.tar -C ${top} README.md`, a, who));
  passes(run(`find ${top} -name f -exec cat {} \\;`, a, who));
});

test("touch -t, -d and -r take their option values, not a target file", () => {
  const { top, a, who } = boundToA();
  passes(run("touch -t 202401010000 .worktrees/a/f", top, who));
  passes(run(`touch -r ${top}/README.md f`, a, who));
  passes(run("touch -d yesterday f", a, who));
});

test("env bash -c, rtk wrappers, and git --work-tree checkout are judged", () => {
  const { top, a, who } = boundToA();
  refused(run(`env bash -c 'touch ${top}/x'`, a, who), top);
  refused(run(`sh -c -- 'touch ${top}/x'`, a, who), top);
  refused(run(`rtk proxy rm ${top}/README.md`, a, who), top);
  const rw = run("rtk git checkout -b feat", top, who);
  assert.equal(rw.kind, "rewrite");
  refused(run(`git --work-tree=${top} checkout -- README.md`, a, who), top);
});

test("the session's own git folder inside the main checkout's .git is its own", () => {
  const { top, a, who } = boundToA();
  passes(run(`rm -f ${top}/.git/worktrees/a/index.lock`, a, who));
  refused(run(`rm -f ${top}/.git/worktrees/b/index.lock`, a, who), top);
});

test("Slice 2: escaped and single-quoted substitutions pass, while unescaped substitutions are scanned", () => {
  const { top, a, who } = boundToA();
  passes(run(`echo "$FOO \\$(rm ${top}/README.md)"`, a, who));
  passes(run(`echo '$(rm ${top}/README.md)'"$FOO"`, a, who));
  passes(run(`echo "\\\`rm ${top}/README.md\\\`"`, a, who));
  passes(run(`echo '$(git switch -c x)'"$FOO"`, top, who));
  refused(
    run(`echo $(git config hermetic.guard off)`, a, who),
    "hermetic.guard",
  );
  refused(run(`echo $(git switch -c x)`, top, who));
  refused(run(`echo "$(git switch -c x)"`, top, who));
  refused(run(`echo \`git switch -c x\``, top, who));
  const leaked = run(`echo $(cd /tmp; pwd) && git switch -c x`, top, who);
  assert.notEqual(leaked.kind, "pass");
  passes(run(`(cd /tmp; echo $(rm a))`, top, who));
  refused(run(`(cd ${top}; echo $(rm README.md))`, a, who), top);
});

test("Slice 2: case/esac parens do not corrupt subshell dir tracking", () => {
  const { top, who } = boundToA();
  passes(run(`(cd /tmp; case x in y) ls;; esac; echo > a)`, top, who));
  refused(run(`(cd /tmp; case x in (y) ls;; esac); echo > a`, top, who), top);
  refused(run(`case x in y) (cd /tmp; :);; esac; echo > a`, top, who), top);
});

test("Slice 3: symbolic-ref reads pass while writes, deletes and expanded args are refused", () => {
  const { top, a, who } = boundToA();
  passes(run("git symbolic-ref --short refs/remotes/origin/HEAD", top, who));
  for (
    const cmd of [
      "git symbolic-ref -qd HEAD",
      "git symbolic-ref --del HEAD",
      "git symbolic-ref -m msg HEAD refs/heads/x",
      'git symbolic-ref HEAD "$T"',
      'git symbolic-ref "$R"',
    ]
  ) {
    refused(run(cmd, top, who), top);
  }
  // Even from the session's own worktree, symbolic-ref targeting main checkout via -C is refused.
  refused(run(`git -C ${top} symbolic-ref -qd HEAD`, a, who), top);
});

test("Slice 3: wrapped, forced, expanded and user-locked worktree remove are refused, ignoring stale hermetic lease locks", () => {
  const { top, a, who } = boundToA();
  const dirty = join(top, ".worktrees", "dirty");
  ok(top, "worktree", "add", "-q", "-b", "dirty", dirty);
  writeFileSync(join(dirty, "untracked.txt"), "keep\n");
  for (
    const cmd of [
      "env git worktree remove .worktrees/dirty -f",
      "FOO=1 git worktree remove .worktrees/dirty -f",
      'git worktree remove "$WT"',
    ]
  ) {
    refused(run(cmd, top, who));
  }
  const stale = join(top, ".worktrees", "stale");
  ok(top, "worktree", "add", "-q", "-b", "stale", stale);
  ok(
    top,
    "worktree",
    "lock",
    "--reason",
    "hermetic lease gone (pid 1 start 1)",
    stale,
  );
  passes(run(`git worktree remove ${stale}`, a, who));
  ok(top, "worktree", "unlock", stale);
  ok(top, "worktree", "remove", stale);
  const userLocked = join(top, ".worktrees", "user-locked");
  ok(top, "worktree", "add", "-q", "-b", "user-locked", userLocked);
  ok(top, "worktree", "lock", "--reason", "keep me", userLocked);
  refused(run(`git worktree remove ${userLocked}`, a, who), "locked");
});
