// proves: seal/open-pr-and-wait-on-ci on every forge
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
      : `cat <<'LOG'\n${log}\nLOG`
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
      context: "ci / test",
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
