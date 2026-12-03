// Checks hermetic's command guard against real repos: a shell command that
// changes files in the main checkout is refused, and one that only reads or
// works in any worktree passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import {
  decide,
  type Decision,
} from "../plugins/hermetic/lib/main-checkout.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-cmd.")));
after(() => {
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
let s = 0;
function boundToA() {
  const r = repo();
  const who = { session: `s${s++}` };
  return { ...r, who };
}
const run = (cmd: string, cwd: string, who: { session: string }) =>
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

test("mutating commands in a sibling worktree pass for any session, while main-checkout mutations are refused", () => {
  const { top, a, who } = boundToA();
  passes(run("rm -rf ../b/README.md", a, who));
  passes(
    run("git -C .worktrees/b commit --allow-empty -m x", top, {
      session: "other",
    }),
  );
  passes(run("git push origin HEAD:main", a, who));
  passes(run("git push origin main", a, who));
  refused(run("git commit --allow-empty -m x", top, who), top);
  refused(run("touch new.txt", top, who), top);
});

test("a command the guard cannot read fails open", () => {
  const { top, who } = boundToA();
  passes(run("echo 'unclosed", top, who));
  passes(run("", top, who));
});

test("a redirect into the main checkout is refused, and into a worktree passes", () => {
  const { top, a, who } = boundToA();
  refused(run(`echo hi > ${top}/x.txt`, a, who), top);
  refused(run("echo hi >> ../../x.txt", a, who), top);
  passes(run("echo hi > ../b/x.txt", a, who));
  passes(run("echo hi 2>&1 >/dev/null", a, who));
});

test("after a cd the guard cannot follow, a relative target passes", () => {
  const { top, who } = boundToA();
  passes(run('cd "$WT" && touch x', top, who));
  refused(run(`cd "$WT" && touch ${top}/x`, top, who), "refused");
});

test("sh -c runs its command through the same guard", () => {
  const { top, a, who } = boundToA();
  refused(run(`sh -c 'rm ${top}/README.md'`, a, who), top);
  passes(run("bash -c 'touch here.txt'", a, who));
});

test("cp and mv judge where they write, and mv where it removes from", () => {
  const { top, a, b, who } = boundToA();
  passes(run(`cp ${b}/README.md copy.md`, a, who));
  refused(run(`cp README.md ${top}/`, a, who), top);
  refused(run(`mv ${top}/README.md .`, a, who), top);
  passes(run("cp -t sub README.md", a, who));
  refused(run(`cp -t ${top} README.md`, a, who), top);
});

test("a branch change in any worktree passes, and in the main checkout is rewritten", () => {
  const { top, who } = boundToA();
  assert.equal(run("git switch -c c", top, who).kind, "rewrite");
  passes(run("git -C .worktrees/b switch -c c", top, who));
  passes(run("git -C .worktrees/a switch -c c2", top, who));
});

test("git checkout restoring files in the main checkout is refused, and in a worktree passes", () => {
  const { top, b, who } = boundToA();
  refused(run("git checkout -- README.md", top, who), top);
  refused(run("git checkout .", top, who), top);
  refused(run("git checkout HEAD~0 README.md", top, who), top);
  passes(run("git checkout -- README.md", b, who));
  passes(run("git checkout -- README.md", join(top, ".worktrees", "a"), who));
});

test("a path under ~ is the home folder's, as the shell reads it", () => {
  const { top, a, who } = boundToA();
  const home = process.env.HOME;
  process.env.HOME = top;
  try {
    refused(run("rm ~/README.md", a, who), top);
    refused(run("touch ~/x", a, who), top);
    passes(run("touch ~/.worktrees/a/x", a, who));
    passes(run("touch ~/.worktrees/b/x", a, who));
    passes(run("touch '~/x'", a, who));
  } finally {
    process.env.HOME = home;
  }
});

test("GIT_WORK_TREE before a git command names the worktree it changes", () => {
  const { top, a, b, who } = boundToA();
  refused(run(`GIT_WORK_TREE=${top} git add -A`, a, who), top);
  refused(run("GIT_WORK_TREE=../.. git commit -m x", a, who), top);
  passes(run(`GIT_WORK_TREE=${b} git add -A`, a, who));
  passes(run("GIT_WORK_TREE=. git add -A", a, who));
});

test("pushd moves like cd, and after popd a relative target passes", () => {
  const { top, a, who } = boundToA();
  refused(run(`pushd ${top} && rm README.md`, a, who), top);
  passes(run("pushd .worktrees/a && touch x", top, who));
  passes(run(`pushd ${top} && popd && touch x`, a, who));
});

test("find -delete and perl -i judge the files they change", () => {
  const { top, a, who } = boundToA();
  refused(run(`find ${top} -maxdepth 1 -name '*.md' -delete`, a, who), top);
  passes(run(`find ${top} -maxdepth 1 -name '*.md' -print`, a, who));
  passes(run("find . -name '*.tmp' -delete", a, who));
  refused(run(`perl -pi -e 's/one/two/' ${top}/README.md`, a, who), top);
  refused(run(`perl -i.bak -pe 's/one/two/' ${top}/README.md`, a, who), top);
  passes(run(`perl -ne 'print' ${top}/README.md`, a, who));
  passes(run("perl -pi -e 's/one/two/' README.md", a, who));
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

test("worktree git folders pass, while the main checkout's .git is refused", () => {
  const { top, a, who } = boundToA();
  passes(run(`rm -f ${top}/.git/worktrees/a/index.lock`, a, who));
  passes(run(`rm -f ${top}/.git/worktrees/b/index.lock`, a, who));
  refused(run(`rm -f ${top}/.git/index.lock`, a, who), top);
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

test("Slice 3: wrapped, forced, expanded and user-locked worktree remove are refused", () => {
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
  const clean = join(top, ".worktrees", "clean");
  ok(top, "worktree", "add", "-q", "-b", "clean", clean);
  passes(run(`git worktree remove ${clean}`, a, who));
  ok(top, "worktree", "remove", clean);
  const userLocked = join(top, ".worktrees", "user-locked");
  ok(top, "worktree", "add", "-q", "-b", "user-locked", userLocked);
  ok(top, "worktree", "lock", "--reason", "keep me", userLocked);
  refused(run(`git worktree remove ${userLocked}`, a, who), "locked");
});

test("review fixes: redirects, --git-dir/GIT_DIR, --work-tree checkout, and config symlinks cannot bypass guards", () => {
  const { top, a, who } = boundToA();
  const dirty = join(top, ".worktrees", "dirty2");
  ok(top, "worktree", "add", "-q", "-b", "dirty2", dirty);
  writeFileSync(join(dirty, "untracked.txt"), "keep\n");
  // 1. Output redirect on git worktree remove --force
  refused(run(`git worktree remove --force ${dirty} >/dev/null`, top, who));
  // 2. --git-dir / GIT_DIR on git worktree remove from outside the repo
  refused(
    run(
      `git --git-dir=${top}/.git worktree remove --force ${dirty}`,
      scratch,
      who,
    ),
  );
  refused(
    run(
      `GIT_DIR=${top}/.git git worktree remove --force ${dirty}`,
      scratch,
      who,
    ),
  );
  // 3. --git-dir / GIT_DIR on git symbolic-ref mutating the main checkout
  refused(
    run(`git --git-dir=${top}/.git symbolic-ref HEAD refs/heads/a`, a, who),
  );
  refused(
    run(`GIT_DIR=${top}/.git git symbolic-ref HEAD refs/heads/a`, a, who),
  );
  // 4. --git-dir (even opted out) + --work-tree=<top> checkout -- README.md
  const other = join(scratch, "other-opt-out");
  ok(scratch, "init", "-q", "-b", "main", other);
  ok(other, "config", "hermetic.guard", "off");
  refused(
    run(
      `git --git-dir=${other}/.git --work-tree=${top} checkout -- README.md`,
      a,
      who,
    ),
  );
});
