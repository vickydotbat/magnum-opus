// proves: seal/open-pr-and-wait-on-ci
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatPatchSeries,
  squashBranch,
  unseenExamples,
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
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(): { dir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "seen-test-"));
  const bare = join(base, "origin.git");
  const dir = join(base, "repo");
  mkdirSync(bare);
  mkdirSync(dir);
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README"), "r\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Initial commit");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "-u", "origin", "main");
  git(dir, "switch", "-q", "-c", "feat");
  return { dir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function commit(dir: string, msg: string) {
  const r = spawnSync(
    "git",
    ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-F", "-"],
    {
      cwd: dir,
      input: msg,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "T",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "T",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    },
  );
  if (r.status !== 0) throw new Error(r.stderr);
}

function plan(examples: string[], risks = "- None unknown: plain work.") {
  return `Plan: add a

Slices, riskiest first:
1. a.
2. b.

Examples, one behaviour each:
${examples.join("\n")}

Risks:
${risks}
`;
}

function check(dir: string) {
  return unseenExamples({ repoDir: dir, base: "origin/main" });
}

function pr(dir: string, binDir: string) {
  return spawnSync(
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
      "Adds a.\n\nRemains: example 1 on a live pull request\n",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    },
  );
}

function fakeGh(dir: string): { binDir: string; log: string } {
  const binDir = join(dir, "..", "bin");
  const log = join(dir, "..", "gh.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh
echo "GH $*" >> "${log}"
case "$1 $2" in
  "pr create") echo "https://example.invalid/org/repo/pull/7" ;;
  "pr checks") echo "ci pass" ;;
esac
`,
  );
  chmodSync(join(binDir, "gh"), 0o755);
  return { binDir, log };
}

function remainsBranch(dir: string) {
  commit(dir, plan(["- 1: a person runs a; it prints 1."]));
  commit(
    dir,
    "Slice 1 of 2: a prints 1\n\nRemains: example 1 on a live pull request\n",
  );
}

test("example 2.1: seal stops before the pull request and names example 1.1 when a slice says Remains", () => {
  const { dir, cleanup } = repo();
  try {
    remainsBranch(dir);
    git(dir, "push", "-q", "-u", "origin", "feat");
    const { binDir, log } = fakeGh(dir);
    const r = pr(dir, binDir);
    assert.notEqual(r.status, 0, "pr must refuse");
    assert.match(r.stderr, /\b1\.1\b/);
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    assert.doesNotMatch(calls, /GH pr create/);
  } finally {
    cleanup();
  }
});

test("example 2.2: a Seen 1.1 line in a later Fix commit lets seal open the pull request", () => {
  const { dir, cleanup } = repo();
  try {
    remainsBranch(dir);
    commit(
      dir,
      "Fix: see a on the live pull request\n\nSeen 1.1: the live pull request showed 1.\n",
    );
    git(dir, "push", "-q", "-u", "origin", "feat");
    const { binDir, log } = fakeGh(dir);
    const r = pr(dir, binDir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(log, "utf8"), /GH pr create/);
  } finally {
    cleanup();
  }
});

test("edge: an Unknown needs an Answered line; None unknown needs none", () => {
  const { dir, cleanup } = repo();
  try {
    commit(
      dir,
      plan(
        ["- 1: a prints 1."],
        "- Unknown: whether a runs here.\n- Foreseen: b.",
      ),
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\n");
    assert.deepEqual(check(dir).items, ["Unknown 1 has no Answered 1: line"]);
    commit(dir, "Fix: answer\n\nAnswered 1: yes, it runs.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
  const b = repo();
  try {
    commit(b.dir, plan(["- 1: a prints 1."]));
    commit(b.dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\n");
    assert.deepEqual(check(b.dir), { ok: true, items: [] });
  } finally {
    b.cleanup();
  }
});

test("edge: a Pivot that adds or renumbers a slice's examples replaces that slice's list", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 2: b prints 2."]));
    commit(
      dir,
      "Pivot: a also takes a flag\n\nExamples, one behaviour each:\n- 1: a --flag prints 9.\n- 1: a prints 1.\n",
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 9.\n");
    assert.deepEqual(check(dir).items, ["Example 1.2 has no Seen 1.2: line"]);
  } finally {
    cleanup();
  }
});

test("edge: a Seen line for an example that does not exist is named", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1."]));
    commit(
      dir,
      "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\nSeen 1.4: nothing.\n",
    );
    assert.deepEqual(check(dir).items, ["Seen 1.4: names no example"]);
  } finally {
    cleanup();
  }
});

test("edge: a slice never built needs no Seen line, and a branch with no Plan passes untouched", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 2: b prints 2."]));
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
  const b = repo();
  try {
    commit(b.dir, "Fix: a\n\nSeen 9.9: whatever.\n");
    assert.deepEqual(check(b.dir), { ok: true, items: [] });
  } finally {
    b.cleanup();
  }
});

test("edge: a Pivot leaving an example out clears it", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 1: a runs live."]));
    commit(
      dir,
      "Pivot: a's live run left out\n\nLeft out 1.2: no live service here; kept the stub test.\n",
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
});

// A small seeded generator, so a failure replays.
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

test("property: the check passes exactly when each example of each built slice has a Seen line or a Pivot leaving it out", () => {
  const r = rng(7);
  for (let round = 0; round < 24; round++) {
    const { dir, cleanup } = repo();
    try {
      const counts = [1 + Math.floor(r() * 2), Math.floor(r() * 3)];
      const ex: string[] = [];
      counts.forEach((c, s) => {
        for (let i = 0; i < c; i++) ex.push(`- ${s + 1}: example ${i}.`);
      });
      commit(dir, plan(ex));
      let expectOk = true;
      for (let s = 1; s <= 2; s++) {
        if (r() < 0.3) continue; // slice never built
        const lines: string[] = [];
        for (let i = 1; i <= counts[s - 1]!; i++) {
          const p = r();
          if (p < 0.5) lines.push(`Seen ${s}.${i}: saw it.`);
          else if (p < 0.7) {
            commit(
              dir,
              `Pivot: ${s}.${i} left out\n\nLeft out ${s}.${i}: cannot run here.\n`,
            );
          } else expectOk = false;
        }
        commit(dir, `Slice ${s} of 2: s${s}\n\n${lines.join("\n")}\n`);
      }
      assert.equal(
        check(dir).ok,
        expectOk,
        `round ${round}: ${
          git(dir, "log", "--format=%B", "origin/main..HEAD")
        }`,
      );
    } finally {
      cleanup();
    }
  }
});

test("fix: wrapped examples and the '- slice <n>:' form each count as one example", () => {
  const { dir, cleanup } = repo();
  try {
    commit(
      dir,
      plan([
        "- 1: a person runs a; the terminal shows",
        "  1 on one line.",
        "- slice 1: a person runs a twice; it shows 1 twice.",
      ]),
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.2: showed 1 twice.\n");
    assert.deepEqual(check(dir).items, ["Example 1.1 has no Seen 1.1: line"]);
  } finally {
    cleanup();
  }
});

test("fix: squash and format-patch refuse, as pr does, while an example is unseen", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a person runs a; it prints 1."]));
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    commit(dir, "Slice 1 of 2: a prints 1\n\nRemains: example 1 live\n");
    const head = git(dir, "rev-parse", "HEAD");
    assert.throws(
      () =>
        squashBranch({
          repoDir: dir,
          base: "origin/main",
          branch: "feat",
          title: "Add a",
          body: "Adds a.",
        }),
      /1\.1/,
    );
    assert.equal(git(dir, "rev-parse", "HEAD"), head, "squash left HEAD alone");
    assert.throws(
      () =>
        formatPatchSeries({
          repoDir: dir,
          base: "origin/main",
          outDir: join(dir, "..", "patches"),
          title: "Add a",
        }),
      /1\.1/,
    );
  } finally {
    cleanup();
  }
});

test("fix: format-patch checks the --head it writes, not the checked-out HEAD", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a person runs a; it prints 1."]));
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    commit(dir, "Slice 1 of 2: a prints 1\n");
    git(dir, "switch", "-q", "-c", "seen", "feat");
    commit(dir, "Fix: a was seen\n\nSeen 1.1: printed 1.\n");
    // HEAD (seen) is clean; --head feat is not.
    assert.throws(
      () =>
        formatPatchSeries({
          repoDir: dir,
          base: "origin/main",
          head: "feat",
          outDir: join(dir, "..", "p1"),
          title: "Add a",
        }),
      /1\.1/,
    );
    // HEAD (feat) is unseen; --head seen is clean.
    git(dir, "switch", "-q", "feat");
    const out = formatPatchSeries({
      repoDir: dir,
      base: "origin/main",
      head: "seen",
      outDir: join(dir, "..", "p2"),
      title: "Add a",
    });
    assert.ok(out.patches.length > 0);
  } finally {
    cleanup();
  }
});

test("fix: a blank line inside the Examples list does not end it, and the next heading does", () => {
  const { dir, cleanup } = repo();
  try {
    commit(
      dir,
      plan([
        "- 1: a person runs a; it prints 1.",
        "",
        "- 2: a person runs b; it prints 2.",
        "",
        "Properties, per slice:",
        "- 1: none: plain.",
      ]),
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: printed 1.\n");
    commit(dir, "Slice 2 of 2: b\n");
    assert.deepEqual(check(dir).items, ["Example 2.1 has no Seen 2.1: line"]);
  } finally {
    cleanup();
  }
});
