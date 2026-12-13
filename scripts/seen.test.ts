// proves: seal/open-pr-and-wait-on-ci
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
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

function plan(
  examples: string[],
  risks = "- None unknown: plain work.",
  slices = 2,
) {
  const list = Array.from({ length: slices }, (_, i) => `${i + 1}. s${i + 1}.`);
  return `Plan: add a

Slices, riskiest first:
${list.join("\n")}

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
  commit(dir, plan(["- 1: a person runs a; it prints 1."], undefined, 1));
  commit(
    dir,
    "Slice 1 of 1: a prints 1\n\nRemains: example 1 on a live pull request\n",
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
      "Fix: see a on the live pull request\n\nSeen 1.1: `true` the live pull request showed 1.\n",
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
        1,
      ),
    );
    commit(dir, "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\n");
    assert.deepEqual(check(dir).items, ["Unknown 1 has no Answered 1: line"]);
    commit(dir, "Fix: answer\n\nAnswered 1: yes, it runs.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
  const b = repo();
  try {
    commit(b.dir, plan(["- 1: a prints 1."], undefined, 1));
    commit(b.dir, "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\n");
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
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: `true` printed 9.\n");
    commit(dir, "Slice 2 of 2: b\n\nSeen 2.1: `true` printed 2.\n");
    assert.deepEqual(check(dir).items, [
      "Example 1.2 has no Seen 1.2: line",
    ]);
  } finally {
    cleanup();
  }
});

test("edge: a Seen line for an example that does not exist is named", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1."], undefined, 1));
    commit(
      dir,
      "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\nSeen 1.4: `true` nothing.\n",
    );
    assert.deepEqual(check(dir).items, ["Seen 1.4: names no example"]);
  } finally {
    cleanup();
  }
});

test("edge: a branch with no Plan passes untouched", () => {
  const b = repo();
  try {
    commit(b.dir, "Fix: a\n\nSeen 9.9: `true` whatever.\n");
    assert.deepEqual(check(b.dir), { ok: true, items: [] });
  } finally {
    b.cleanup();
  }
});

test("edge: a Pivot leaving an example out clears it", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 1: a runs live."], undefined, 1));
    commit(
      dir,
      "Pivot: a's live run left out\n\nLeft out 1.2: no live service here; kept the stub test.\n",
    );
    commit(dir, "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
});

// A small seeded generator, so a failure replays.
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

test("property: the check passes exactly when each slice is built with each example seen or left out, or is unbuilt with each of its examples left out", () => {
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
        if (r() < 0.3) {
          // slice never built: passes only when it has examples, each left out
          const c = counts[s - 1]!;
          if (c === 0 || r() < 0.5) expectOk = false;
          else {
            const outs = Array.from(
              { length: c },
              (_, i) => `Left out ${s}.${i + 1}: cannot build it here.`,
            );
            commit(dir, `Pivot: slice ${s} left out\n\n${outs.join("\n")}\n`);
          }
          continue;
        }
        const lines: string[] = [];
        for (let i = 1; i <= counts[s - 1]!; i++) {
          const p = r();
          if (p < 0.5) lines.push(`Seen ${s}.${i}: \`true\` saw it.`);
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
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.2: `true` showed 1 twice.\n");
    commit(dir, "Slice 2 of 2: b\n");
    assert.deepEqual(check(dir).items, [
      "Example 1.1 has no Seen 1.1: line",
    ]);
  } finally {
    cleanup();
  }
});

test("fix: squash and format-patch refuse, as pr does, while an example is unseen", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a person runs a; it prints 1."], undefined, 1));
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    commit(dir, "Slice 1 of 1: a prints 1\n\nRemains: example 1 live\n");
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
    commit(dir, plan(["- 1: a person runs a; it prints 1."], undefined, 1));
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "a.txt");
    commit(dir, "Slice 1 of 1: a prints 1\n");
    git(dir, "switch", "-q", "-c", "seen", "feat");
    commit(dir, "Fix: a was seen\n\nSeen 1.1: `true` printed 1.\n");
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
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: `true` printed 1.\n");
    commit(dir, "Slice 2 of 2: b\n");
    assert.deepEqual(check(dir).items, [
      "Example 2.1 has no Seen 2.1: line",
    ]);
  } finally {
    cleanup();
  }
});
function seenCli(dir: string) {
  return spawnSync(
    runTs,
    [sealScript, "seen", "--repo", dir, "--base", "origin/main"],
    { encoding: "utf8" },
  );
}

const three = [
  "- 1: a person runs a; it prints 1.",
  "- 2: a person runs b; it prints 2.",
  "- 2: a person runs b twice; it prints 2 twice.",
  "- 3: a person runs c; it prints 3.",
];

test("example 3.1: seen refuses a 3-slice plan with only Slice 1 of 3, naming slices 2 and 3 and both ways out", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(three, undefined, 3));
    commit(dir, "Slice 1 of 3: a\n\nSeen 1.1: `true` printed 1.\n");
    const r = seenCli(dir);
    assert.equal(r.status, 1, r.stderr);
    for (const s of [2, 3]) {
      assert.match(
        r.stderr,
        new RegExp(
          `Slice ${s} has no Slice ${s} of 3: commit: build it, or leave out each of its examples`,
        ),
      );
    }
    assert.match(r.stderr, /Left out 2\.1, 2\.2/);
    assert.match(r.stderr, /Left out 3\.1/);
  } finally {
    cleanup();
  }
});

test("example 3.2: a Pivot leaving out each example of slices 2 and 3 lets seen pass", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(three, undefined, 3));
    commit(dir, "Slice 1 of 3: a\n\nSeen 1.1: `true` printed 1.\n");
    commit(
      dir,
      "Pivot: b and c left out\n\nLeft out 2.1: b needs a service.\nLeft out 2.2: same.\nLeft out 3.1: c is blocked.\n",
    );
    const r = seenCli(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});

test("edge 3: one built slice of one passes; a slice with no examples and no Slice commit refuses", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1."], undefined, 1));
    commit(dir, "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
  const b = repo();
  try {
    commit(b.dir, plan(["- 1: a prints 1."], undefined, 2));
    commit(b.dir, "Slice 1 of 2: a\n\nSeen 1.1: `true` printed 1.\n");
    assert.deepEqual(check(b.dir).items, [
      "Slice 2 has no Slice 2 of 2: commit and no example to leave out: build it",
    ]);
  } finally {
    b.cleanup();
  }
});

test("edge 3: a Pivot that renumbers an unbuilt slice's examples is cleared by leaving out the new list", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 2: b prints 2."]));
    commit(
      dir,
      "Pivot: b splits in two\n\nExamples, one behaviour each:\n- 2: b prints 2.\n- 2: b --all prints 22.\n",
    );
    commit(dir, "Slice 1 of 2: a\n\nSeen 1.1: `true` printed 1.\n");
    commit(dir, "Pivot: b left out\n\nLeft out 2.1: no time.\n");
    assert.deepEqual(check(dir).items, [
      "Slice 2 has no Slice 2 of 2: commit: build it, or leave out each of its examples (Left out 2.2)",
    ]);
    commit(dir, "Pivot: b --all left out\n\nLeft out 2.2: no time.\n");
    assert.deepEqual(check(dir), { ok: true, items: [] });
  } finally {
    cleanup();
  }
});

function seenRun(dir: string, ...extra: string[]) {
  return spawnSync(
    runTs,
    [sealScript, "seen", "--repo", dir, "--base", "origin/main", ...extra],
    { encoding: "utf8" },
  );
}

function oneExample(
  dir: string,
  seen: string,
  examples = ["- 1: a prints 1."],
) {
  commit(dir, plan(examples, undefined, 1));
  writeFileSync(join(dir, "a.sh"), "#!/bin/sh\necho 1\n");
  chmodSync(join(dir, "a.sh"), 0o755);
  git(dir, "add", "a.sh");
  commit(dir, `Slice 1 of 1: a prints 1\n\n${seen}\n`);
}

test("example 4.1: a Seen 1.1 line with no command makes seen exit 1 naming 1.1", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(dir, "Seen 1.1: the terminal showed 1.");
    const r = seenRun(dir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Seen 1\.1: names no command/);
  } finally {
    cleanup();
  }
});

test("example 4.2: a Seen command that exits 0 from the clean clone passes; one that exits 1 refuses, naming 1.1 and its exit code", () => {
  const ok = repo();
  try {
    oneExample(ok.dir, "Seen 1.1: `./a.sh` printed 1.");
    const r = seenRun(ok.dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    ok.cleanup();
  }
  const bad = repo();
  try {
    oneExample(bad.dir, "Seen 1.1: `./a.sh | grep -q 2` printed 2.");
    const r = seenRun(bad.dir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Seen 1\.1: `\.\/a\.sh \| grep -q 2` exited 1/);
  } finally {
    bad.cleanup();
  }
});

test("property 4: the command runs from a clean clone of the branch, and its exit code alone decides", () => {
  const { dir, cleanup } = repo();
  try {
    // An untracked file in the working tree is not in the clean clone.
    oneExample(
      dir,
      "Seen 1.1: `test -f a.sh && ! test -e scratch.txt && echo FAIL` printed FAIL.",
    );
    writeFileSync(join(dir, "scratch.txt"), "x\n");
    const r = seenRun(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});

test("edge 4: a command that hangs past the timeout refuses, naming the example", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(dir, "Seen 1.1: `sleep 30` printed nothing.");
    const t0 = Date.now();
    const r = seenRun(dir, "--timeout-ms", "500");
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Seen 1\.1: `sleep 30` timed out after 500 ms/);
    assert.ok(Date.now() - t0 < 20_000, "seen waited on the hung command");
  } finally {
    cleanup();
  }
});

test("edge 4: a Seen line for a left-out example is not run", () => {
  const { dir, cleanup } = repo();
  try {
    commit(dir, plan(["- 1: a prints 1.", "- 1: a runs live."], undefined, 1));
    commit(dir, "Pivot: live run left out\n\nLeft out 1.2: no live host.\n");
    commit(
      dir,
      "Slice 1 of 1: a\n\nSeen 1.1: `true` printed 1.\nSeen 1.2: `exit 3` tried live.\n",
    );
    const r = seenRun(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});

test("edge 4: a command that needs a tool missing in the clone refuses with its exit code", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(dir, "Seen 1.1: `no-such-tool-mo-test 1` printed 1.");
    const r = seenRun(dir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Seen 1\.1: `no-such-tool-mo-test 1` exited 127/);
  } finally {
    cleanup();
  }
});

test("edge 4: a passing command that prints megabytes still passes", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(
      dir,
      "Seen 1.1: `yes 0123456789abcdef | head -c 5000000` printed lines.",
    );
    const r = seenRun(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});

test("edge 4: a timeout kills the command's children too", () => {
  const { dir, cleanup } = repo();
  const mark = `mo-seen-hang-${process.pid}-${Date.now()}`;
  try {
    oneExample(dir, `Seen 1.1: \`sh -c 'sleep 30; echo ${mark}' | cat\` hung.`);
    const r = seenRun(dir, "--timeout-ms", "500");
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /timed out after 500 ms/);
    const ps = spawnSync("pgrep", ["-f", mark], { encoding: "utf8" });
    assert.equal(ps.stdout.trim(), "", "a child outlived the timeout");
  } finally {
    cleanup();
  }
});

test("edge 4: a later Seen line for the same example replaces an earlier one", () => {
  const prose = repo();
  try {
    oneExample(prose.dir, "Seen 1.1: the terminal showed 1.");
    commit(
      prose.dir,
      "Fix: quote the command\n\nSeen 1.1: `./a.sh` printed 1.\n",
    );
    const r = seenRun(prose.dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    prose.cleanup();
  }
  const failing = repo();
  try {
    oneExample(failing.dir, "Seen 1.1: `exit 4` printed nothing.");
    commit(failing.dir, "Fix: rerun it\n\nSeen 1.1: `./a.sh` printed 1.\n");
    const r = seenRun(failing.dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    failing.cleanup();
  }
});

test("edge 4: a failing command's quoted output is cut to its last 300 characters", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(
      dir,
      "Seen 1.1: `head -c 5000 /dev/zero | tr '\\\\0' x; exit 2` printed x.",
    );
    const r = seenRun(dir);
    assert.equal(r.status, 1, r.stderr);
    const line = r.stderr.split("\n").find((l) => l.includes("exited 2"));
    assert.ok(line && line.length < 600, `line length ${line?.length}`);
  } finally {
    cleanup();
  }
});

test("fix: --timeout-ms 0 is refused as a usage error, not run as an instant timeout", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(dir, "Seen 1.1: `true` printed nothing.");
    const r = seenRun(dir, "--timeout-ms", "0");
    assert.notEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, /--timeout-ms must be a positive/);
    assert.doesNotMatch(r.stderr, /timed out/);
  } finally {
    cleanup();
  }
});

test("fix: a Seen command cannot push from the clean clone into the repo it checks", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(
      dir,
      "Seen 1.1: `git push -q origin HEAD:refs/heads/leak` pushed.",
    );
    seenRun(dir);
    assert.equal(
      git(dir, "branch", "--list", "leak"),
      "",
      "the clone pushed back",
    );
  } finally {
    cleanup();
  }
});

test("fix: a Seen command can resolve the base ref in the clean clone without a remote", () => {
  const { dir, cleanup } = repo();
  try {
    oneExample(
      dir,
      "Seen 1.1: `git merge-base --is-ancestor origin/main HEAD && ! git remote get-url origin 2>/dev/null` resolved base without remote.",
    );
    const r = seenRun(dir);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup();
  }
});
