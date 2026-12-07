import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins/magnum-opus/lib/run-ts");
const trackerScript = join(root, "plugins/magnum-opus/lib/tracker.ts");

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
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function makeTempRepo(
  remoteUrl?: string,
): { dir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "tracker-test-"));
  const dir = join(base, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "# Test\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "Initial commit");
  if (remoteUrl) {
    git(dir, "remote", "add", "origin", remoteUrl);
  }
  return {
    dir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function makeFakeCliBin(
  sentinelPath: string,
  scripts: Record<string, string>,
): { binDir: string; cleanup: () => void } {
  const binDir = mkdtempSync(join(tmpdir(), "tracker-bin-"));
  for (const [name, body] of Object.entries(scripts)) {
    const p = join(binDir, name);
    writeFileSync(p, body.replaceAll("__SENTINEL__", sentinelPath));
    chmodSync(p, 0o755);
  }
  return {
    binDir,
    cleanup: () => rmSync(binDir, { recursive: true, force: true }),
  };
}

function runTracker(
  args: string[],
  env?: Record<string, string | undefined>,
) {
  return spawnSync(runTs, [trackerScript, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
}

function execAsync(
  cmd: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveDone) => {
    const child = spawn(cmd, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on(
      "error",
      (err) => resolveDone({ status: null, stdout, stderr: err.message }),
    );
    child.on("close", (status) => resolveDone({ status, stdout, stderr }));
  });
}

type GiteaIssue = {
  id: number;
  number: number;
  state: "open" | "closed";
  title: string;
  body: string;
  assignees: { login: string; username: string }[];
};

async function startLocalGitea(initialIssues: GiteaIssue[]): Promise<{
  url: string;
  issues: Map<number, GiteaIssue>;
  patchBodies: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const issues = new Map<number, GiteaIssue>();
  for (const iss of initialIssues) issues.set(iss.number, iss);
  const patchBodies: Record<string, unknown>[] = [];

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        res(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      });
    });

  const send = (res: ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "GET" && urlPath === "/api/v1/version") {
      return send(res, 200, { version: "1.21.0" });
    }
    if (req.method === "GET" && urlPath === "/api/v1/user") {
      return send(res, 200, { id: 1, login: "vicky", username: "vicky" });
    }
    if (req.method === "GET" && urlPath === "/api/v1/user/keys") {
      return send(res, 200, []);
    }
    if (req.method === "GET" && urlPath === "/api/v1/repos/acme/app") {
      return send(res, 200, {
        id: 10,
        name: "app",
        full_name: "acme/app",
        owner: { id: 1, login: "acme", username: "acme" },
        default_branch: "main",
        permissions: { admin: true, push: true, pull: true },
      });
    }
    const reactionsMatch =
      /^\/api\/v1\/repos\/acme\/app\/issues\/(\d+)\/reactions$/.exec(urlPath);
    if (reactionsMatch && req.method === "GET") {
      return send(res, 200, []);
    }
    const assigneesMatch =
      /^\/api\/v1\/repos\/acme\/app\/issues\/(\d+)\/assignees$/.exec(urlPath);
    if (assigneesMatch && req.method === "POST") {
      const num = Number(assigneesMatch[1]);
      const iss = issues.get(num);
      if (!iss) return send(res, 404, { message: "not found" });
      const body = await readJson(req);
      patchBodies.push(body);
      if (Array.isArray(body.assignees)) {
        for (const u of body.assignees as string[]) {
          if (!iss.assignees.some((a) => a.login === u)) {
            iss.assignees.push({ login: u, username: u });
          }
        }
      }
      return send(res, 200, {
        ...iss,
        user: { id: 1, login: "vicky", username: "vicky" },
        labels: [],
        milestone: null,
        comments: 0,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
    }
    const issueMatch = /^\/api\/v1\/repos\/acme\/app\/issues\/(\d+)$/.exec(
      urlPath,
    );
    if (issueMatch) {
      const num = Number(issueMatch[1]);
      const iss = issues.get(num);
      if (!iss) return send(res, 404, { message: "not found" });
      if (req.method === "GET") {
        return send(res, 200, {
          ...iss,
          user: { id: 1, login: "vicky", username: "vicky" },
          labels: [],
          milestone: null,
          comments: 0,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        });
      }
      if (req.method === "PATCH") {
        const body = await readJson(req);
        patchBodies.push(body);
        if (Array.isArray(body.assignees)) {
          iss.assignees = (body.assignees as string[]).map((u) => ({
            login: u,
            username: u,
          }));
        }
        if (body.state === "open" || body.state === "closed") {
          iss.state = body.state;
        }
        return send(res, 200, {
          ...iss,
          user: { id: 1, login: "vicky", username: "vicky" },
          labels: [],
          milestone: null,
          comments: 0,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        });
      }
    }
    return send(res, 404, { message: `unhandled ${req.method} ${urlPath}` });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind local gitea server");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    issues,
    patchBodies,
    close: () =>
      new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

test("Slice 1: local Gitea issue is assigned to token user without @me, stays open, and respects monotonic/unassigned-only rules", async () => {
  if (spawnSync("tea", ["--version"], { stdio: "ignore" }).error) {
    return;
  }
  const gitea = await startLocalGitea([
    {
      id: 1,
      number: 1,
      state: "open",
      title: "Claim me",
      body: "",
      assignees: [],
    },
    {
      id: 2,
      number: 2,
      state: "open",
      title: "Already owned",
      body: "",
      assignees: [{ login: "alex", username: "alex" }],
    },
    {
      id: 3,
      number: 3,
      state: "closed",
      title: "Already done",
      body: "",
      assignees: [],
    },
  ]);
  const xdg = mkdtempSync(join(tmpdir(), "tea-xdg-"));
  const repo = makeTempRepo(`${gitea.url}/acme/app.git`);
  try {
    const login = await execAsync(
      "tea",
      [
        "logins",
        "add",
        "--name",
        "local",
        "--url",
        gitea.url,
        "--token",
        "test-token",
        "--no-version-check",
      ],
      { XDG_CONFIG_HOME: xdg },
    );
    assert.equal(login.status, 0, `tea logins add failed: ${login.stderr}`);

    const r1 = await execAsync(
      runTs,
      [
        trackerScript,
        "sync",
        "--repo",
        repo.dir,
        "--ticket",
        "#1",
        "--state",
        "in-progress",
        "--claim",
      ],
      { XDG_CONFIG_HOME: xdg },
    );
    assert.equal(r1.status, 0, `tracker failed: ${r1.stderr}\n${r1.stdout}`);
    assert.deepEqual(
      gitea.issues.get(1)?.assignees.map((a) => a.login),
      ["vicky"],
    );
    assert.equal(gitea.issues.get(1)?.state, "open");
    assert.ok(
      gitea.patchBodies.every((b) =>
        !Array.isArray(b.assignees) || !b.assignees.includes("@me")
      ),
      "tea must never be called with @me",
    );

    const r2 = await execAsync(
      runTs,
      [
        trackerScript,
        "sync",
        "--repo",
        repo.dir,
        "--ticket",
        "#2",
        "--state",
        "in-progress",
        "--claim",
      ],
      { XDG_CONFIG_HOME: xdg },
    );
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(
      gitea.issues.get(2)?.assignees.map((a) => a.login),
      ["alex"],
      "existing assignee must not be overwritten",
    );

    const r3 = await execAsync(
      runTs,
      [
        trackerScript,
        "sync",
        "--repo",
        repo.dir,
        "--ticket",
        "#3",
        "--state",
        "in-progress",
      ],
      { XDG_CONFIG_HOME: xdg },
    );
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(
      gitea.issues.get(3)?.state,
      "closed",
      "closed ticket must not be downgraded or reopened",
    );
  } finally {
    repo.cleanup();
    rmSync(xdg, { recursive: true, force: true });
    await gitea.close();
  }
});

test("Slice 1: repo with no tracker or Ticket: exits 0 without mutating git or calling gh/tea", () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "tracker-sentinel-"));
  const sentinel = join(sentinelDir, "called");
  const cli = makeFakeCliBin(sentinel, {
    gh: "#!/bin/sh\necho gh >> '__SENTINEL__'\nexit 1\n",
    tea: "#!/bin/sh\necho tea >> '__SENTINEL__'\nexit 1\n",
    glab: "#!/bin/sh\necho glab >> '__SENTINEL__'\nexit 1\n",
  });
  const repo = makeTempRepo("https://github.com/acme/app.git");
  try {
    const beforeHead = git(repo.dir, "rev-parse", "HEAD");
    const r = runTracker(["sync", "--repo", repo.dir], {
      PATH: `${cli.binDir}:${process.env.PATH ?? ""}`,
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
    assert.equal(existsSync(sentinel), false, "forge CLI must not be called");
    assert.equal(git(repo.dir, "rev-parse", "HEAD"), beforeHead);
    assert.equal(git(repo.dir, "status", "--porcelain"), "");
  } finally {
    repo.cleanup();
    cli.cleanup();
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("Slice 1 edges: bare repo without remote and AGENTS.md without tracker exit 0 without invoking forge CLIs", () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "tracker-edge-"));
  const sentinel = join(sentinelDir, "called");
  const cli = makeFakeCliBin(sentinel, {
    gh: "#!/bin/sh\necho gh >> '__SENTINEL__'\nexit 1\n",
    tea: "#!/bin/sh\necho tea >> '__SENTINEL__'\nexit 1\n",
  });
  const bareBase = mkdtempSync(join(tmpdir(), "tracker-bare-"));
  const bareDir = join(bareBase, "bare.git");
  mkdirSync(bareDir, { recursive: true });
  git(bareDir, "init", "--bare", "-b", "main");
  const repo = makeTempRepo();
  writeFileSync(join(repo.dir, "AGENTS.md"), "# Guide\n\nNo tracker here.\n");
  git(repo.dir, "add", "AGENTS.md");
  git(repo.dir, "commit", "-m", "Add AGENTS.md");

  try {
    const env = { PATH: `${cli.binDir}:${process.env.PATH ?? ""}` };
    const rBare = runTracker(
      ["sync", "--repo", bareDir, "--ticket", "#1"],
      env,
    );
    assert.equal(rBare.status, 0, rBare.stderr);

    const rAgents = runTracker(
      ["sync", "--repo", repo.dir, "--ticket", "#1"],
      env,
    );
    assert.equal(rAgents.status, 0, rAgents.stderr);
    assert.equal(existsSync(sentinel), false, "forge CLI must not be called");
  } finally {
    repo.cleanup();
    cli.cleanup();
    rmSync(bareBase, { recursive: true, force: true });
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("Slice 1: AGENTS.md declaring standalone tracker (Plane) prevents forge CLI collision even with Gitea remote", () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "tracker-plane-"));
  const sentinel = join(sentinelDir, "called");
  const cli = makeFakeCliBin(sentinel, {
    gh: "#!/bin/sh\necho gh >> '__SENTINEL__'\nexit 1\n",
    tea: "#!/bin/sh\necho tea >> '__SENTINEL__'\nexit 1\n",
  });
  const repo = makeTempRepo("https://gitea.example.invalid/acme/app.git");
  writeFileSync(
    join(repo.dir, "AGENTS.md"),
    "# Guide\n\nTracker: Plane (use plane MCP tools for PROJ-12).\n",
  );
  git(repo.dir, "add", "AGENTS.md");
  git(repo.dir, "commit", "-m", "Declare Plane tracker");
  try {
    const r = runTracker(
      [
        "sync",
        "--repo",
        repo.dir,
        "--ticket",
        "PROJ-12",
        "--ticket",
        "#1",
        "--state",
        "in-progress",
        "--claim",
      ],
      { PATH: `${cli.binDir}:${process.env.PATH ?? ""}` },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      existsSync(sentinel),
      false,
      "Gitea+Plane repo must not send tickets to tea/gh",
    );
  } finally {
    repo.cleanup();
    cli.cleanup();
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("Slice 1: gh and glab repos claim unassigned issues and warn without failing when offline", () => {
  const logDir = mkdtempSync(join(tmpdir(), "tracker-forge-"));
  const ghLog = join(logDir, "gh.log");
  const glabLog = join(logDir, "glab.log");
  const cli = makeFakeCliBin(ghLog, {
    gh: `#!/bin/sh
echo "$*" >> '${ghLog}'
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  echo '{"state":"OPEN","assignees":[]}'
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "edit" ]; then
  exit 0
fi
exit 1
`,
    glab: `#!/bin/sh
echo "$*" >> '${glabLog}'
if [ "$1" = "api" ] && [ "$2" = "user" ]; then
  echo '{"username":"vicky"}'
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  echo '{"state":"opened","assignees":[]}'
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "update" ]; then
  exit 0
fi
exit 1
`,
  });
  const ghRepo = makeTempRepo("https://github.com/acme/app.git");
  const glabRepo = makeTempRepo("https://gitlab.com/acme/app.git");
  try {
    const env = { PATH: `${cli.binDir}:${process.env.PATH ?? ""}` };
    const rGh = runTracker(
      [
        "sync",
        "--repo",
        ghRepo.dir,
        "--ticket",
        "#5",
        "--state",
        "in-progress",
        "--claim",
      ],
      env,
    );
    assert.equal(rGh.status, 0, rGh.stderr);
    assert.match(readFileSync(ghLog, "utf8"), /issue edit 5 --add-assignee/);

    const rGlab = runTracker(
      [
        "sync",
        "--repo",
        glabRepo.dir,
        "--ticket",
        "#7",
        "--state",
        "in-progress",
        "--claim",
      ],
      env,
    );
    assert.equal(rGlab.status, 0, rGlab.stderr);
    assert.match(
      readFileSync(glabLog, "utf8"),
      /issue update 7 --assignee vicky/,
    );

    // Offline / failing CLI warns without failing git steps
    const offlineCli = makeFakeCliBin(ghLog, {
      gh: "#!/bin/sh\necho 'network unreachable' >&2\nexit 1\n",
    });
    try {
      const rOff = runTracker(
        [
          "sync",
          "--repo",
          ghRepo.dir,
          "--ticket",
          "#5",
          "--state",
          "in-progress",
          "--claim",
        ],
        { PATH: `${offlineCli.binDir}:${process.env.PATH ?? ""}` },
      );
      assert.equal(rOff.status, 0, "offline tracker call must warn, not fail");
      assert.match(rOff.stderr, /warning/i);
    } finally {
      offlineCli.cleanup();
    }
  } finally {
    ghRepo.cleanup();
    glabRepo.cleanup();
    cli.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("Fix: detect, --base (excluding blocked Pivot), --close, --comment, --strict, cross-repo, and tea port/comment", () => {
  const logDir = mkdtempSync(join(tmpdir(), "tracker-fix-log-"));
  const ghLog = join(logDir, "gh.log");
  const teaLog = join(logDir, "tea.log");
  const cli = makeFakeCliBin(ghLog, {
    gh: `#!/bin/sh
echo "GH $*" >> "${ghLog}"
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  if [ "$3" = "99" ]; then
    echo "not-json"
    exit 0
  fi
  echo '{"state":"OPEN","assignees":[]}'
  exit 0
fi
exit 0
`,
    tea: `#!/bin/sh
echo "TEA $*" >> "${teaLog}"
if [ "$1" = "logins" ] && [ "$2" = "list" ]; then
  echo '[{"name":"cb","url":"https://codeberg.org","user":"vicky"}]'
  exit 0
fi
if [ "$1" = "issues" ] && [ "$2" != "edit" ] && [ "$2" != "close" ]; then
  echo '[{"index":1,"state":"open","assignees":[]}]'
  exit 0
fi
exit 0
`,
  });
  const ghRepo = makeTempRepo("https://github.com/acme/app.git");
  const cbRepo = makeTempRepo("ssh://git@codeberg.org:22/org/repo.git");
  const env = { PATH: `${cli.binDir}:${process.env.PATH ?? ""}` };

  try {
    // 1. Prose "no tracker" in AGENTS.md must not disable GitHub detection
    writeFileSync(
      join(ghRepo.dir, "AGENTS.md"),
      "# Guide\n\nIt needs no tracker and uses linear history.\n",
    );
    const detGh = runTracker(
      ["detect", "--repo", ghRepo.dir, "--ticket", "#1"],
      env,
    );
    assert.equal(detGh.status, 0, detGh.stderr);
    assert.equal(JSON.parse(detGh.stdout).kind, "gh");

    // 2. Explicit "Tracker: none" disables tracker
    writeFileSync(join(ghRepo.dir, "AGENTS.md"), "# Guide\n\nTracker: none\n");
    const detNone = runTracker([
      "detect",
      "--repo",
      ghRepo.dir,
      "--ticket",
      "#1",
    ], env);
    assert.equal(detNone.status, 0, detNone.stderr);
    assert.equal(JSON.parse(detNone.stdout).kind, "none");

    // Reset AGENTS.md back to prose
    writeFileSync(
      join(ghRepo.dir, "AGENTS.md"),
      "# Guide\n\nIt needs no tracker.\n",
    );
    git(ghRepo.dir, "add", "AGENTS.md");
    git(ghRepo.dir, "commit", "-m", "Add AGENTS.md");

    // 3. --base excludes Pivot: Blocked on #2, closes #1, passes --comment with leading dash
    git(ghRepo.dir, "switch", "-c", "feat");
    git(
      ghRepo.dir,
      "commit",
      "--allow-empty",
      "-m",
      "Plan: fix #1 and #2",
      "-m",
      "Ticket: #1, #2",
    );
    git(
      ghRepo.dir,
      "commit",
      "--allow-empty",
      "-m",
      "Pivot: Blocked on #2",
      "-m",
      "Blocker: upstream\nTicket: #2",
    );
    const rSync = runTracker(
      [
        "sync",
        "--repo",
        ghRepo.dir,
        "--base",
        "main",
        "--state",
        "done",
        "--close",
        "--comment",
        "--ticket",
      ],
      env,
    );
    assert.equal(rSync.status, 0, rSync.stderr);
    const parsedSync = JSON.parse(rSync.stdout) as { updated: string[] };
    assert.ok(parsedSync.updated.includes("#1:closed"));
    assert.ok(!parsedSync.updated.includes("#2:closed"));
    const ghCalls = readFileSync(ghLog, "utf8");
    assert.match(ghCalls, /issue close 1/);
    assert.doesNotMatch(ghCalls, /issue close 2/);
    assert.match(ghCalls, /issue comment 1 --body --ticket/);

    // 4. Cross-repo ref passes -R other/otherrepo
    const rCross = runTracker(
      [
        "sync",
        "--repo",
        ghRepo.dir,
        "--ticket",
        "other/otherrepo#42",
        "--state",
        "done",
        "--close",
      ],
      env,
    );
    assert.equal(rCross.status, 0, rCross.stderr);
    assert.match(
      readFileSync(ghLog, "utf8"),
      /issue close 42 -R other\/otherrepo/,
    );

    // 5. Invalid --state exits non-zero; --strict fails on malformed JSON
    const rBadState = runTracker(
      ["sync", "--repo", ghRepo.dir, "--state", "bogus", "--strict"],
      env,
    );
    assert.notEqual(rBadState.status, 0);

    const rBadJson = runTracker(
      ["sync", "--repo", ghRepo.dir, "--ticket", "#99", "--strict"],
      env,
    );
    assert.notEqual(rBadJson.status, 0);

    // 6. tea port mismatch (ssh://...:22 vs https://...) + --description for comment
    const detCb = runTracker(
      ["detect", "--repo", cbRepo.dir, "--ticket", "#1"],
      env,
    );
    assert.equal(detCb.status, 0, detCb.stderr);
    assert.equal(JSON.parse(detCb.stdout).kind, "tea");

    const rTea = runTracker(
      [
        "sync",
        "--repo",
        cbRepo.dir,
        "--ticket",
        "#1",
        "--state",
        "done",
        "--close",
        "--comment",
        "- leading dash",
      ],
      env,
    );
    assert.equal(rTea.status, 0, rTea.stderr);
    const teaCalls = readFileSync(teaLog, "utf8");
    assert.match(teaCalls, /comment 1 --description - leading dash/);
    assert.match(teaCalls, /issues close 1/);
  } finally {
    ghRepo.cleanup();
    cbRepo.cleanup();
    cli.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});
