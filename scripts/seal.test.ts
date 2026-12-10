// proves: seal/clean-clone-check, seal/truth-sweep-and-pre-land-guard, seal/unresolved-pivots, seal/squash-if-non-squash-forge, seal/open-pr-and-wait-on-ci, seal/patch-series-fallback
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  discoverBranchTickets,
  discoverBranchTicketSets,
  formatPrBody,
  hasClosingLine,
  preLandGuard,
  squashBranch,
  unresolvedPivots,
} from "../plugins/magnum-opus/lib/seal.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins/magnum-opus/lib/run-ts");
const sealScript = join(root, "plugins/magnum-opus/lib/seal.ts");

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function makeTempRepo(): { dir: string; bare: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "seal-test-"));
  const bare = join(base, "origin.git");
  const dir = join(base, "repo");
  mkdirSync(bare, { recursive: true });
  mkdirSync(dir, { recursive: true });
  git(bare, "init", "--bare", "-b", "main");
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, ".github"), { recursive: true });
  writeFileSync(
    join(dir, ".github/pull_request_template.md"),
    "## What changes\n\n## Why\n\n## Proof\n",
  );
  writeFileSync(
    join(dir, "check.sh"),
    "#!/bin/sh\ntest -f committed.txt\n",
  );
  chmodSync(join(dir, "check.sh"), 0o755);
  writeFileSync(join(dir, "committed.txt"), "ok\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "Initial commit");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-u", "origin", "main");
  git(dir, "remote", "set-head", "origin", "--auto");
  return {
    dir,
    bare,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("clean-clone runs checks in a fresh clone without untracked fixtures", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(
      join(dir, "check.sh"),
      "#!/bin/sh\ntest -f untracked-fixture.txt\n",
    );
    git(dir, "add", "check.sh");
    git(dir, "commit", "-m", "Slice 1 of 1: require fixture");
    // Create untracked fixture in working tree: local check would pass, clean clone must fail!
    writeFileSync(join(dir, "untracked-fixture.txt"), "local only\n");

    const failRun = spawnSync(
      runTs,
      [sealScript, "clean-clone", "--repo", dir, "--cmd", "./check.sh"],
      { encoding: "utf8" },
    );
    assert.notEqual(
      failRun.status,
      0,
      "clean-clone must fail when test relies on untracked local fixture",
    );

    // Now commit the fixture and verify clean-clone passes.
    git(dir, "add", "untracked-fixture.txt");
    git(dir, "commit", "-m", "Fix: commit fixture");
    const passRun = spawnSync(
      runTs,
      [sealScript, "clean-clone", "--repo", dir, "--cmd", "./check.sh"],
      { encoding: "utf8" },
    );
    assert.equal(
      passRun.status,
      0,
      `clean-clone should pass when committed: ${passRun.stderr}`,
    );
  } finally {
    cleanup();
  }
});

test("squash-if-non-squash-forge squashes to one commit on non-squash forge without Signed-off-by", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 2: add a");
    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", "b.txt");
    git(dir, "commit", "-m", "Slice 2 of 2: add b");
    git(dir, "push", "-u", "origin", "feat");

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "squash",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Add a and b",
        "--body",
        "## What changes\nAdds a and b.\n\n## Why\nNeeded for feature.\n\n## Proof\n./check.sh passed.",
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, `squash should exit 0: ${r.stderr}`);

    const count = git(dir, "rev-list", "--count", "origin/main..HEAD");
    assert.equal(count, "1", "non-squash forge should squash to 1 commit");
    const msg = git(dir, "log", "-1", "--format=%B");
    assert.match(msg, /^Add a and b/);
    assert.doesNotMatch(msg, /Signed-off-by:/i);
  } finally {
    cleanup();
  }
});

test("pr-handoff opens PR from template, waits on CI, and never merges or adds Signed-off-by", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    git(dir, "push", "-u", "origin", "feat");

    const binDir = join(dir, ".bin");
    const ghLog = join(dir, ".gh.log");
    const checksCount = join(dir, ".checks-count");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "pr create") echo "https://example.invalid/org/repo/pull/42" ;;
  "pr checks")
    if [ ! -f "${checksCount}" ]; then
      touch "${checksCount}"
      echo "no checks reported on the 'feat' branch" >&2
      exit 1
    fi
    echo "ci/check pass"
    ;;
esac
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    // Unpushed local commit must fail fast before gh pr create
    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", "b.txt");
    git(dir, "commit", "-m", "Fix: unpushed commit");
    const unpushed = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Add a",
        "--what",
        "Adds a.txt.",
        "--why",
        "Serves Goal 1.",
        "--proof",
        "./check.sh passed on HEAD.",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.notEqual(unpushed.status, 0, "pr must fail when HEAD is unpushed");
    assert.match(unpushed.stderr, /not pushed/);

    git(dir, "push", "origin", "feat");
    const r = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Add a",
        "--what",
        "Adds a.txt.",
        "--why",
        "Serves Goal 1.",
        "--proof",
        "./check.sh passed on HEAD.",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(r.status, 0, `pr handoff should exit 0: ${r.stderr}`);
    const log = readFileSync(ghLog, "utf8");
    assert.match(log, /GH pr create .*--base main /);
    assert.match(log, /GH pr checks /);
    assert.doesNotMatch(log, /GH pr merge /);
    assert.doesNotMatch(r.stdout, /Signed-off-by:/i);
  } finally {
    cleanup();
  }
});

test("pre-land blocks Red commits, local paths in diff or body, and missing PR body paths", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "real.txt"), "ok\n");
    git(dir, "add", "real.txt");
    git(dir, "commit", "-m", "Red 1 of 1: failing test");

    const redRun = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Changed `real.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(redRun.status, 0, "pre-land must block Red commit");
    assert.match(redRun.stderr, /Red 1 of 1:/);

    // Replace Red commit with Slice commit containing a local path in diff
    git(dir, "reset", "--soft", "origin/main");
    const fakeLocalPath = ["", "home", "alice", "project", "secret.txt"].join(
      "/",
    );
    writeFileSync(
      join(dir, "real.txt"),
      `path=${fakeLocalPath}\n`,
    );
    git(dir, "add", "real.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add real.txt");

    const pathRun = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Changed `real.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(
      pathRun.status,
      0,
      "pre-land must block local path in diff",
    );
    assert.match(pathRun.stderr, /local path/i);

    // Fix the file in a Fix: commit, but pass a PR body with a non-existent path
    writeFileSync(join(dir, "real.txt"), "clean\n");
    git(dir, "add", "real.txt");
    git(dir, "commit", "-m", "Fix: remove local path");

    const staleBodyRun = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Updated `src/nonexistent.ts`.",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(
      staleBodyRun.status,
      0,
      "pre-land must block missing path in PR body",
    );
    assert.match(staleBodyRun.stderr, /src\/nonexistent\.ts/);

    // Valid paired Red + Slice commit + valid PR body (with version token like v1.0.0) must pass
    git(dir, "reset", "--soft", "origin/main");
    git(dir, "commit", "--allow-empty", "-m", "Red 1 of 1: failing test");
    writeFileSync(join(dir, "real.txt"), "clean 2\n");
    git(dir, "add", "real.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: clean real.txt");

    const okRun = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Updated `real.txt` for `v1.0.0`.",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      okRun.status,
      0,
      `pre-land should pass when clean: ${okRun.stderr}`,
    );
  } finally {
    cleanup();
  }
});

test("pivots surfaces unresolved Pivot follow-ups unless explicitly closed or handed off", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: defer edge-case caching",
      "-m",
      "Follow-up: add cache invalidation in a follow-up branch.",
    );

    const flagged = spawnSync(
      runTs,
      [sealScript, "pivots", "--repo", dir, "--base", "origin/main"],
      { encoding: "utf8" },
    );
    assert.notEqual(flagged.status, 0, "unresolved Pivot must be flagged");
    assert.match(flagged.stderr, /defer edge-case caching/);

    const handedOff = spawnSync(
      runTs,
      [
        sealScript,
        "pivots",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "## Follow-up\n- defer edge-case caching (distill next)",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      handedOff.status,
      0,
      `handed-off Pivot should pass: ${handedOff.stderr}`,
    );
  } finally {
    cleanup();
  }
});

test("pivots: one Follow-up entry per flagged Pivot hands them all off without quoting their subjects", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 3: add a");
    git(dir, "commit", "--allow-empty", "-m", "Pivot: slice 2 left out, cache");
    git(dir, "commit", "--allow-empty", "-m", "Pivot: slice 3 left out, retry");
    const pivots = (body: string) =>
      spawnSync(
        runTs,
        [
          sealScript,
          "pivots",
          "--repo",
          dir,
          "--base",
          "origin/main",
          "--body",
          body,
        ],
        { encoding: "utf8" },
      );

    for (
      const body of [
        "## Follow-up\n\n- Caching: no eval can fail for it yet.\n- Retries: revisit with a fake clock.\n",
        "## Why\n\nx\n\nFollow-up: caching, once an eval can fail.\nFollow-up: retries, with a fake clock.\n",
      ]
    ) {
      const r = pivots(body);
      assert.equal(r.status, 0, `${body}: ${r.stderr}`);
    }

    for (
      const body of [
        "## Follow-up\n\n- Caching and retries, later.\n",
        "## Follow-up\n\n- Caching, later.\n  - with a sub-point\n",
        "## Why\n\n- one\n- two\n\n## Follow-up\n\nLater.\n",
      ]
    ) {
      const r = pivots(body);
      assert.notEqual(r.status, 0, body);
      assert.match(r.stderr, /slice 2 left out, cache/, body);
      assert.match(r.stderr, /slice 3 left out, retry/, body);
    }
  } finally {
    cleanup();
  }
});

test("pivots allows a non-empty Pivot commit after the last Slice when no follow-up is declared", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");

    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", "b.txt");
    git(dir, "commit", "-m", "Pivot: widen scope and implement b");

    const ok = spawnSync(
      runTs,
      [sealScript, "pivots", "--repo", dir, "--base", "origin/main"],
      { encoding: "utf8" },
    );
    assert.equal(ok.status, 0, `non-empty Pivot should pass: ${ok.stderr}`);

    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: unimplemented follow-up plan",
    );
    const emptyFlagged = spawnSync(
      runTs,
      [sealScript, "pivots", "--repo", dir, "--base", "origin/main"],
      { encoding: "utf8" },
    );
    assert.notEqual(
      emptyFlagged.status,
      0,
      "empty Pivot after last Slice must still be flagged",
    );
  } finally {
    cleanup();
  }
});

// A plan branch: Plan, Slice 1 of 1, then each [title, body] as an empty commit.
function planBranchWith(dir: string, ...pivots: [string, string?][]) {
  git(dir, "switch", "-c", "feat");
  git(dir, "commit", "--allow-empty", "-m", "Plan: add a");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-m", "Slice 1 of 1: add a");
  for (const [title, body] of pivots) {
    const args = ["commit", "--allow-empty", "-m", title];
    if (body) args.push("-m", body);
    git(dir, ...args);
  }
}

function runPivots(dir: string) {
  return spawnSync(
    runTs,
    [sealScript, "pivots", "--repo", dir, "--base", "origin/main"],
    { encoding: "utf8" },
  );
}

test("pivots passes an empty rebase record at the tip, for any one-word base", () => {
  for (const base of ["origin/main", "trunk"]) {
    const { dir, cleanup } = makeTempRepo();
    try {
      planBranchWith(dir, [`Pivot: Rebased on ${base}`]);
      const r = runPivots(dir);
      assert.equal(r.status, 0, `rebase on ${base} must pass: ${r.stderr}`);
      assert.equal(r.stdout + r.stderr, "");
    } finally {
      cleanup();
    }
  }
});

test("pivots passes a rebase record followed by a Fix commit", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    planBranchWith(dir, ["Pivot: Rebased on main"]);
    writeFileSync(join(dir, "a.txt"), "a, fixed\n");
    git(dir, "commit", "-am", "Fix: typo");
    const r = runPivots(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});

test("pivots flags a rebase-like title whose base is not one word", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    planBranchWith(dir, ["Pivot: Rebased on x, drop slice 2"]);
    const r = runPivots(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Rebased on x, drop slice 2/);
  } finally {
    cleanup();
  }
});

test("pivots flags a rebase record whose body holds a Follow-up line", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    planBranchWith(dir, [
      "Pivot: Rebased on main",
      "Follow-up: re-check the cut cache test",
    ]);
    const sha = git(dir, "rev-parse", "--short=7", "HEAD");
    const r = runPivots(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`${sha} Pivot: Rebased on main`));
  } finally {
    cleanup();
  }
});

test("pivots names only the open Pivot after a rebase record", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    planBranchWith(dir, ["Pivot: Rebased on main"], ["Pivot: drop slice 2"]);
    const r = runPivots(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Pivot: drop slice 2/);
    assert.doesNotMatch(r.stderr, /Rebased on main/);
  } finally {
    cleanup();
  }
});

test("pivots flags a Pivot exactly when it holds an open item or is an empty non-rebase Pivot after the last Slice", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "commit", "--allow-empty", "-m", "Plan: add a");
    const titles = [
      "Pivot: Rebased on main",
      "Pivot: Rebased on origin/main",
      "Pivot: Rebased",
      "Pivot: Rebased on main and drop b",
      "Pivot: drop slice 2",
    ];
    const bodies = [
      "",
      "Blocker: x",
      "Follow-up: x",
      "Deferred: x",
      "Resolved: x",
      "Closed: x",
      "Landed on main: x",
    ];
    let n = 0;
    for (const title of titles) {
      for (const body of bodies) {
        for (const empty of [true, false]) {
          const branch = `p${n++}`;
          git(dir, "switch", "-q", "-c", branch, "main");
          writeFileSync(join(dir, "a.txt"), "a\n");
          git(dir, "add", "a.txt");
          git(dir, "commit", "-q", "-m", "Slice 1 of 1: add a");
          if (!empty) writeFileSync(join(dir, "b.txt"), `${branch}\n`);
          git(dir, "add", "-A");
          const args = ["commit", "-q", "--allow-empty", "-m", title];
          if (body) args.push("-m", body);
          git(dir, ...args);
          const isRebase = /^Pivot: Rebased on \S+$/.test(title);
          const open = /^(?:Blocker|Follow-up|Deferred):/.test(body);
          const closed = /^(?:Resolved|Closed):/.test(body);
          const want = open || (empty && !isRebase && !closed);
          const got = !unresolvedPivots({ repoDir: dir, base: "main" }).ok;
          assert.equal(
            got,
            want,
            `${title} | ${body || "(no body)"} | empty=${empty}`,
          );
        }
      }
    }
  } finally {
    cleanup();
  }
});

test("pivots passes the rebase step's own record, title read from its skill", () => {
  const skill = readFileSync(
    join(root, "plugins/magnum-opus/skills/cohobate/SKILL.md"),
    "utf8",
  );
  const form = skill.match(/`(Pivot: Rebased on <base>)`/)?.[1];
  assert.ok(
    form,
    "cohobate's SKILL.md no longer names its rebase record title",
  );
  const { dir, cleanup } = makeTempRepo();
  try {
    planBranchWith(dir, [
      form.replace("<base>", "trunk"),
      "Landed on trunk:\n- words.sh ignores glob characters.\n\n" +
      "Cut: the branch's own glob fix, which trunk made moot.\n\n" +
      "Changes to follow: none.\n\nCloses #7",
    ]);
    const r = runPivots(dir);
    assert.equal(r.status, 0, r.stderr);
    const sets = discoverBranchTicketSets({
      repoDir: dir,
      base: "origin/main",
    });
    assert.deepEqual(sets.blocked, []);
  } finally {
    cleanup();
  }
});

test("format-patch writes bisectable patch series with cover letter, trailers, and no Plan/Pivot/Red/Sign-off", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "remote", "remove", "origin");
    git(dir, "switch", "-c", "feat");
    git(dir, "commit", "--allow-empty", "-m", "Plan: add feature");
    git(dir, "commit", "--allow-empty", "-m", "Pivot: adjust scope");
    writeFileSync(join(dir, "test.txt"), "red test\n");
    git(dir, "add", "test.txt");
    git(dir, "commit", "-m", "Red 1 of 1: failing test");
    writeFileSync(join(dir, "impl.txt"), "impl\n");
    git(dir, "add", "impl.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add feature");

    const outDir = join(dir, ".patches");
    const r = spawnSync(
      runTs,
      [
        sealScript,
        "format-patch",
        "--repo",
        dir,
        "--base",
        "main",
        "--out",
        outDir,
        "--title",
        "Add feature",
        "--body",
        "Summary of feature.",
        "--trailer",
        "Refs: #123",
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, `format-patch should exit 0: ${r.stderr}`);

    const cover = readFileSync(join(outDir, "0000-cover-letter.patch"), "utf8");
    assert.match(cover, /Add feature/);
    assert.match(cover, /Summary of feature\./);
    assert.doesNotMatch(cover, /Signed-off-by:/i);

    const patch1 = readFileSync(
      join(outDir, "0001-Slice-1-of-1-add-feature.patch"),
      "utf8",
    );
    assert.match(patch1, /Refs: #123/);
    assert.match(patch1, /test\.txt/);
    assert.match(patch1, /impl\.txt/);
    assert.doesNotMatch(patch1, /Signed-off-by:/i);
    assert.equal(
      existsSync(join(outDir, "0002-Slice-1-of-1-add-feature.patch")),
      false,
      "Plan, Pivot, and Red commits should be omitted/folded",
    );
  } finally {
    cleanup();
  }
});

test("checks returns failing check names, run ID, and bounded failed log tail, exiting non-zero", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    git(dir, "push", "-u", "origin", "feat");
    const headSha = git(dir, "rev-parse", "HEAD");

    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const ghLog = join(dir, "gh.log");
    const hugeLog = Array.from(
      { length: 200 },
      (_, i) => `line-${i}: ${"x".repeat(40)}`,
    ).join("\n");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "pr view")
    echo '{"headRefOid":"${headSha}"}'
    exit 0
    ;;
  "pr checks")
    case " $* " in
      *" --json "*)
        cat <<'JSON'
[
  {"name":"unit-tests","state":"FAILURE","bucket":"fail","link":"https://github.com/o/r/actions/runs/987654/job/111","workflow":"CI"},
  {"name":"external-lint","state":"FAILURE","bucket":"fail","link":"https://external.example.com/build/42","workflow":""},
  {"name":"fmt","state":"SUCCESS","bucket":"pass","link":"https://github.com/o/r/actions/runs/987654/job/222","workflow":"CI"}
]
JSON
        exit 0
        ;;
      *)
        echo "unit-tests fail" >&2
        exit 1
        ;;
    esac
    ;;
  "run view")
    cat <<'LOG'
${hugeLog}
FAIL: expected 1 to equal 2
LOG
    exit 0
    ;;
esac
exit 1
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "5",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.notEqual(
      r.status,
      0,
      "checks must exit non-zero when a check fails",
    );
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.headSha, headSha);
    assert.equal(parsed.failing.length, 2);

    const actionsFail = parsed.failing.find((c: { name: string }) =>
      c.name === "unit-tests"
    );
    assert.ok(actionsFail, "unit-tests should be in failing checks");
    assert.equal(actionsFail.runId, "987654");
    assert.match(actionsFail.logTail, /FAIL: expected 1 to equal 2/);
    assert.ok(
      actionsFail.logTail.length <= 4200,
      `logTail should be bounded, got ${actionsFail.logTail.length}`,
    );

    const externalFail = parsed.failing.find((c: { name: string }) =>
      c.name === "external-lint"
    );
    assert.ok(externalFail, "external-lint should be in failing checks");
    assert.equal(externalFail.runId, null);
    assert.equal(externalFail.link, "https://external.example.com/build/42");

    const log = readFileSync(ghLog, "utf8");
    assert.doesNotMatch(log, /GH pr create/);
    assert.doesNotMatch(log, /GH pr merge/);
  } finally {
    cleanup();
  }
});

test("checks waits for HEAD when old-SHA checks linger and retries on no checks reported", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    const oldSha = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", "b.txt");
    git(dir, "commit", "-m", "Fix: push fix");
    git(dir, "push", "-u", "origin", "feat");
    const headSha = git(dir, "rev-parse", "HEAD");

    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const ghLog = join(dir, "gh.log");
    const viewCountFile = join(dir, "view.count");
    const checksCountFile = join(dir, "checks.count");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "pr view")
    n=0
    [ -f "${viewCountFile}" ] && n=$(cat "${viewCountFile}")
    n=$((n + 1))
    echo "$n" > "${viewCountFile}"
    if [ "$n" -eq 1 ]; then
      echo '{"headRefOid":"${oldSha}"}'
    else
      echo '{"headRefOid":"${headSha}"}'
    fi
    exit 0
    ;;
  "pr checks")
    n=0
    [ -f "${checksCountFile}" ] && n=$(cat "${checksCountFile}")
    n=$((n + 1))
    echo "$n" > "${checksCountFile}"
    if [ "$n" -eq 1 ]; then
      echo "no checks reported on the 'feat' branch" >&2
      exit 1
    fi
    echo "All checks were successful"
    exit 0
    ;;
esac
exit 1
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "5",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(
      r.status,
      0,
      `checks should exit 0 once HEAD checks pass: ${r.stderr}`,
    );
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.headSha, headSha);
    assert.match(parsed.summary, /All checks were successful/);
    assert.deepEqual(parsed.failing, []);

    const log = readFileSync(ghLog, "utf8");
    assert.doesNotMatch(log, /GH pr create/);
    assert.doesNotMatch(log, /GH pr merge/);
  } finally {
    cleanup();
  }
});

test("checks reports pr-head-mismatch, pr-checks fallback, cancel bucket, and large log tails", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    const headSha = git(dir, "rev-parse", "HEAD");

    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const gh = join(binDir, "gh");

    // 1. pr-head-mismatch when PR headRefOid never catches up to HEAD
    writeFileSync(
      gh,
      `#!/bin/sh
case "$1 $2" in
  "pr view") echo '{"headRefOid":"0000000000000000000000000000000000000000"}' ;;
esac
`,
    );
    chmodSync(gh, 0o755);
    const mismatch = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      },
    );
    assert.equal(mismatch.status, 1);
    const mismatchJson = JSON.parse(mismatch.stdout);
    assert.equal(mismatchJson.ok, false);
    assert.equal(mismatchJson.failing[0].name, "pr-head-mismatch");

    // 2. pr-checks fallback when --json fails
    writeFileSync(
      gh,
      `#!/bin/sh
case "$1 $2" in
  "pr view") echo '{"headRefOid":"${headSha}"}' ;;
  "pr checks")
    case " $* " in
      *" --json "*) echo "json unavailable" >&2; exit 1 ;;
      *) echo "raw watch failure" >&2; exit 1 ;;
    esac
    ;;
esac
`,
    );
    chmodSync(gh, 0o755);
    const fallback = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      },
    );
    assert.equal(fallback.status, 1);
    const fallbackJson = JSON.parse(fallback.stdout);
    assert.equal(fallbackJson.failing[0].name, "pr-checks");
    assert.match(fallbackJson.failing[0].logTail, /raw watch failure/);

    // 3. cancel bucket and >1 MiB log tail preserved
    writeFileSync(
      gh,
      `#!/bin/sh
case "$1 $2" in
  "pr view") echo '{"headRefOid":"${headSha}"}' ;;
  "pr checks")
    case " $* " in
      *" --json "*)
        echo '[{"name":"cancelled-job","state":"CANCELLED","bucket":"cancel","link":"https://github.com/o/r/actions/runs/555/job/1","workflow":"CI"}]'
        exit 0
        ;;
      *) echo "cancelled" >&2; exit 1 ;;
    esac
    ;;
  "run view")
    yes 0123456789abcdef0123456789abcdef | head -n 45000
    echo "FAIL: sentinel at tail"
    ;;
esac
`,
    );
    chmodSync(gh, 0o755);
    const large = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      },
    );
    assert.equal(large.status, 1);
    const largeJson = JSON.parse(large.stdout);
    assert.equal(largeJson.failing[0].bucket, "cancel");
    assert.match(largeJson.failing[0].logTail, /FAIL: sentinel at tail/);

    // 4. persistent "no checks reported" exits non-zero in checks
    writeFileSync(
      gh,
      `#!/bin/sh
case "$1 $2" in
  "pr view") echo '{"headRefOid":"${headSha}"}' ;;
  "pr checks") echo "no checks reported on the feat branch" >&2; exit 1 ;;
esac
`,
    );
    chmodSync(gh, 0o755);
    const noChecks = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "1",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      },
    );
    assert.equal(noChecks.status, 1);
    const noChecksJson = JSON.parse(noChecks.stdout);
    assert.equal(noChecksJson.ok, false);
    assert.equal(noChecksJson.failing[0].name, "no-checks-reported");
  } finally {
    cleanup();
  }
});

test("checks rejects invalid flags and surfaces missing gh without hanging", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");

    const badDelay = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "abc",
      ],
      { encoding: "utf8", timeout: 2000 },
    );
    assert.notEqual(badDelay.status, 0);
    assert.match(badDelay.stderr, /--retry-delay-ms/);

    const badBranch = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "--repo=attacker/repo",
        "--retry-delay-ms",
        "1",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(badBranch.status, 0);
    assert.match(badBranch.stderr, /invalid branch/);

    const badHead = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--head",
        "--show-toplevel",
        "--retry-delay-ms",
        "1",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(badHead.status, 0);
    assert.match(badHead.stderr, /invalid head/);

    // Missing gh executable surfaces gh-error instead of pr-head-mismatch
    const binDir = join(dir, "only-git-deno");
    mkdirSync(binDir, { recursive: true });
    symlinkSync(
      spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim(),
      join(binDir, "git"),
    );
    const denoPath = spawnSync("which", ["deno"], { encoding: "utf8" }).stdout
      .trim();
    if (denoPath) symlinkSync(denoPath, join(binDir, "deno"));
    const nodePath = spawnSync("which", ["node"], { encoding: "utf8" }).stdout
      .trim();
    if (nodePath) symlinkSync(nodePath, join(binDir, "node"));

    const missingGh = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--retry-delay-ms",
        "1",
      ],
      { encoding: "utf8", env: { ...process.env, PATH: binDir } },
    );
    assert.equal(missingGh.status, 1);
    const missingJson = JSON.parse(missingGh.stdout);
    assert.equal(missingJson.failing[0].name, "gh-error");
  } finally {
    cleanup();
  }
});

test("pre-land requires Closes/Fixes/Resolves for branch Ticket: lines and ignores Pivot-blocked or SHA refs", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix ticket 42",
      "-m",
      "Ticket: #42",
    );
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: fix a");

    const missing = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Fixed `a.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(
      missing.status,
      0,
      "pre-land must fail when PR body omits Closes #42",
    );
    assert.match(missing.stderr, /#42/);

    // Accepts Closes, Fixes, or Resolves
    for (const kw of ["Closes #42", "Fixes #42", "Resolves: #42"]) {
      const ok = spawnSync(
        runTs,
        [
          sealScript,
          "pre-land",
          "--repo",
          dir,
          "--base",
          "origin/main",
          "--body",
          `Fixed \`a.txt\`.\n\n${kw}`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(
        ok.status,
        0,
        `pre-land should accept ${kw}: ${ok.stderr}`,
      );
    }

    // Pivot: Blocked on #42 or Closes: <sha> with no active ticket is not required
    git(dir, "reset", "--soft", "origin/main");
    git(dir, "commit", "--allow-empty", "-m", "Plan: no ticket");
    writeFileSync(join(dir, "b.txt"), "b\n");
    git(dir, "add", "b.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add b");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: Blocked on #42",
      "-m",
      "Blocker: waiting on #42\nTicket: #42",
    );
    const pivotSha = git(dir, "rev-parse", "HEAD");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Fix: resolve pivot",
      "-m",
      `Closes: ${pivotSha}\nTicket: ${pivotSha.slice(0, 7)}`,
    );

    const noTicketOk = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Added `b.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      noTicketOk.status,
      0,
      `pre-land must not require Pivot-blocked #42 or SHA ${pivotSha}: ${noTicketOk.stderr}`,
    );

    // Plan Ticket: #42 blocked by Pivot: Blocked on #42 emits no Closes line
    git(dir, "reset", "--soft", "origin/main");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix 42",
      "-m",
      "Ticket: #42",
    );
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: Blocked on #42",
      "-m",
      "Blocker: waiting on #42\nTicket: #42",
    );
    const blockedOk = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        "Added `b.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      blockedOk.status,
      0,
      `pre-land must not require Plan ticket #42 when blocked by Pivot: ${blockedOk.stderr}`,
    );
  } finally {
    cleanup();
  }
});

test("format-body, squash, and format-patch preserve repeatable --closes, dedupe, and reject empty --closes", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    git(dir, "push", "-u", "origin", "feat");

    const empty = spawnSync(
      runTs,
      [
        sealScript,
        "format-body",
        "--repo",
        dir,
        "--body",
        "Hi",
        "--closes",
        "",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(empty.status, 0, "empty --closes must fail fast");

    const bodyRun = spawnSync(
      runTs,
      [
        sealScript,
        "format-body",
        "--repo",
        dir,
        "--body",
        "Summary of `a.txt`.",
        "--closes",
        "#42",
        "--closes",
        "#43",
        "--closes",
        "#42",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      bodyRun.status,
      0,
      `format-body should exit 0: ${bodyRun.stderr}`,
    );
    assert.match(bodyRun.stdout, /^Closes #42$/m);
    assert.match(bodyRun.stdout, /^Closes #43$/m);
    assert.equal(
      bodyRun.stdout.match(/Closes #42/g)?.length,
      1,
      "duplicate --closes #42 must emit once",
    );

    const preLandOk = spawnSync(
      runTs,
      [
        sealScript,
        "pre-land",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--body",
        bodyRun.stdout,
        "--closes",
        "#42",
        "--closes",
        "#43",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      preLandOk.status,
      0,
      `pre-land should exit 0 with formatted body: ${preLandOk.stderr}`,
    );

    // squash preserves --closes
    const sqRun = spawnSync(
      runTs,
      [
        sealScript,
        "squash",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Add a",
        "--body",
        "Summary.",
        "--closes",
        "#42",
        "--closes",
        "#43",
      ],
      { encoding: "utf8" },
    );
    assert.equal(sqRun.status, 0, `squash should exit 0: ${sqRun.stderr}`);
    const sqMsg = git(dir, "log", "-1", "--format=%B");
    assert.match(sqMsg, /^Closes #42$/m);
    assert.match(sqMsg, /^Closes #43$/m);

    // format-patch preserves --closes
    const outDir = join(dir, ".patches");
    const fpRun = spawnSync(
      runTs,
      [
        sealScript,
        "format-patch",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--out",
        outDir,
        "--title",
        "Add a",
        "--body",
        "Summary.",
        "--closes",
        "#42",
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      fpRun.status,
      0,
      `format-patch should exit 0: ${fpRun.stderr}`,
    );
    const cover = readFileSync(join(outDir, "0000-cover-letter.patch"), "utf8");
    assert.match(cover, /^Closes #42$/m);
  } finally {
    cleanup();
  }
});

test("pr verifies open ticket in mock tracker, posts closure comment, includes Closes #42, and mock forge closes on merge", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix bug 42",
      "-m",
      "Ticket: #42",
    );
    writeFileSync(join(dir, "fix.txt"), "fixed\n");
    git(dir, "add", "fix.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: fix bug");
    git(dir, "push", "-u", "origin", "feat");

    const binDir = join(dir, ".bin");
    const ghLog = join(dir, ".gh.log");
    const issueState = join(dir, ".issue-42-state");
    const prBodyFile = join(dir, ".pr-body.txt");
    writeFileSync(issueState, "OPEN");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "issue view")
    state=$(cat "${issueState}")
    echo "{\\"state\\":\\"$state\\"}"
    ;;
  "issue comment")
    echo "COMMENT $*" >> "${ghLog}"
    ;;
  "pr create")
    while [ $# -gt 0 ]; do
      if [ "$1" = "--body" ]; then
        printf '%s' "$2" > "${prBodyFile}"
        break
      fi
      shift
    done
    echo "https://example.invalid/org/repo/pull/99"
    ;;
  "pr checks")
    echo "ci/check pass"
    ;;
  "pr merge")
    if grep -qE '(^|[[:space:]])(Closes|Fixes|Resolves):?[[:space:]]+#42([[:space:]]|$)' "${prBodyFile}"; then
      printf 'CLOSED' > "${issueState}"
    fi
    ;;
esac
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Fix bug #42",
        "--what",
        "Fixes `fix.txt`.",
        "--why",
        "Resolves bug.",
        "--proof",
        "./check.sh passed.",
      ],
      { encoding: "utf8", env },
    );
    assert.equal(r.status, 0, `pr should exit 0: ${r.stderr}`);

    const log = readFileSync(ghLog, "utf8");
    assert.match(log, /GH issue view 42/);
    assert.match(log, /GH issue comment 42/);
    const body = readFileSync(prBodyFile, "utf8");
    assert.match(body, /^Closes #42$/m);

    // Mock forge closes #42 when PR is merged
    spawnSync(join(binDir, "gh"), ["pr", "merge", "99"], { encoding: "utf8" });
    assert.equal(readFileSync(issueState, "utf8"), "CLOSED");

    // Closed ticket must not be linked to close
    const closedRun = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Fix bug #42",
        "--body",
        "Fixes `fix.txt`.\n\nCloses #42",
      ],
      { encoding: "utf8", env },
    );
    assert.notEqual(
      closedRun.status,
      0,
      "pr must fail when ticket is already closed in tracker",
    );
    assert.match(closedRun.stderr, /#42/);
  } finally {
    cleanup();
  }
});

test("pr runs unchanged against no-tracker repos when branch has no ticket and no --closes", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: add a");
    git(dir, "push", "-u", "origin", "feat");

    const binDir = join(dir, ".bin");
    const ghLog = join(dir, ".gh.log");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "issue "*)
    echo "no tracker" >&2
    exit 1
    ;;
  "pr create") echo "https://example.invalid/org/repo/pull/100" ;;
  "pr checks") echo "ci/check pass" ;;
esac
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Add a",
        "--body",
        "Added `a.txt`.",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(r.status, 0, `pr should exit 0 without tracker: ${r.stderr}`);
    const log = readFileSync(ghLog, "utf8");
    assert.doesNotMatch(log, /GH issue /);
  } finally {
    cleanup();
  }
});

test("assay regressions: squash->pr, atomic comments, PROJ keys, closing syntax, and boundary guards", () => {
  assert.equal(hasClosingLine("Fixes #42.", "#42"), true);
  assert.equal(hasClosingLine("Closes #42, Closes #43", "#43"), true);
  assert.throws(
    () =>
      preLandGuard({ repoDir: root, base: "-S__nonexistent__", body: "ok" }),
    /invalid --base/,
  );

  const { dir, cleanup } = makeTempRepo();
  try {
    // Symlink escape in formatPrBody
    const outside = join(dirname(dir), `outside-${Date.now()}.txt`);
    writeFileSync(outside, "SECRET=1\n");
    mkdirSync(join(dir, ".github"), { recursive: true });
    const tpl = join(dir, ".github", "pull_request_template.md");
    rmSync(tpl, { force: true });
    symlinkSync(outside, tpl);
    try {
      assert.throws(
        () => formatPrBody({ repoDir: dir, what: "w", why: "y", proof: "p" }),
        /escapes repository/,
      );
    } finally {
      rmSync(join(dir, ".github", "pull_request_template.md"), { force: true });
      rmSync(outside, { force: true });
    }

    // Custom pull_request_template.md fails fast instead of appending generic sections
    writeFileSync(tpl, "## Summary\n\n## Acceptance\n");
    assert.throws(
      () => formatPrBody({ repoDir: dir, what: "w", why: "y", proof: "p" }),
      /custom sections/,
    );
    writeFileSync(tpl, "## What changes\n\n## Why\n\n## Proof\n");

    // Non-GitHub forge: pr --cmd and --checks-cmd work without calling gh
    const { dir: altDir, cleanup: altCleanup } = makeTempRepo();
    try {
      git(altDir, "switch", "-c", "feat-alt");
      git(
        altDir,
        "commit",
        "--allow-empty",
        "-m",
        "Plan: close GAME-1089",
        "-m",
        "Ticket: GAME-1089",
      );
      git(altDir, "commit", "--allow-empty", "-m", "Slice 1 of 1: done");
      git(altDir, "push", "-u", "origin", "feat-alt");
      const fakeBin = join(altDir, "..", "fake-bin");
      mkdirSync(fakeBin, { recursive: true });
      const ghStub = join(fakeBin, "gh");
      writeFileSync(
        ghStub,
        "#!/bin/sh\necho 'gh must not be called' >&2\nexit 99\n",
      );
      chmodSync(ghStub, 0o755);
      const outDir = join(altDir, "..", "pr-env");
      mkdirSync(outDir, { recursive: true });
      const prCmd = [
        `printf '%s' "$SEAL_PR_BASE" > ${join(outDir, "base")}`,
        `printf '%s' "$SEAL_PR_BRANCH" > ${join(outDir, "branch")}`,
        `printf '%s' "$SEAL_PR_TITLE" > ${join(outDir, "title")}`,
        `printf '%s' "$SEAL_PR_BODY" > ${join(outDir, "body")}`,
        `echo 'https://forge.example/pulls/99'`,
      ].join(" && ");
      const checksCmd =
        `test "$SEAL_PR_URL" = "https://forge.example/pulls/99" && echo "checks ok"`;
      const r = spawnSync(
        runTs,
        [
          sealScript,
          "pr",
          "--repo",
          altDir,
          "--base",
          "origin/main",
          "--branch",
          "feat-alt",
          "--title",
          "Fix GAME-1089",
          "--body",
          "## Summary\n\nFixed it.",
          "--cmd",
          prCmd,
          "--checks-cmd",
          checksCmd,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          },
        },
      );
      assert.equal(r.status, 0, `pr --cmd should exit 0: ${r.stderr}`);
      assert.match(r.stdout, /https:\/\/forge\.example\/pulls\/99/);
      assert.match(r.stdout, /checks ok/);
      assert.equal(readFileSync(join(outDir, "base"), "utf8"), "main");
      assert.equal(readFileSync(join(outDir, "branch"), "utf8"), "feat-alt");
      assert.equal(
        readFileSync(join(outDir, "title"), "utf8"),
        "Fix GAME-1089",
      );
      assert.match(
        readFileSync(join(outDir, "body"), "utf8"),
        /Closes GAME-1089/,
      );
    } finally {
      altCleanup();
    }

    // Pivot Follow-up prose mentioning #42 does not drop Plan Ticket: #42; PROJ-123 & squash->pr work; atomic comments
    git(dir, "switch", "-c", "feat");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix 42 and PROJ-123",
      "-m",
      "Ticket: #42 (parser crash), PROJ-123.",
    );
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: defer caching",
      "-m",
      "Follow-up: handle #99 split out of #42.",
    );
    writeFileSync(join(dir, "a.txt"), "1\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: fix");
    assert.deepEqual(
      discoverBranchTickets({ repoDir: dir, base: "origin/main" }),
      [
        "#42",
        "PROJ-123",
      ],
    );

    const fmt = spawnSync(
      runTs,
      [
        sealScript,
        "format-body",
        "--repo",
        dir,
        "--what",
        "Fix",
        "--why",
        "Why",
        "--proof",
        "Ok",
      ],
      { encoding: "utf8" },
    );
    assert.equal(fmt.status, 0, fmt.stderr);
    assert.match(fmt.stdout, /^Closes #42$/m);
    assert.match(fmt.stdout, /^Closes PROJ-123$/m);

    git(dir, "push", "-u", "origin", "feat");
    const sq = spawnSync(
      runTs,
      [
        sealScript,
        "squash",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Fix #42",
        "--body",
        "Fixed `a.txt`.",
      ],
      { encoding: "utf8" },
    );
    assert.equal(sq.status, 0, sq.stderr);

    const binDir = join(dir, ".bin");
    const ghLog = join(dir, ".gh.log");
    const prBodyFile = join(dir, ".pr-body.txt");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH $*" >> "${ghLog}"
case "$1 $2" in
  "issue view")
    if [ "$3" != "42" ]; then echo "unexpected issue: $3" >&2; exit 1; fi
    echo '{"state":"OPEN"}'
    ;;
  "pr create")
    if [ "\${FAIL_CREATE:-0}" = "1" ]; then echo "create failed" >&2; exit 1; fi
    while [ $# -gt 0 ]; do
      if [ "$1" = "--body" ]; then printf '%s' "$2" > "${prBodyFile}"; break; fi
      shift
    done
    echo "https://example.invalid/org/repo/pull/101"
    ;;
  "pr checks") echo "ok" ;;
esac
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    const failCreate = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Fix #42",
        "--what",
        "Fixed `a.txt`.",
        "--why",
        "Bug.",
        "--proof",
        "Ok.",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          FAIL_CREATE: "1",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
        },
      },
    );
    assert.notEqual(failCreate.status, 0);
    assert.doesNotMatch(readFileSync(ghLog, "utf8"), /GH issue comment/);

    writeFileSync(ghLog, "");
    const okPr = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat",
        "--title",
        "Fix #42",
        "--what",
        "Fixed `a.txt`.",
        "--why",
        "Bug.",
        "--proof",
        "Ok.",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(okPr.status, 0, okPr.stderr);
    const bodyText = readFileSync(prBodyFile, "utf8");
    assert.match(bodyText, /^Closes #42$/m);
    assert.match(bodyText, /^Closes PROJ-123$/m);
    assert.match(readFileSync(ghLog, "utf8"), /GH issue comment 42/);
  } finally {
    cleanup();
  }
});

test("Slice 2: pre-land requires Closes for completed and Refs for blocked-pivot tickets (#1, A-1, PROJ-12, group/sub/repo#1)", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    git(dir, "switch", "-c", "feat-tickets");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: work on tickets",
      "-m",
      "Ticket: #1, A-1, PROJ-12, group/sub/repo#1",
    );
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: Blocked on upstream",
      "-m",
      "Blocker: waiting\nTicket: #2, A-2, PROJ-99, group/sub/repo#2",
    );
    writeFileSync(join(dir, "work.txt"), "ok\n");
    git(dir, "add", "work.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: done");

    const missing = preLandGuard({
      repoDir: dir,
      base: "origin/main",
      body: "## What changes\n\nDone.\n",
    });
    assert.equal(missing.ok, false);
    for (const t of ["#1", "A-1", "PROJ-12", "group/sub/repo#1"]) {
      assert.ok(
        missing.errors.some((e) => e.includes(`Closes ${t}`)),
        `expected Closes error for ${t}, got: ${missing.errors.join("\n")}`,
      );
    }

    const ok = preLandGuard({
      repoDir: dir,
      base: "origin/main",
      body: [
        "## What changes",
        "",
        "Done.",
        "",
        "Closes #1",
        "Closes A-1",
        "Closes PROJ-12",
        "Closes group/sub/repo#1",
        "Refs #2",
        "Refs A-2",
        "Refs PROJ-99",
        "Refs group/sub/repo#2",
        "",
      ].join("\n"),
    });
    assert.equal(ok.ok, true, ok.errors.join("\n"));
  } finally {
    cleanup();
  }
});

test("Slice 2: seal.ts pr on Gitea repo verifies #1 is open and creates PR via tea with Closes #1 and </dev/null", () => {
  const { dir, bare, cleanup } = makeTempRepo();
  try {
    git(
      dir,
      "remote",
      "set-url",
      "origin",
      "https://gitea.example.invalid/acme/app.git",
    );
    git(dir, "remote", "set-url", "--push", "origin", bare);
    git(dir, "switch", "-c", "feat-gitea");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix #1",
      "-m",
      "Ticket: #1",
    );
    writeFileSync(join(dir, "fix.txt"), "ok\n");
    git(dir, "add", "fix.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: fixed");
    git(dir, "push", "-u", "origin", "feat-gitea");

    const binDir = join(dir, "..", "tea-bin");
    mkdirSync(binDir, { recursive: true });
    const teaLog = join(dir, "..", "tea.log");
    const prBodyFile = join(dir, "..", "tea-body.txt");
    writeFileSync(
      join(binDir, "gh"),
      "#!/bin/sh\necho 'gh must not be called on Gitea repo' >&2\nexit 99\n",
    );
    chmodSync(join(binDir, "gh"), 0o755);
    writeFileSync(
      join(binDir, "tea"),
      `#!/bin/sh
if [ "$1" = "api" ]; then echo '[]'; exit 0; fi
if [ -t 0 ]; then
  echo 'tea received TTY stdin instead of /dev/null' >&2
  exit 98
fi
echo "TEA $*" >> '${teaLog}'
if [ "$1" = "issues" ] && [ "$2" = "1" ]; then
  echo '{"index":1,"state":"open"}'
  exit 0
fi
if [ "$1" = "pulls" ] && [ "$2" = "create" ]; then
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --description|-d) printf '%s' "$2" > '${prBodyFile}'; shift 2 ;;
      *) shift ;;
    esac
  done
  echo 'https://gitea.example.invalid/acme/app/pulls/1'
  exit 0
fi
if [ "$1" = "comment" ]; then
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(binDir, "tea"), 0o755);

    const r = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--wait-cap-ms",
        "0",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat-gitea",
        "--title",
        "Fix #1",
        "--what",
        "Fixed `fix.txt`.",
        "--why",
        "Bug.",
        "--proof",
        "Ok.",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(
      r.status,
      0,
      `seal pr on Gitea failed: ${r.stderr}\n${r.stdout}`,
    );
    assert.match(
      r.stdout,
      /https:\/\/gitea\.example\.invalid\/acme\/app\/pulls\/1/,
    );
    assert.match(readFileSync(prBodyFile, "utf8"), /^Closes #1$/m);
    assert.match(readFileSync(teaLog, "utf8"), /TEA issues 1/);
    assert.match(readFileSync(teaLog, "utf8"), /TEA pulls create/);
  } finally {
    cleanup();
  }
});

test("Slice 2: multi-forge templates (.gitlab, .gitea), glab PR, and Gitea+Plane AGENTS.md routing", () => {
  const { dir, bare, cleanup } = makeTempRepo();
  try {
    rmSync(join(dir, ".github"), { recursive: true, force: true });
    mkdirSync(join(dir, ".gitlab", "merge_request_templates"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, ".gitlab", "merge_request_templates", "Default.md"),
      "## What changes\n\n## Why\n\n## Proof\n",
    );
    const glBody = formatPrBody({
      repoDir: dir,
      what: "w",
      why: "y",
      proof: "p",
    });
    assert.match(glBody, /## What changes\n\nw/);

    rmSync(join(dir, ".gitlab"), { recursive: true, force: true });
    mkdirSync(join(dir, ".gitea"), { recursive: true });
    writeFileSync(
      join(dir, ".gitea", "pull_request_template.md"),
      "## What changes\n\n## Why\n\n## Proof\n",
    );
    const gtBody = formatPrBody({
      repoDir: dir,
      what: "w2",
      why: "y2",
      proof: "p2",
    });
    assert.match(gtBody, /## What changes\n\nw2/);

    // Gitea + Plane repo: tea creates PR, but never checks or comments on Plane ticket PROJ-12 or #1
    git(
      dir,
      "remote",
      "set-url",
      "origin",
      "https://gitea.example.invalid/acme/app.git",
    );
    git(dir, "remote", "set-url", "--push", "origin", bare);
    writeFileSync(
      join(dir, "AGENTS.md"),
      "# Repo\n\nTracker: Plane (close-on-merge only).\n",
    );
    git(dir, "add", "AGENTS.md");
    git(dir, "commit", "-m", "Add AGENTS.md");
    git(dir, "push", "origin", "main");

    git(dir, "switch", "-c", "feat-plane");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix PROJ-12",
      "-m",
      "Ticket: PROJ-12",
    );
    writeFileSync(join(dir, "p.txt"), "ok\n");
    git(dir, "add", "p.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: done");
    git(dir, "push", "-u", "origin", "feat-plane");

    const binDir = join(dir, "..", "plane-bin");
    mkdirSync(binDir, { recursive: true });
    const teaLog = join(dir, "..", "plane-tea.log");
    writeFileSync(
      join(binDir, "tea"),
      `#!/bin/sh
if [ "$1" = "api" ]; then echo '[]'; exit 0; fi
echo "TEA $*" >> '${teaLog}'
if [ "$1" = "pulls" ] && [ "$2" = "create" ]; then
  echo 'https://gitea.example.invalid/acme/app/pulls/2'
  exit 0
fi
echo "unexpected tea call: $*" >&2
exit 97
`,
    );
    chmodSync(join(binDir, "tea"), 0o755);
    const rPlane = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--wait-cap-ms",
        "0",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat-plane",
        "--title",
        "Fix PROJ-12",
        "--body",
        "## Summary\n\nDone.\n\nCloses PROJ-12\n",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(rPlane.status, 0, `Gitea+Plane pr failed: ${rPlane.stderr}`);
    assert.doesNotMatch(readFileSync(teaLog, "utf8"), /TEA issues/);
    assert.doesNotMatch(readFileSync(teaLog, "utf8"), /TEA comment/);
  } finally {
    cleanup();
  }
});

test("Fix: glab PR verifies open tickets and comments on MR creation, and squashBranch preserves Refs for blocked-pivot tickets", () => {
  const { dir, bare, cleanup } = makeTempRepo();
  try {
    git(dir, "remote", "set-url", "origin", "https://gitlab.com/acme/app.git");
    git(dir, "remote", "set-url", "--push", "origin", bare);
    git(dir, "switch", "-c", "feat-glab");
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix #1 and #2",
      "-m",
      "Ticket: #1, #2",
    );
    git(
      dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: Blocked on #2",
      "-m",
      "Blocker: upstream\nTicket: #2",
    );
    writeFileSync(join(dir, "g.txt"), "ok\n");
    git(dir, "add", "g.txt");
    git(dir, "commit", "-m", "Slice 1 of 1: done");

    squashBranch({
      repoDir: dir,
      base: "origin/main",
      branch: "feat-glab",
      title: "Fix #1",
      body: "Done.",
    });
    const squashedMsg = git(dir, "log", "-1", "--format=%B");
    assert.match(squashedMsg, /^Closes #1$/m);
    assert.match(squashedMsg, /^Refs #2$/m);

    const binDir = join(dir, "..", "glab-bin");
    mkdirSync(binDir, { recursive: true });
    const glabLog = join(dir, "..", "glab.log");
    writeFileSync(
      join(binDir, "glab"),
      `#!/bin/sh
if [ "$1" = "api" ]; then echo '[]'; exit 0; fi
echo "GLAB $*" >> '${glabLog}'
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  echo '{"state":"opened"}'
  exit 0
fi
if [ "$1" = "mr" ] && [ "$2" = "create" ]; then
  echo 'https://gitlab.com/acme/app/-/merge_requests/1'
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "note" ]; then
  exit 0
fi
exit 0
`,
    );
    chmodSync(join(binDir, "glab"), 0o755);
    const rGlab = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--wait-cap-ms",
        "0",
        "--repo",
        dir,
        "--base",
        "origin/main",
        "--branch",
        "feat-glab",
        "--title",
        "Fix #1",
        "--body",
        "## Summary\n\nDone.\n\nCloses #1\n",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(rGlab.status, 0, `glab pr failed: ${rGlab.stderr}`);
    const log = readFileSync(glabLog, "utf8");
    assert.match(log, /GLAB issue view 1/);
    assert.match(log, /GLAB mr create/);
    assert.match(log, /GLAB issue note 1 --message/);
  } finally {
    cleanup();
  }
});

test("seal checks runs with --checks-cmd without gh or origin/main", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    // Local-only repo on trunk with no remote and no origin/main, plus a gh stub that fails if called.
    git(dir, "branch", "-M", "trunk");
    git(dir, "checkout", "-q", "-b", "feat");
    writeFileSync(join(dir, "feat.txt"), "ok\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "feat work\n\nTicket: #42");
    const headSha = git(dir, "rev-parse", "HEAD");

    const binDir = join(dir, ".fake-bin");
    mkdirSync(binDir, { recursive: true });
    const ghLog = join(dir, "gh.log");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
echo "GH_CALLED $*" >> '${ghLog}'
exit 99
`,
    );
    chmodSync(join(binDir, "gh"), 0o755);

    const passRun = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--checks-cmd",
        "printf 'custom checks ok\\n'",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(
      passRun.status,
      0,
      `checks --checks-cmd failed: ${passRun.stderr}`,
    );
    const passJson = JSON.parse(passRun.stdout);
    assert.equal(passJson.ok, true);
    assert.equal(passJson.headSha, headSha);
    assert.match(passJson.summary, /custom checks ok/);
    assert.deepEqual(passJson.failing, []);
    assert.equal(existsSync(ghLog), false, "gh must not be called");

    const failRun = spawnSync(
      runTs,
      [
        sealScript,
        "checks",
        "--repo",
        dir,
        "--branch",
        "feat",
        "--checks-cmd",
        "echo 'check boom' >&2; exit 2",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    assert.notEqual(failRun.status, 0);
    const failJson = JSON.parse(failRun.stdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.headSha, headSha);
    assert.equal(failJson.failing.length, 1);
    assert.match(failJson.failing[0].logTail, /check boom/);
    assert.equal(existsSync(ghLog), false, "gh must not be called on failure");

    const bodyRun = spawnSync(
      runTs,
      [
        sealScript,
        "format-body",
        "--repo",
        dir,
        "--what",
        "w",
        "--why",
        "y",
        "--proof",
        "p",
      ],
      { encoding: "utf8" },
    );
    assert.equal(bodyRun.status, 0, bodyRun.stderr);
    assert.match(bodyRun.stdout, /Closes #42/);
  } finally {
    cleanup();
  }
});

test("format-body resolves default base from non-origin remote HEAD", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-non-origin-"));
  const bare = join(base, "upstream.git");
  const dir = join(base, "repo");
  const g = (cwd: string, ...a: string[]) => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e.invalid",
        ...a,
      ],
      { cwd, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
  };
  try {
    g(base, "init", "--bare", "-b", "develop", bare);
    g(base, "init", "-b", "develop", dir);
    writeFileSync(join(dir, "a.txt"), "1\n");
    g(dir, "add", ".");
    g(dir, "commit", "-m", "init");
    g(dir, "remote", "add", "upstream", bare);
    g(dir, "push", "-u", "upstream", "develop");
    g(dir, "remote", "set-head", "upstream", "--auto");
    g(dir, "switch", "-c", "feat");
    g(dir, "branch", "-D", "develop");
    writeFileSync(join(dir, "b.txt"), "2\n");
    g(dir, "add", ".");
    g(dir, "commit", "-m", "Slice 1 of 1: work\n\nTicket: #42");
    const r = spawnSync(
      runTs,
      [
        sealScript,
        "format-body",
        "--repo",
        dir,
        "--what",
        "w",
        "--why",
        "y",
        "--proof",
        "p",
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Closes #42/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function runSeal(...args: string[]) {
  return spawnSync(runTs, [sealScript, ...args], { encoding: "utf8" });
}

const subcommands = [
  "clean-clone",
  "format-body",
  "pre-land",
  "pivots",
  "format-patch",
  "squash",
  "pr",
  "checks",
];

test("--help and -h print every subcommand and exit 0", () => {
  for (const flag of ["--help", "-h", "help"]) {
    const r = runSeal(flag);
    assert.equal(r.status, 0, r.stderr);
    for (const sub of subcommands) {
      assert.match(r.stdout, new RegExp(`^  ${sub} `, "m"), `${flag}: ${sub}`);
    }
  }
});

test("<subcommand> --help prints that subcommand's flags and exits 0", () => {
  const r = runSeal("pr", "--help");
  assert.equal(r.status, 0, r.stderr);
  for (
    const f of ["--base", "--branch", "--title", "--body-file", "--checks-cmd"]
  ) {
    assert.ok(r.stdout.includes(f), f);
  }
  assert.ok(!r.stdout.includes("format-patch"), "only pr's line");
  const bad = runSeal("nope", "--help");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown subcommand: nope/);
});

test("no subcommand still prints the usage to stderr and exits 2", () => {
  const r = runSeal();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^ {2}pivots /m);
});

test("--help names every flag the CLI reads", () => {
  const src = readFileSync(sealScript, "utf8");
  const body = src.slice(src.indexOf("function resolveBody("));
  const read = new Set(
    [...body.matchAll(/\bf(?:\.([a-z]+)|\["([a-z-]+)"\])/g)].map((m) =>
      m[1] ?? m[2]
    ),
  );
  for (const m of body.matchAll(/\bmulti\.([a-z]+)/g)) read.add(m[1]);
  const help = runSeal("--help").stdout;
  assert.ok(read.size > 10, `found ${read.size} flags`);
  for (const flag of read) assert.ok(help.includes(`--${flag} `), `--${flag}`);
});
