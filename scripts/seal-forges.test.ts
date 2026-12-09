// proves: seal/open-pr-and-wait-on-ci
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins/magnum-opus/lib/run-ts");
const sealScript = join(root, "plugins/magnum-opus/lib/seal.ts");

const GITEA = "https://forge.example.invalid";

function git(cwd: string, ...args: string[]): string {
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

type Forge = {
  dir: string;
  bin: string;
  sha: string;
  calls: (cli: string) => string;
  cleanup: () => void;
};

// A repo on branch feat whose origin is `remote`, with fake gh, tea, glab
// and ssh on PATH. Each fake logs its arguments; `bodies` overrides one.
function forgeRepo(remote: string, bodies: Record<string, string>): Forge {
  const base = mkdtempSync(join(tmpdir(), "seal-forge-"));
  const dir = join(base, "repo");
  const bin = join(base, "bin");
  mkdirSync(dir);
  mkdirSync(bin);
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "Initial commit");
  git(dir, "switch", "-c", "feat");
  git(dir, "remote", "add", "origin", remote);
  const sha = git(dir, "rev-parse", "HEAD");
  for (const cli of ["gh", "tea", "glab", "ssh"]) {
    const body = (bodies[cli] ?? "exit 1").replaceAll("@SHA@", sha);
    writeFileSync(
      join(bin, cli),
      `#!/bin/sh\necho "$*" >> "${join(base, cli + ".log")}"\n${body}\n`,
    );
    chmodSync(join(bin, cli), 0o755);
  }
  return {
    dir,
    bin,
    sha,
    calls: (cli) => {
      const p = join(base, cli + ".log");
      return existsSync(p) ? readFileSync(p, "utf8") : "";
    },
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function runChecks(f: Forge) {
  const r = spawnSync(
    runTs,
    [
      sealScript,
      "checks",
      "--repo",
      f.dir,
      "--branch",
      "feat",
      "--retry-delay-ms",
      "1",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}` },
      timeout: 60_000,
    },
  );
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch { /* asserted by callers */ }
  return { ...r, parsed };
}

type Status = {
  id: number;
  status: string;
  context: string;
  run: number;
  job: number;
};

function teaBody(statuses: Status[], log: string | null): string {
  const json = JSON.stringify(
    statuses.map((s) => ({
      id: s.id,
      status: s.status,
      context: s.context,
      target_url: `/o/r/actions/runs/${s.run}/jobs/${s.job}`,
      description: s.status,
    })),
  );
  return `case "$*" in
  "logins list --output json") echo '[{"name":"forge","url":"${GITEA}","default":true}]' ;;
  *"commits/@SHA@/statuses"*) cat <<'JSON'
${json}
JSON
;;
  *"/logs"*) ${
    log === null
      ? 'echo "404 Not Found" >&2; exit 1'
      : `cat <<'LOG'\n${log}\nLOG\n`
  } ;;
  *) exit 1 ;;
esac`;
}

const failingLog = Array.from({ length: 300 }, (_, i) => `noise ${i}`)
  .concat(["FAIL: expected 1 to equal 2"]).join("\n");

test("seal checks on a Gitea PR whose test job failed prints the job name, its run ID and its log tail", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaBody([
      {
        id: 2,
        status: "failure",
        context: "ci / test (pull_request)",
        run: 77,
        job: 501,
      },
      {
        id: 1,
        status: "success",
        context: "ci / lint (pull_request)",
        run: 77,
        job: 500,
      },
    ], failingLog),
  });
  try {
    const r = runChecks(f);
    assert.equal(f.calls("gh"), "", "a Gitea repo must never call gh");
    assert.ok(r.parsed, `checks printed no JSON: ${r.stdout}${r.stderr}`);
    assert.notEqual(r.status, 0);
    const failing = r.parsed.failing as Array<Record<string, string>>;
    assert.equal(failing.length, 1);
    assert.equal(failing[0]!.name, "ci / test (pull_request)");
    assert.equal(failing[0]!.runId, "77");
    assert.equal(failing[0]!.link, `${GITEA}/o/r/actions/runs/77/jobs/501`);
    assert.match(failing[0]!.logTail ?? "", /FAIL: expected 1 to equal 2$/);
    assert.ok((failing[0]!.logTail ?? "").length <= 4200);
    assert.match(f.calls("tea"), /actions\/jobs\/501\/logs/);
  } finally {
    f.cleanup();
  }
});

test("seal checks prints the same shape on GitHub, Gitea and GitLab", () => {
  const gh = forgeRepo("https://github.com/o/r.git", {
    gh: `case "$1 $2" in
  "pr view") echo '{"headRefOid":"@SHA@"}' ;;
  "pr checks") case " $* " in
    *" --json "*) echo '[{"name":"test","state":"FAILURE","bucket":"fail","link":"https://github.com/o/r/actions/runs/9/job/1","workflow":"CI"}]' ;;
    *) echo "test fail" >&2; exit 1 ;;
  esac ;;
  "run view") echo "FAIL" ;;
  *) exit 1 ;;
esac`,
  });
  const tea = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaBody([{
      id: 1,
      status: "failure",
      context: "test",
      run: 9,
      job: 1,
    }], "FAIL"),
  });
  const glab = forgeRepo("https://gitlab.example.invalid/o/r.git", {
    glab: `case "$*" in
  *"commits/@SHA@/statuses"*) echo '[{"id":1,"name":"test","status":"failed","target_url":"https://gitlab.example.invalid/o/r/-/jobs/9"}]' ;;
  *"jobs/9/trace"*) echo "FAIL" ;;
  *) exit 1 ;;
esac`,
  });
  try {
    const shapes = [gh, tea, glab].map((f) => {
      const r = runChecks(f);
      assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
      const failing = r.parsed.failing as Array<Record<string, unknown>>;
      return {
        top: Object.keys(r.parsed).sort(),
        check: Object.keys(failing[0] ?? {}).sort(),
        name: failing[0]?.name,
        runId: failing[0]?.runId,
        logTail: failing[0]?.logTail,
      };
    });
    assert.deepEqual(shapes[1], shapes[0], "Gitea differs from GitHub");
    assert.deepEqual(shapes[2], shapes[0], "GitLab differs from GitHub");
    assert.equal(tea.calls("gh") + glab.calls("gh"), "");
    assert.equal(gh.calls("tea") + gh.calls("glab"), "");
  } finally {
    gh.cleanup();
    tea.cleanup();
    glab.cleanup();
  }
});

test("a Gitea check with no log endpoint keeps its name and link and says the log is unavailable", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaBody([{
      id: 1,
      status: "failure",
      context: "ci / test",
      run: 5,
      job: 50,
    }], null),
  });
  try {
    const r = runChecks(f);
    assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
    const c = (r.parsed.failing as Array<Record<string, string>>)[0]!;
    assert.equal(c.name, "ci / test");
    assert.equal(c.link, `${GITEA}/o/r/actions/runs/5/jobs/50`);
    assert.equal(c.logTail, "log unavailable");
  } finally {
    f.cleanup();
  }
});

test("a rerun Gitea check counts only its latest attempt", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaBody([
      { id: 9, status: "success", context: "ci / test", run: 6, job: 61 },
      { id: 4, status: "failure", context: "ci / test", run: 5, job: 51 },
    ], "FAIL"),
  });
  try {
    const r = runChecks(f);
    assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
    assert.equal(r.parsed.ok, true, JSON.stringify(r.parsed));
    assert.equal(r.status, 0);
  } finally {
    f.cleanup();
  }
});

test("a Gitea remote behind an SSH host alias is read through tea", () => {
  const f = forgeRepo("forge-alias:o/r.git", {
    ssh: `case "$*" in
  "-G forge-alias") printf 'user git\\nhostname forge.example.invalid\\nport 22\\n' ;;
  *) exit 255 ;;
esac`,
    tea: teaBody([{
      id: 1,
      status: "failure",
      context: "ci / test",
      run: 3,
      job: 30,
    }], "FAIL"),
  });
  try {
    const r = runChecks(f);
    assert.equal(
      f.calls("gh"),
      "",
      "an aliased Gitea remote must never call gh",
    );
    assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
    const c = (r.parsed.failing as Array<Record<string, string>>)[0]!;
    assert.equal(c.runId, "3");
  } finally {
    f.cleanup();
  }
});

// A fake tea whose statuses answer the nth call with seq[n] (the last one
// repeats); "error" makes that call fail. pulls create prints a URL.
test("a GitHub remote behind an SSH host alias is read through gh", () => {
  const f = forgeRepo("work-alias:o/r.git", {
    ssh: `case "$*" in
  "-G work-alias") printf 'user git\\nhostname github.com\\nport 22\\n' ;;
  *) exit 255 ;;
esac`,
    gh: `case "$1 $2" in
  "pr view") echo '{"headRefOid":"@SHA@"}' ;;
  "pr checks") case " $* " in
    *" --json "*) echo '[{"name":"test","state":"FAILURE","bucket":"fail","link":"https://github.com/o/r/actions/runs/9/job/1","workflow":"CI"}]' ;;
    *) echo "test fail" >&2; exit 1 ;;
  esac ;;
  "run view") echo "FAIL" ;;
  *) exit 1 ;;
esac`,
  });
  try {
    const r = runChecks(f);
    assert.equal(
      f.calls("tea"),
      "",
      "an aliased GitHub remote must not call tea",
    );
    assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
    const c = (r.parsed.failing as Array<Record<string, string>>)[0]!;
    assert.equal(c.runId, "9");
  } finally {
    f.cleanup();
  }
});

test("seal pr prints the new PR's URL even when commenting on a closed ticket fails", () => {
  const f = forgeRepo("https://github.com/o/r.git", {
    gh: `case "$1 $2" in
  "issue view") echo '{"state":"OPEN"}' ;;
  "pr create") echo https://github.com/o/r/pull/9 ;;
  "issue comment") echo boom >&2; exit 1 ;;
  *) exit 0 ;;
esac`,
  });
  try {
    git(f.dir, "update-ref", "refs/remotes/origin/feat", "HEAD");
    const r = spawnSync(
      runTs,
      [
        sealScript,
        "pr",
        "--repo",
        f.dir,
        "--base",
        "main",
        "--branch",
        "feat",
        "--title",
        "Add a",
        "--body",
        "Adds a.",
        "--closes",
        "#5",
        "--wait-cap-ms",
        "0",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}` },
        timeout: 60_000,
      },
    );
    assert.match(r.stdout, /pull\/9/, `URL lost: ${r.stdout}${r.stderr}`);
  } finally {
    f.cleanup();
  }
});

function teaSeq(seq: Array<Status[] | "error">, counter: string): string {
  const arms = seq.map((s, i) => {
    const out = s === "error"
      ? 'echo "502 Bad Gateway" >&2; exit 1'
      : `echo '${
        JSON.stringify(s.map((x) => ({
          id: x.id,
          status: x.status,
          context: x.context,
          target_url: `/o/r/actions/runs/${x.run}/jobs/${x.job}`,
        })))
      }'`;
    return `  ${i === seq.length - 1 ? "*" : String(i + 1)}) ${out} ;;`;
  }).join("\n");
  return `case "$*" in
  "logins list --output json") echo '[{"name":"forge","url":"${GITEA}","default":true}]' ;;
  "pulls create"*) echo "${GITEA}/o/r/pulls/7" ;;
  *"commits/@SHA@/statuses"*)
    n=$(( $(cat "${counter}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${counter}"
    case "$n" in
${arms}
    esac ;;
  *) exit 1 ;;
esac`;
}

function runPr(f: Forge, capMs: number, pollMs: number) {
  git(f.dir, "update-ref", "refs/remotes/origin/feat", "HEAD");
  const started = Date.now();
  const r = spawnSync(
    runTs,
    [
      sealScript,
      "pr",
      "--repo",
      f.dir,
      "--base",
      "main",
      "--branch",
      "feat",
      "--title",
      "Add a",
      "--body",
      "Adds a.",
      "--wait-cap-ms",
      String(capMs),
      "--poll-ms",
      String(pollMs),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}` },
      timeout: 60_000,
    },
  );
  return { ...r, elapsed: Date.now() - started };
}

const pass = (id: number): Status => ({
  id,
  status: "success",
  context: "ci / test",
  run: 1,
  job: 10,
});

function statusCalls(f: Forge): number {
  return f.calls("tea").split("\n").filter((l) => l.includes("/statuses"))
    .length;
}

test("seal pr waits for Gitea checks that register late, then reports them", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq([[], [], [pass(1)]], join(base, "n")),
  });
  try {
    const r = runPr(f, 5_000, 10);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /pulls\/7/);
    assert.match(r.stdout, /1 checks passed/);
    assert.equal(statusCalls(f), 3);
    assert.equal(f.calls("gh"), "");
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr reports no checks, not a pass, when none appear within the cap", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq([[]], join(base, "n")),
  });
  try {
    const r = runPr(f, 300, 100);
    assert.match(r.stdout + r.stderr, /no checks reported/);
    assert.doesNotMatch(r.stdout, /passed/);
    assert.equal(statusCalls(f), 4, "three polls and one more at the cap");
    assert.ok(r.elapsed < 300 + 10_000, `took ${r.elapsed} ms`);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr counts Gitea checks that appear at the cap", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq([[], [], [], [pass(1)]], join(base, "n")),
  });
  try {
    const r = runPr(f, 300, 100);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /1 checks passed/);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr reads a check still queued or awaiting approval at the cap as a timeout", () => {
  for (const status of ["pending", "waiting", "blocked"]) {
    const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
    const f = forgeRepo(`${GITEA}/o/r.git`, {
      tea: teaSeq([[{ ...pass(1), status }]], join(base, "n")),
    });
    try {
      const r = runPr(f, 200, 100);
      assert.notEqual(r.status, 0, `${status}: ${r.stdout}`);
      assert.match(r.stderr, /timed out/, status);
      assert.doesNotMatch(r.stdout, /passed/, status);
      assert.ok(r.elapsed < 200 + 10_000, `took ${r.elapsed} ms`);
    } finally {
      f.cleanup();
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("seal pr on GitHub stops watching at the cap", () => {
  const f = forgeRepo("https://github.com/o/r.git", {
    gh: `case "$1 $2" in
  "pr create") echo "https://github.com/o/r/pull/7" ;;
  "pr checks") sleep 30 ;;
  *) exit 1 ;;
esac`,
  });
  try {
    const r = runPr(f, 500, 100);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /timed out/);
    assert.ok(r.elapsed < 500 + 10_000, `took ${r.elapsed} ms`);
  } finally {
    f.cleanup();
  }
});

test("seal pr rides out one forge error and reports the checks after it", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq(["error", [pass(1)]], join(base, "n")),
  });
  try {
    const r = runPr(f, 5_000, 10);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /1 checks passed/);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr names a failing Gitea check once checks finish", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq([[{ ...pass(1), status: "pending" }], [{
      ...pass(1),
      status: "failure",
    }]], join(base, "n")),
  });
  try {
    const r = runPr(f, 5_000, 10);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /ci \/ test/);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr on Gitea ends the wait when two check reads in a row fail", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq(["error", "error", [pass(1)]], join(base, "n")),
  });
  try {
    const r = runPr(f, 60_000, 10);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /tea api failed reading checks: 502 Bad Gateway/);
    assert.equal(statusCalls(f), 2);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

// Each spawnSync call in a source file, as written.
function spawnCalls(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while ((i = src.indexOf("spawnSync(", i)) >= 0) {
    let depth = 0;
    let j = i + "spawnSync".length;
    for (; j < src.length; j++) {
      if (src[j] === "(") depth++;
      else if (src[j] === ")" && --depth === 0) break;
    }
    out.push(src.slice(i, j + 1));
    i = j;
  }
  return out;
}

test("no forge call seal makes inherits the terminal's stdin", () => {
  const offenders: string[] = [];
  for (const rel of ["lib/seal.ts", "lib/tracker.ts"]) {
    const src = readFileSync(join(root, "plugins/magnum-opus", rel), "utf8");
    for (const call of spawnCalls(src)) {
      // git reads no prompt here, and clean-clone runs the person's own
      // build with their terminal on purpose.
      if (/^spawnSync\("git"/.test(call) || /opts\.stream/.test(call)) continue;
      if (!/stdio: \["ignore"/.test(call)) {
        offenders.push(`${rel}: ${call.replace(/\s+/g, " ").slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("a forge command that would prompt ends in an exit within its timeout, not a hang", () => {
  // A prompt read from the terminal itself never sees seal's stdin; only a
  // timeout ends it. This gh waits as such a prompt would.
  const f = forgeRepo("https://github.com/o/r.git", {
    gh: "exec sleep 300",
  });
  try {
    const started = Date.now();
    const r = spawnSync(runTs, [
      sealScript,
      "checks",
      "--repo",
      f.dir,
      "--branch",
      "feat",
      "--retry-delay-ms",
      "1",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}` },
      timeout: 45_000,
      killSignal: "SIGKILL",
    });
    const took = Date.now() - started;
    assert.ok(took < 45_000, `seal hung on a forge prompt (${took} ms)`);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /ETIMEDOUT|timed out/);
  } finally {
    f.cleanup();
  }
});

// PATH with every tool the test needs, but no tea.
function pathWithoutTea(bin: string): string {
  const shadow = join(bin, "..", "no-tea");
  mkdirSync(shadow, { recursive: true });
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (n === "tea" || existsSync(join(shadow, n))) continue;
      try {
        symlinkSync(join(dir, n), join(shadow, n));
      } catch { /* a name another dir already linked */ }
    }
  }
  return shadow;
}

test("seal checks with tea missing exits non-zero naming tea, never 'no checks'", () => {
  const f = forgeRepo("https://gitea.example.invalid/o/r.git", {});
  try {
    const r = spawnSync(runTs, [
      sealScript,
      "checks",
      "--repo",
      f.dir,
      "--branch",
      "feat",
      "--retry-delay-ms",
      "1",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: pathWithoutTea(f.bin) },
      timeout: 60_000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /tea is not installed/);
    assert.doesNotMatch(r.stdout + r.stderr, /no checks/);
  } finally {
    f.cleanup();
  }
});

test("seal checks with tea signed out exits non-zero naming tea, never 'no checks'", () => {
  const f = forgeRepo("https://gitea.example.invalid/o/r.git", {
    tea: `case "$*" in
  "logins list --output json") echo '[]' ;;
  *) echo "Error: no available login" >&2; exit 1 ;;
esac`,
  });
  try {
    const r = runChecks(f);
    assert.notEqual(r.status, 0);
    assert.match(
      r.stderr,
      /tea api failed reading checks: Error: no available login/,
    );
    assert.doesNotMatch(r.stdout + r.stderr, /no checks/);
    assert.equal(f.calls("gh"), "");
  } finally {
    f.cleanup();
  }
});

// A fake tea with one failing job whose first step failed with `log`.
function teaFirstStepBody(log: string): string {
  const job = JSON.stringify({
    id: 501,
    steps: [
      {
        number: 1,
        name: "Refuse WIP title",
        status: "completed",
        conclusion: "failure",
      },
      { number: 1, name: "test", status: "completed", conclusion: "skipped" },
    ],
  });
  const status = JSON.stringify([{
    id: 1,
    status: "failure",
    context: "policy / title",
    target_url: "/o/r/actions/runs/8/jobs/501",
  }]);
  return `case "$*" in
  "logins list --output json") echo '[{"name":"forge","url":"${GITEA}","default":true}]' ;;
  *"commits/@SHA@/statuses"*) echo '${status}' ;;
  *"actions/jobs/501/logs"*) cat <<'LOG'
${log}
LOG
;;
  *"actions/jobs/501") echo '${job}' ;;
  *) exit 1 ;;
esac`;
}

function firstFailing(f: Forge): Record<string, string> {
  const r = runChecks(f);
  assert.ok(r.parsed, `no JSON: ${r.stdout}${r.stderr}`);
  return (r.parsed.failing as Array<Record<string, string>>)[0]!;
}

test("a check that stopped in its first step prints that step's name and message", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaFirstStepBody("Error: the title starts with WIP"),
  });
  try {
    assert.equal(
      firstFailing(f).logTail,
      "Refuse WIP title: Error: the title starts with WIP",
    );
  } finally {
    f.cleanup();
  }
});

test("a first step's message is ANSI-stripped and tail-capped", () => {
  const noisy = Array.from(
    { length: 2000 },
    (_, i) => `\x1b[31mline ${i}\x1b[0m`,
  )
    .join("\n");
  const f = forgeRepo(`${GITEA}/o/r.git`, { tea: teaFirstStepBody(noisy) });
  try {
    const tail = firstFailing(f).logTail ?? "";
    assert.ok(!tail.includes("\x1b"), "the tail holds an ANSI escape");
    assert.ok(tail.length <= 4000, `tail is ${tail.length} chars`);
    assert.match(tail, /^Refuse WIP title: /);
    assert.match(tail, /line 1999$/);
  } finally {
    f.cleanup();
  }
});

test("a first step with an empty message reports the step's name", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, { tea: teaFirstStepBody("") });
  try {
    assert.equal(firstFailing(f).logTail, "Refuse WIP title");
  } finally {
    f.cleanup();
  }
});

test("seal checks on a forge host it cannot place, with tea signed out, names tea and never calls gh", () => {
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: `case "$*" in
  "logins list --output json") echo '[]' ;;
  *) echo "Error: no available login" >&2; exit 1 ;;
esac`,
  });
  try {
    const r = runChecks(f);
    assert.equal(
      f.calls("gh"),
      "",
      "an unplaced forge host must never call gh",
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /tea/);
    assert.doesNotMatch(r.stdout + r.stderr, /no checks/);
  } finally {
    f.cleanup();
  }
});

test("seal pr in a repo with no CI stops looking for checks well before the cap", () => {
  const base = mkdtempSync(join(tmpdir(), "seal-ctr-"));
  const f = forgeRepo(`${GITEA}/o/r.git`, {
    tea: teaSeq([[]], join(base, "n")),
  });
  try {
    const r = runPr(f, 600_000, 1);
    assert.match(r.stdout + r.stderr, /no checks reported/);
    assert.ok(r.elapsed < 20_000, `took ${r.elapsed} ms`);
    assert.ok(statusCalls(f) <= 41, `${statusCalls(f)} reads`);
  } finally {
    f.cleanup();
    rmSync(base, { recursive: true, force: true });
  }
});

test("seal pr on GitHub with no CI stops looking for checks well before the cap", () => {
  const f = forgeRepo("https://github.com/o/r.git", {
    gh: `case "$1 $2" in
  "pr create") echo "https://github.com/o/r/pull/7" ;;
  "pr checks") echo "no checks reported on the 'feat' branch" >&2; exit 1 ;;
  *) exit 1 ;;
esac`,
  });
  try {
    const r = runPr(f, 600_000, 1);
    assert.match(r.stdout + r.stderr, /no checks reported/);
    assert.ok(r.elapsed < 30_000, `took ${r.elapsed} ms`);
    const watches = f.calls("gh").split("\n").filter((l) =>
      l.startsWith("pr checks")
    ).length;
    assert.ok(watches <= 41, `${watches} watches`);
  } finally {
    f.cleanup();
  }
});
