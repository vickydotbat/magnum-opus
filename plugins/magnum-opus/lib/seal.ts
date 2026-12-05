// Deterministic helpers for the seal skill (ADR-0002).
//   lib/run-ts lib/seal.ts clean-clone [--repo <dir>] [--ref <ref>] --cmd <cmd>
//   lib/run-ts lib/seal.ts pre-land [--repo <dir>] --base <base> [--head <head>] [--body <body> | --body-file <file>]
//   lib/run-ts lib/seal.ts pivots [--repo <dir>] --base <base> [--head <head>] [--body <body> | --body-file <file>]
//   lib/run-ts lib/seal.ts squash [--repo <dir>] --base <base> --branch <branch> --title <title> --body <body> [--remote-sha <sha>]
//   lib/run-ts lib/seal.ts pr [--repo <dir>] --base <base> --branch <branch> --title <title> --what <what> --why <why> --proof <proof>
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function cleanGitEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out = { ...env };
  delete out.GIT_DIR;
  delete out.GIT_WORK_TREE;
  delete out.GIT_INDEX_FILE;
  delete out.GIT_OBJECT_DIRECTORY;
  delete out.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return out;
}

function runGit(cwd: string, args: string[]) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
  });
}

function mustGit(cwd: string, ...args: string[]): string {
  const r = runGit(cwd, args);
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`,
    );
  }
  return r.stdout.trim();
}

export function cleanClone(opts: {
  repoDir: string;
  ref?: string;
  cmd: string;
}): { status: number; stdout: string; stderr: string } {
  const repo = resolve(opts.repoDir);
  const sha = mustGit(repo, "rev-parse", opts.ref ?? "HEAD");
  const cloneDir = mkdtempSync(join(tmpdir(), "seal-clone-"));
  try {
    mustGit(repo, "clone", "--quiet", repo, cloneDir);
    mustGit(cloneDir, "checkout", "--quiet", "--detach", sha);
    const r = spawnSync("sh", ["-c", opts.cmd], {
      cwd: cloneDir,
      encoding: "utf8",
      env: cleanGitEnv(),
    });
    return {
      status: r.status ?? 1,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  } finally {
    rmSync(cloneDir, { recursive: true, force: true });
  }
}

export function stripAgentSignOff(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*Signed-off-by:/i.test(line))
    .join("\n")
    .trimEnd();
}

const localPathRe =
  /(?:^|[\s"'`(=:])(\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s"'`)]+|\/nix\/store\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\[^\s"'`)]+)/;

export function findLocalPaths(text: string): string[] {
  const hits: string[] = [];
  for (const line of text.split("\n")) {
    const m = localPathRe.exec(line);
    if (m?.[1]) hits.push(m[1]);
  }
  return hits;
}

export function extractReferencedPaths(body: string): string[] {
  const paths = new Set<string>();
  const codeRe = /`([^`\n]+)`/g;
  for (const m of body.matchAll(codeRe)) {
    const candidate = (m[1] ?? "").trim();
    if (!candidate || candidate.includes(" ") || candidate.includes("<")) {
      continue;
    }
    if (/^(https?:|mailto:|file:)/.test(candidate)) continue;
    if (
      /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z0-9]+$/.test(candidate)
    ) {
      paths.add(candidate);
    }
  }
  return [...paths];
}

export function preLandGuard(opts: {
  repoDir: string;
  base: string;
  head?: string;
  body?: string;
}): { ok: boolean; errors: string[] } {
  const repo = resolve(opts.repoDir);
  const head = opts.head ?? "HEAD";
  const range = `${opts.base}..${head}`;
  const errors: string[] = [];

  const subjects = mustGit(repo, "log", "--format=%s", range);
  for (const s of subjects.split("\n").filter(Boolean)) {
    if (/^Red \d+ of \d+:/.test(s)) {
      errors.push(`pre-land: Red commit in push range: ${s}`);
    }
  }

  const diff = mustGit(repo, "diff", range);
  const added = diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++ "))
    .map((l) => l.slice(1))
    .join("\n");
  for (const p of findLocalPaths(added)) {
    errors.push(`pre-land: local path in diff: ${p}`);
  }

  const msgs = mustGit(repo, "log", "--format=%B", range);
  for (const p of findLocalPaths(msgs)) {
    errors.push(`pre-land: local path in commit message: ${p}`);
  }

  if (opts.body) {
    for (const p of findLocalPaths(opts.body)) {
      errors.push(`pre-land: local path in PR body: ${p}`);
    }
    for (const refPath of extractReferencedPaths(opts.body)) {
      const check = runGit(repo, ["cat-file", "-e", `${head}:${refPath}`]);
      if (check.status !== 0) {
        errors.push(
          `pre-land: PR body references missing path on ${head}: ${refPath}`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export type UnresolvedPivot = {
  sha: string;
  subject: string;
  reason: string;
};

export function unresolvedPivots(opts: {
  repoDir: string;
  base: string;
  head?: string;
  body?: string;
}): { ok: boolean; items: UnresolvedPivot[] } {
  const repo = resolve(opts.repoDir);
  const head = opts.head ?? "HEAD";
  const raw = mustGit(
    repo,
    "log",
    "--reverse",
    "--format=%h%x1f%s%x1f%b%x1e",
    `${opts.base}..${head}`,
  );
  const commits = raw
    .split("\x1e")
    .map((c) => c.replace(/^\n/, ""))
    .filter((c) => c.trim() !== "")
    .map((c) => {
      const [sha = "", subject = "", body = ""] = c.split("\x1f");
      return {
        sha: sha.trim(),
        subject: subject.trim(),
        body: body.trimEnd(),
      };
    });

  let lastSliceIdx = -1;
  for (let i = 0; i < commits.length; i++) {
    if (/^Slice \d+ of \d+:/.test(commits[i]!.subject)) lastSliceIdx = i;
  }

  const bodyLower = (opts.body ?? "").toLowerCase();
  const hasHandoffSection =
    /(?:^|\n)(?:#+\s*)?(?:follow-up|handed-off|closes):?/i
      .test(opts.body ?? "");

  const items: UnresolvedPivot[] = [];
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!;
    if (!c.subject.startsWith("Pivot: ")) continue;
    const topic = c.subject.slice("Pivot: ".length).trim();
    const isMarkedFollowUp = /^(?:Blocker|Follow-up|Deferred):/im.test(c.body);
    const isResolvedInBody = /^(?:Resolved|Closed):/im.test(c.body);
    const isAfterLastSlice = i > lastSliceIdx && !isResolvedInBody;

    if (!isMarkedFollowUp && !isAfterLastSlice) continue;

    const closedLater = commits.slice(i + 1).some((later) =>
      new RegExp(`^(?:Closes|Resolves):\\s*${c.sha}\\b`, "im").test(
        later.body,
      )
    );
    if (closedLater) continue;

    const handedOffInPr = hasHandoffSection &&
      (bodyLower.includes(c.sha.toLowerCase()) ||
        bodyLower.includes(topic.toLowerCase()));
    if (handedOffInPr) continue;

    items.push({
      sha: c.sha,
      subject: c.subject,
      reason: isMarkedFollowUp
        ? "Pivot has unresolved Blocker/Follow-up/Deferred item"
        : "Pivot after last Slice has no closure or handoff",
    });
  }

  return { ok: items.length === 0, items };
}

export function formatPrBody(opts: {
  repoDir: string;
  what: string;
  why: string;
  proof: string;
}): string {
  const tplPath = join(
    resolve(opts.repoDir),
    ".github",
    "pull_request_template.md",
  );
  const what = stripAgentSignOff(opts.what);
  const why = stripAgentSignOff(opts.why);
  const proof = stripAgentSignOff(opts.proof);
  if (!existsSync(tplPath)) {
    return `## What changes\n\n${what}\n\n## Why\n\n${why}\n\n## Proof\n\n${proof}\n`;
  }
  let tpl = readFileSync(tplPath, "utf8");
  tpl = tpl.replace(/<!--[\s\S]*?-->\s*/g, "").trim();
  const sections: [RegExp, string][] = [
    [/^## What changes\b.*$/m, `## What changes\n\n${what}`],
    [/^## Why\b.*$/m, `## Why\n\n${why}`],
    [/^## Proof\b.*$/m, `## Proof\n\n${proof}`],
  ];
  let matched = false;
  for (const [re, replacement] of sections) {
    if (re.test(tpl)) {
      tpl = tpl.replace(re, replacement);
      matched = true;
    }
  }
  if (!matched) {
    return `${tpl}\n\n## What changes\n\n${what}\n\n## Why\n\n${why}\n\n## Proof\n\n${proof}\n`;
  }
  return tpl + "\n";
}

export function squashBranch(opts: {
  repoDir: string;
  base: string;
  branch: string;
  title: string;
  body: string;
  remoteSha?: string;
}): void {
  const repo = resolve(opts.repoDir);
  const title = stripAgentSignOff(opts.title);
  const body = stripAgentSignOff(opts.body);
  mustGit(repo, "reset", "--soft", opts.base);
  const commitArgs = ["commit", "-m", title];
  if (body) commitArgs.push("-m", body);
  mustGit(repo, ...commitArgs);
  const lease = opts.remoteSha
    ? `--force-with-lease=${opts.branch}:${opts.remoteSha}`
    : "--force-with-lease";
  const hasOrigin = runGit(repo, ["remote", "get-url", "origin"]).status === 0;
  if (hasOrigin) {
    mustGit(repo, "push", lease, "origin", opts.branch);
  }
}

export function openPrAndWait(opts: {
  repoDir: string;
  base: string;
  branch: string;
  title: string;
  body: string;
}): { url: string; checks: string } {
  const repo = resolve(opts.repoDir);
  const title = stripAgentSignOff(opts.title);
  const body = stripAgentSignOff(opts.body);
  const create = spawnSync(
    "gh",
    [
      "pr",
      "create",
      "--base",
      opts.base,
      "--head",
      opts.branch,
      "--title",
      title,
      "--body",
      body,
    ],
    { cwd: repo, encoding: "utf8" },
  );
  if (create.status !== 0) {
    throw new Error(
      `gh pr create failed: ${create.stderr.trim() || create.stdout.trim()}`,
    );
  }
  const url = create.stdout.trim();
  const checks = spawnSync("gh", ["pr", "checks", opts.branch, "--watch"], {
    cwd: repo,
    encoding: "utf8",
  });
  if (checks.status !== 0) {
    throw new Error(
      `gh pr checks failed: ${checks.stderr.trim() || checks.stdout.trim()}`,
    );
  }
  return { url, checks: checks.stdout.trim() };
}

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (!k?.startsWith("--")) {
      throw new Error(`unexpected argument: ${k}`);
    }
    const v = args[++i];
    if (v === undefined) throw new Error(`missing value for ${k}`);
    out[k.slice(2)] = v;
  }
  return out;
}

function main(argv: string[]): number {
  const [sub, ...rest] = argv;
  if (!sub) {
    console.error(
      "usage: seal.ts <clean-clone|pre-land|pivots|squash|pr> [options]",
    );
    return 2;
  }
  const f = parseFlags(rest);
  const repoDir = f.repo ?? process.cwd();
  if (sub === "clean-clone") {
    if (!f.cmd) throw new Error("clean-clone requires --cmd");
    const r = cleanClone({ repoDir, ref: f.ref, cmd: f.cmd });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return r.status;
  }
  if (sub === "pre-land") {
    if (!f.base) throw new Error("pre-land requires --base");
    const body = f["body-file"] ? readFileSync(f["body-file"], "utf8") : f.body;
    const res = preLandGuard({ repoDir, base: f.base, head: f.head, body });
    for (const err of res.errors) console.error(err);
    return res.ok ? 0 : 1;
  }
  if (sub === "pivots") {
    if (!f.base) throw new Error("pivots requires --base");
    const body = f["body-file"] ? readFileSync(f["body-file"], "utf8") : f.body;
    const res = unresolvedPivots({ repoDir, base: f.base, head: f.head, body });
    for (const item of res.items) {
      console.error(
        `pivots: ${item.sha} ${item.subject} (${item.reason}; offer distill or Follow-up:)`,
      );
    }
    return res.ok ? 0 : 1;
  }
  if (sub === "squash") {
    if (!f.base || !f.branch || !f.title) {
      throw new Error("squash requires --base, --branch, --title");
    }
    squashBranch({
      repoDir,
      base: f.base,
      branch: f.branch,
      title: f.title,
      body: f.body ?? "",
      remoteSha: f["remote-sha"],
    });
    return 0;
  }
  if (sub === "pr") {
    if (!f.base || !f.branch || !f.title) {
      throw new Error("pr requires --base, --branch, --title");
    }
    const body = formatPrBody({
      repoDir,
      what: f.what ?? "",
      why: f.why ?? "",
      proof: f.proof ?? "",
    });
    const res = openPrAndWait({
      repoDir,
      base: f.base,
      branch: f.branch,
      title: f.title,
      body,
    });
    console.log(res.url);
    if (res.checks) console.log(res.checks);
    return 0;
  }
  console.error(`seal.ts: unknown subcommand: ${sub}`);
  return 2;
}

if (
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`seal.ts: ${(e as Error).message}`);
    process.exit(1);
  }
}
