// Deterministic helpers for the seal skill (ADR-0002).
// `lib/run-ts lib/seal.ts --help` lists each subcommand and its flags.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  cleanGitEnv,
  detectPrForge,
  detectTracker,
  extractIssueRef,
  isForgeIssueRef,
} from "./tracker.ts";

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
  stream?: boolean;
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
      stdio: opts.stream ? "inherit" : "pipe",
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
  /(?:^|[\s"'`(=:])(\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s"'`)]+|\/nix\/store\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\[^\s"'`)]+)/g;

export function findLocalPaths(text: string): string[] {
  const hits: string[] = [];
  for (const line of text.split("\n")) {
    for (const m of line.matchAll(localPathRe)) {
      if (m[1]) hits.push(m[1]);
    }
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
      /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z][A-Za-z0-9]*$/.test(
        candidate,
      )
    ) {
      paths.add(candidate);
    }
  }
  return [...paths];
}

type BranchCommit = {
  sha: string;
  subject: string;
  body: string;
};

function assertSafeGitRef(ref: string, label: string): void {
  if (!ref || ref.startsWith("-")) {
    throw new Error(`invalid ${label}: ${ref}`);
  }
}

function readBranchCommits(
  repo: string,
  base: string,
  head: string,
): BranchCommit[] {
  assertSafeGitRef(base, "--base");
  assertSafeGitRef(head, "--head");
  const raw = mustGit(
    repo,
    "log",
    "-z",
    "--reverse",
    "--format=%H%n%s%n%b",
    "--end-of-options",
    `${base}..${head}`,
  );
  return raw
    .split("\0")
    .filter((c) => c !== "")
    .map((c) => {
      const nl1 = c.indexOf("\n");
      if (nl1 === -1) return { sha: c.trim(), subject: "", body: "" };
      const nl2 = c.indexOf("\n", nl1 + 1);
      if (nl2 === -1) {
        return {
          sha: c.slice(0, nl1).trim(),
          subject: c.slice(nl1 + 1).trim(),
          body: "",
        };
      }
      return {
        sha: c.slice(0, nl1).trim(),
        subject: c.slice(nl1 + 1, nl2).trim(),
        body: c.slice(nl2 + 1).trimEnd(),
      };
    });
}

function isCommitSha(token: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(token);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasClosingLine(body: string, ticket: string): boolean {
  const re = new RegExp(
    `(?:^|[\\n,;])[ \\t]*(?:Closes|Fixes|Resolves):?[ \\t]+${
      escapeRegExp(ticket)
    }(?=$|[\\s,.;:])`,
    "im",
  );
  return re.test(body);
}

export function hasRefLine(body: string, ticket: string): boolean {
  const re = new RegExp(
    `(?:^|[\\n,;])[ \\t]*(?:Refs|Ref|References|Closes|Fixes|Resolves):?[ \\t]+${
      escapeRegExp(ticket)
    }(?=$|[\\s,.;:])`,
    "im",
  );
  return re.test(body);
}

const VALID_TICKET_RE =
  /^(?:#[0-9]+|[A-Z][A-Z0-9]*-[0-9]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+#[0-9]+)$/;

export function normalizeCloses(closes?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of closes ?? []) {
    const t = raw.trim();
    if (!t) throw new Error("empty --closes value");
    if (
      t.startsWith("-") ||
      t.replace(/^#/, "").startsWith("-") ||
      /^https?:\/\//i.test(t)
    ) {
      throw new Error(`invalid --closes value: ${t}`);
    }
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function appendClosesToBody(body: string, tickets: string[]): string {
  const missing = normalizeCloses(tickets).filter(
    (t) => !hasClosingLine(body, t),
  );
  if (missing.length === 0) return body;
  const lines = missing.map((t) => `Closes ${t}`).join("\n");
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${lines}\n` : `${lines}\n`;
}

export function appendRefsToBody(body: string, tickets: string[]): string {
  const missing = normalizeCloses(tickets).filter(
    (t) => !hasRefLine(body, t),
  );
  if (missing.length === 0) return body;
  const lines = missing.map((t) => `Refs ${t}`).join("\n");
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${lines}\n` : `${lines}\n`;
}

function parseTicketTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const m of text.matchAll(/^[ \t]*Ticket:[ \t]*(.+)$/gim)) {
    for (const part of (m[1] ?? "").split(/[\s,]+/)) {
      const t = part.replace(/^[([{"']+|[)\]}"'.;:]+$/g, "").trim();
      if (t && !isCommitSha(t) && VALID_TICKET_RE.test(t)) {
        tokens.push(t);
      }
    }
  }
  return tokens;
}

function extractClosingTickets(text: string): string[] {
  const out: string[] = [];
  const re =
    /(?:^|[\n,;])[ \t]*(?:Closes|Fixes|Resolves):?[ \t]+(#[0-9]+|[A-Z][A-Z0-9]*-[0-9]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+#[0-9]+)(?=$|[\s,.;:])/gim;
  for (const m of text.matchAll(re)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

function isPivotClosedLater(
  commits: BranchCommit[],
  idx: number,
  sha: string,
): boolean {
  const full = sha.toLowerCase();
  return commits.slice(idx + 1).some((later) => {
    for (
      const m of later.body.matchAll(
        /^[ \t]*(?:Closes|Resolves):[ \t]*([0-9a-f]{7,40})\b/gim,
      )
    ) {
      const ref = (m[1] ?? "").toLowerCase();
      if (ref && (full.startsWith(ref) || ref.startsWith(full))) return true;
    }
    return false;
  });
}

export function discoverBranchTicketSets(opts: {
  repoDir: string;
  base: string;
  head?: string;
}): { completed: string[]; blocked: string[] } {
  const commits = readBranchCommits(
    resolve(opts.repoDir),
    opts.base,
    opts.head ?? "HEAD",
  );
  const discovered: string[] = [];
  const seen = new Set<string>();
  const blocked = new Set<string>();

  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!;
    const isPivot = c.subject.startsWith("Pivot: ");
    const isBlockedPivot = isPivot &&
      (/^Pivot:\s*Blocked on\b/i.test(c.subject) ||
        /^(?:Blocker|Follow-up|Deferred):/im.test(c.body)) &&
      !/^(?:Resolved|Closed):/im.test(c.body) &&
      !isPivotClosedLater(commits, i, c.sha);

    if (isBlockedPivot) {
      for (const t of parseTicketTokens(c.body)) blocked.add(t);
      for (
        const m of c.subject.matchAll(
          /(?:^|[\s(])(#[0-9]+|[A-Z][A-Z0-9]*-[0-9]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+#[0-9]+)(?=$|[\s),.;:])/g,
        )
      ) {
        if (m[1]) blocked.add(m[1]);
      }
      continue;
    }
    if (isPivot) continue;

    for (const t of parseTicketTokens(c.body)) {
      if (!seen.has(t)) {
        seen.add(t);
        discovered.push(t);
      }
    }
  }

  const completed = discovered.filter((t) => !blocked.has(t));
  const completedSet = new Set(completed);
  return {
    completed,
    blocked: [...blocked].filter((t) => !completedSet.has(t)),
  };
}

export function discoverBranchTickets(opts: {
  repoDir: string;
  base: string;
  head?: string;
}): string[] {
  return discoverBranchTicketSets(opts).completed;
}

export function preLandGuard(opts: {
  repoDir: string;
  base: string;
  head?: string;
  body?: string;
  closes?: string[];
}): { ok: boolean; errors: string[] } {
  const repo = resolve(opts.repoDir);
  const head = opts.head ?? "HEAD";
  assertSafeGitRef(opts.base, "--base");
  assertSafeGitRef(head, "--head");
  const range = `${opts.base}..${head}`;
  const errors: string[] = [];

  const subjects = mustGit(
    repo,
    "log",
    "--reverse",
    "--format=%s",
    "--end-of-options",
    range,
  );
  const unpairedRed: string[] = [];
  for (const s of subjects.split("\n").filter(Boolean)) {
    if (/^Red \d+ of \d+:/.test(s)) {
      unpairedRed.push(s);
    } else if (/^Slice \d+ of \d+:/.test(s)) {
      unpairedRed.length = 0;
    }
  }
  for (const s of unpairedRed) {
    errors.push(`pre-land: Red commit in push range: ${s}`);
  }

  const diff = mustGit(
    repo,
    "diff",
    "--end-of-options",
    `${opts.base}...${head}`,
  );
  const added = diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++ "))
    .map((l) => l.slice(1))
    .join("\n");
  for (const p of findLocalPaths(added)) {
    errors.push(`pre-land: local path in diff: ${p}`);
  }

  const msgs = mustGit(repo, "log", "--format=%B", "--end-of-options", range);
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

  const ticketSets = discoverBranchTicketSets({
    repoDir: repo,
    base: opts.base,
    head,
  });
  const requiredTickets = normalizeCloses([
    ...ticketSets.completed,
    ...(opts.closes ?? []),
  ]);
  for (const ticket of requiredTickets) {
    if (!opts.body || !hasClosingLine(opts.body, ticket)) {
      errors.push(
        `pre-land: PR body omits closing line for ticket ${ticket} (expected Closes ${ticket})`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

// The body's handoff entries: each top-level list item under a Follow-up or
// Handed-off heading, and each line that opens with "Follow-up:".
export function handoffEntries(body: string): number {
  let n = 0;
  let inSection = false;
  for (const line of body.split("\n")) {
    if (/^#+\s/.test(line)) {
      inSection = /^#+\s*(?:follow-up|handed-off)\b/i.test(line);
      continue;
    }
    if (/^(?:follow-up|handed-off):\s*\S/i.test(line)) n++;
    else if (inSection && /^(?:[-*+]|\d+[.)])\s+\S/.test(line)) n++;
  }
  return n;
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
  const commits = readBranchCommits(
    repo,
    opts.base,
    opts.head ?? "HEAD",
  );

  let lastSliceIdx = -1;
  for (let i = 0; i < commits.length; i++) {
    if (/^Slice \d+ of \d+:/.test(commits[i]!.subject)) lastSliceIdx = i;
  }

  const bodyLower = (opts.body ?? "").toLowerCase();
  const hasHandoffSection =
    /(?:^|\n)(?:#+\s*)?(?:follow-up|handed-off|closes):?/i
      .test(opts.body ?? "");

  const items: UnresolvedPivot[] = [];
  let needing = 0;
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!;
    if (!c.subject.startsWith("Pivot: ")) continue;
    const topic = c.subject.slice("Pivot: ".length).trim();
    const isMarkedFollowUp = /^(?:Blocker|Follow-up|Deferred):/im.test(c.body);
    const isResolvedInBody = /^(?:Resolved|Closed):/im.test(c.body);
    const isEmptyCommit =
      mustGit(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", c.sha)
        .trim() === "";
    // The rebase step's record (see cohobate's SKILL.md) closes itself.
    const isRebaseRecord = /^Pivot: Rebased on \S+$/.test(c.subject);
    const isAfterLastSlice = i > lastSliceIdx && !isResolvedInBody &&
      !isRebaseRecord && isEmptyCommit;

    if (!isMarkedFollowUp && !isAfterLastSlice) continue;

    if (isPivotClosedLater(commits, i, c.sha)) continue;

    needing++;
    const shortSha = c.sha.slice(0, 7);
    const handedOffInPr = hasHandoffSection &&
      (bodyLower.includes(shortSha.toLowerCase()) ||
        bodyLower.includes(c.sha.toLowerCase()) ||
        bodyLower.includes(topic.toLowerCase()));
    if (handedOffInPr) continue;

    items.push({
      sha: shortSha,
      subject: c.subject,
      reason: isMarkedFollowUp
        ? "Pivot has unresolved Blocker/Follow-up/Deferred item"
        : "Pivot after last Slice has no closure or handoff",
    });
  }

  // One entry per Pivot that needs a handoff hands them all off, so the body
  // need not quote commit subjects that the squash will drop.
  if (needing > 0 && handoffEntries(opts.body ?? "") >= needing) {
    return { ok: true, items: [] };
  }
  return { ok: items.length === 0, items };
}

// The examples under a body's "Examples" heading, counted per slice.
function examplesIn(body: string): Map<number, number> | null {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^Examples\b[^:]*:\s*$/.test(l));
  if (start === -1) return null;
  const counts = new Map<number, number>();
  for (const line of lines.slice(start + 1)) {
    if (/^\s+\S/.test(line)) continue; // a wrapped example's next line
    if (line.trim() === "") continue; // the next heading ends the list
    const m = /^- (?:slice )?(\d+): /i.exec(line);
    if (!m) break;
    const s = Number(m[1]);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return counts;
}

// The numbered slices under a body's "Slices" heading, or null with none.
function slicesIn(body: string): number | null {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^Slices\b[^:]*:\s*$/.test(l));
  if (start === -1) return null;
  let n = 0;
  for (const line of lines.slice(start + 1)) {
    if (/^\s+\S/.test(line)) continue; // a wrapped slice's next line
    const m = /^(\d+)\. /.exec(line);
    if (!m) break;
    n = Math.max(n, Number(m[1]));
  }
  return n;
}

function refuseUnseen(
  sub: string,
  repo: string,
  base: string,
  head = "HEAD",
): void {
  const unseen = unseenExamples({ repoDir: repo, base, head });
  if (unseen.ok) return;
  throw new Error(
    `${sub}: refused:\n${unseen.items.join("\n")}\n` +
      "Run each example for real and quote it on a Seen line, or leave it out with a Pivot.",
  );
}

// Each planned slice needs a "Slice <n> of" commit, or a Pivot's
// "Left out <slice>.<n>:" line for each of its examples. Each example of each
// built slice needs a "Seen <slice>.<n>:" line in a commit after the Plan, or
// a Left out line, and each Unknown in the Plan's Risks needs an
// "Answered <n>:" line. A Pivot with an Examples or Slices heading replaces
// the lists of the slices it names, or the slice count.
export function unseenExamples(opts: {
  repoDir: string;
  base: string;
  head?: string;
}): { ok: boolean; items: string[] } {
  const commits = readBranchCommits(
    resolve(opts.repoDir),
    opts.base,
    opts.head ?? "HEAD",
  );
  const planIdx = commits.findIndex((c) => c.subject.startsWith("Plan: "));
  if (planIdx === -1) return { ok: true, items: [] };
  const plan = commits[planIdx]!;
  const examples = examplesIn(plan.body) ?? new Map<number, number>();
  let planned = slicesIn(plan.body) ?? 0;
  const unknowns =
    plan.body.split("\n").filter((l) => /^- Unknown:/.test(l)).length;
  const built = new Set<number>();
  const seen = new Set<string>();
  const leftOut = new Set<string>();
  const answered = new Set<number>();
  const noCommand = new Set<string>();
  for (const c of commits.slice(planIdx + 1)) {
    const slice = /^Slice (\d+) of \d+:/.exec(c.subject);
    if (slice) built.add(Number(slice[1]));
    if (c.subject.startsWith("Pivot: ")) {
      for (const [s, n] of examplesIn(c.body) ?? []) examples.set(s, n);
      planned = slicesIn(c.body) ?? planned;
      for (const m of c.body.matchAll(/^Left out (\d+\.\d+):/gm)) {
        leftOut.add(m[1]!);
      }
    }
    for (const m of c.body.matchAll(/^Seen (\d+\.\d+):(.*)$/gm)) {
      seen.add(m[1]!);
      // The latest Seen line for an example stands for it.
      if (SEEN_CMD.test(m[2]!)) noCommand.delete(m[1]!);
      else noCommand.add(m[1]!);
    }
    for (const m of c.body.matchAll(/^Answered (\d+):/gm)) {
      answered.add(Number(m[1]));
    }
  }
  const items: string[] = [];
  const total = Math.max(planned, ...examples.keys(), ...built);
  for (let s = 1; s <= total; s++) {
    if (built.has(s)) continue;
    const n = examples.get(s) ?? 0;
    const missing = Array.from({ length: n }, (_, i) => `${s}.${i + 1}`)
      .filter((id) => !leftOut.has(id));
    if (n === 0) {
      items.push(
        `Slice ${s} has no Slice ${s} of ${total}: commit and no example to leave out: build it`,
      );
    } else if (missing.length > 0) {
      items.push(
        `Slice ${s} has no Slice ${s} of ${total}: commit: build it, or leave out each of its examples (Left out ${
          missing.join(", ")
        })`,
      );
    }
  }
  for (const s of [...built].sort((a, b) => a - b)) {
    for (let i = 1; i <= (examples.get(s) ?? 0); i++) {
      const id = `${s}.${i}`;
      if (!seen.has(id) && !leftOut.has(id)) {
        items.push(`Example ${id} has no Seen ${id}: line`);
      }
    }
  }
  for (let k = 1; k <= unknowns; k++) {
    if (!answered.has(k)) items.push(`Unknown ${k} has no Answered ${k}: line`);
  }
  for (const id of noCommand) {
    items.push(
      `Seen ${id}: names no command; write it as Seen ${id}: \`<command>\` <what came back>`,
    );
  }
  for (const id of seen) {
    const [s, i] = id.split(".").map(Number) as [number, number];
    if (i < 1 || i > (examples.get(s) ?? 0)) {
      items.push(`Seen ${id}: names no example`);
    }
  }
  return { ok: items.length === 0, items };
}

// A Seen line opens with the command it ran, in backticks.
const SEEN_CMD = /^ `([^`]+)`/;

// Reruns each Seen line's command from a fresh clone of head, one timeout
// each, and names each that exits non-zero or times out. A Seen line for a
// left-out example is not run. Only the exit code decides.
export async function rerunSeen(opts: {
  repoDir: string;
  base: string;
  head?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; items: string[] }> {
  const repo = resolve(opts.repoDir);
  const head = opts.head ?? "HEAD";
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const commits = readBranchCommits(repo, opts.base, head);
  const planIdx = commits.findIndex((c) => c.subject.startsWith("Plan: "));
  if (planIdx === -1) return { ok: true, items: [] };
  const leftOut = new Set<string>();
  const runs = new Map<string, string | undefined>();
  for (const c of commits.slice(planIdx + 1)) {
    if (c.subject.startsWith("Pivot: ")) {
      for (const m of c.body.matchAll(/^Left out (\d+\.\d+):/gm)) {
        leftOut.add(m[1]!);
      }
    }
    for (const m of c.body.matchAll(/^Seen (\d+\.\d+):(.*)$/gm)) {
      // The latest Seen line for an example stands for it.
      runs.set(m[1]!, SEEN_CMD.exec(m[2]!)?.[1]);
    }
  }
  const todo = [...runs].filter((r): r is [string, string] =>
    r[1] !== undefined && !leftOut.has(r[0])
  );
  if (todo.length === 0) return { ok: true, items: [] };
  const sha = mustGit(repo, "rev-parse", head);
  const tmp = mkdtempSync(join(tmpdir(), "seal-seen-"));
  const cloneDir = join(tmp, "clone");
  const items: string[] = [];
  try {
    mustGit(repo, "clone", "--quiet", repo, cloneDir);
    mustGit(cloneDir, "checkout", "--quiet", "--detach", sha);
    // No remote: a Seen command cannot write back to the repo it checks.
    mustGit(cloneDir, "remote", "remove", "origin");
    // Preserve the base ref (e.g. origin/main) so commands diffing against it work.
    const baseRef = runGit(repo, [
      "rev-parse",
      "--symbolic-full-name",
      opts.base,
    ]);
    const fullRef = baseRef.status === 0 ? baseRef.stdout.trim() : "";
    if (fullRef.startsWith("refs/")) {
      mustGit(cloneDir, "fetch", "--quiet", repo, `${fullRef}:${fullRef}`);
    }
    for (const [i, [id, cmd]] of todo.entries()) {
      const out = join(tmp, `out-${i}`);
      const r = await runInGroup(cmd, cloneDir, out, timeoutMs);
      if (r === "timeout") {
        items.push(`Seen ${id}: \`${cmd}\` timed out after ${timeoutMs} ms`);
      } else if (r !== 0) {
        const tail = readFileSync(out, "utf8").trim().split("\n").slice(-3)
          .join(" | ").slice(-300);
        items.push(
          `Seen ${id}: \`${cmd}\` exited ${r} from a clean clone${
            tail ? `: ${tail}` : ""
          }`,
        );
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: items.length === 0, items };
}

// Runs cmd under sh in its own process group, its output to a file so no
// buffer limit applies, and kills the whole group on timeout or exit so no
// child outlives it.
function runInGroup(
  cmd: string,
  cwd: string,
  outPath: string,
  timeoutMs: number,
): Promise<number | string> {
  const fd = openSync(outPath, "w");
  return new Promise((done) => {
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      env: cleanGitEnv(),
      stdio: ["ignore", fd, fd],
      detached: process.platform !== "win32",
    });
    const killGroup = () => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else child.kill("SIGKILL");
      } catch { /* already gone */ }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      closeSync(fd);
      done(127);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      killGroup();
      closeSync(fd);
      done(timedOut ? "timeout" : code ?? signal ?? 1);
    });
  });
}

function findPrTemplate(repoDir: string): string | null {
  const candidates = [
    join(repoDir, ".github", "pull_request_template.md"),
    join(repoDir, ".github", "PULL_REQUEST_TEMPLATE.md"),
    join(repoDir, ".gitea", "pull_request_template.md"),
    join(repoDir, ".gitea", "PULL_REQUEST_TEMPLATE.md"),
    join(repoDir, ".gitlab", "merge_request_templates", "Default.md"),
    join(repoDir, "PULL_REQUEST_TEMPLATE.md"),
    join(repoDir, "pull_request_template.md"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const glDir = join(repoDir, ".gitlab", "merge_request_templates");
  if (existsSync(glDir)) {
    const firstMd = readdirSync(glDir).filter((f) =>
      f.endsWith(".md")
    ).sort()[0];
    if (firstMd) return join(glDir, firstMd);
  }
  return null;
}

export function formatPrBody(opts: {
  repoDir: string;
  what: string;
  why: string;
  proof: string;
}): string {
  const repoDir = resolve(opts.repoDir);
  const tplPath = findPrTemplate(repoDir);
  const what = stripAgentSignOff(opts.what);
  const why = stripAgentSignOff(opts.why);
  const proof = stripAgentSignOff(opts.proof);
  if (!tplPath) {
    return `## What changes\n\n${what}\n\n## Why\n\n${why}\n\n## Proof\n\n${proof}\n`;
  }
  const repoReal = realpathSync(repoDir);
  const tplReal = realpathSync(tplPath);
  const rel = relative(repoReal, tplReal);
  if (
    rel.startsWith("..") || rel === "" || resolve(repoReal, rel) !== tplReal
  ) {
    throw new Error("pull_request_template.md escapes repository");
  }
  let tpl = readFileSync(tplReal, "utf8");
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
    throw new Error(
      "pull_request_template.md uses custom sections; pass --body or --body-file instead of --what/--why/--proof",
    );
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
  closes?: string[];
}): void {
  const repo = resolve(opts.repoDir);
  assertSafeGitRef(opts.base, "--base");
  assertSafeGitRef(opts.branch, "--branch");
  refuseUnseen("squash", repo, opts.base);
  const title = stripAgentSignOff(opts.title);
  const ticketSets = discoverBranchTicketSets({
    repoDir: repo,
    base: opts.base,
    head: "HEAD",
  });
  const tickets = normalizeCloses([
    ...ticketSets.completed,
    ...(opts.closes ?? []),
  ]);
  const completedSet = new Set(tickets);
  const blocked = ticketSets.blocked.filter((t) => !completedSet.has(t));
  const body = appendRefsToBody(
    appendClosesToBody(stripAgentSignOff(opts.body), tickets),
    blocked,
  );
  const mergeBase = mustGit(
    repo,
    "merge-base",
    "--end-of-options",
    "HEAD",
    opts.base,
  );
  mustGit(repo, "reset", "--soft", mergeBase);
  const commitArgs = ["commit", "-m", title];
  if (body) commitArgs.push("-m", body);
  mustGit(repo, ...commitArgs);
  const lease = opts.remoteSha
    ? `--force-with-lease=${opts.branch}:${opts.remoteSha}`
    : "--force-with-lease";
  const hasOrigin = runGit(repo, ["remote", "get-url", "origin"]).status === 0;
  if (hasOrigin) {
    mustGit(repo, "push", lease, "origin", "--", opts.branch);
  }
}

function sleepSync(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function assertSafeArg(value: string, name: string): string {
  if (!value || value.startsWith("-")) {
    throw new Error(`invalid ${name}: ${value}`);
  }
  return value;
}

function pollPrChecksWatch(
  repo: string,
  branch: string,
  delayMs: number,
  capMs?: number,
): {
  status: "passed" | "no-checks" | "failed" | "timeout";
  message: string;
} {
  let msg = "";
  // With a cap, gh watches until the cap at most; without one, five tries.
  const deadline = capMs === undefined ? Infinity : Date.now() + capMs;
  const attempts = capMs === undefined
    ? 5
    : Math.floor(capMs / Math.max(delayMs, 1)) + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const checks = spawnSync("gh", ["pr", "checks", branch, "--watch"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(Number.isFinite(left) ? { timeout: left } : {}),
    });
    if (checks.error) {
      if ((checks.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        return { status: "timeout", message: `timed out after ${capMs} ms` };
      }
      return { status: "failed", message: checks.error.message };
    }
    if (checks.status === 0) {
      return { status: "passed", message: (checks.stdout ?? "").trim() };
    }
    msg = (checks.stderr ?? "").trim() || (checks.stdout ?? "").trim();
    if (/no checks reported/i.test(msg)) {
      if (attempt < attempts - 1 && attempt + 1 < NO_CHECKS_READS) {
        sleepSync(Math.min(delayMs, Math.max(deadline - Date.now(), 0)));
        continue;
      }
      return { status: "no-checks", message: msg };
    }
    return { status: "failed", message: msg };
  }
  if (/no checks reported/i.test(msg)) {
    return { status: "no-checks", message: msg };
  }
  return { status: "timeout", message: `timed out after ${capMs} ms` };
}

type VerifiedForgeTicket = {
  ticket: string;
  kind: "gh" | "glab" | "tea";
  issueId: string;
  repoSlug?: string;
};

const FORGE_TIMEOUT_MS = 15_000;

function verifyTicketsOpen(
  repo: string,
  tickets: string[],
  fallbackForge: "gh" | "glab" | "tea",
): VerifiedForgeTicket[] {
  const verified: VerifiedForgeTicket[] = [];
  for (const ticket of tickets) {
    const tracker = detectTracker({ repoDir: repo, ticket });
    let cmd: "gh" | "glab" | "tea";
    if (tracker.kind === "external") continue;
    if (tracker.kind === "none") {
      if (tracker.reason.startsWith("AGENTS.md") || !isForgeIssueRef(ticket)) {
        continue;
      }
      cmd = fallbackForge;
    } else {
      cmd = tracker.kind;
    }
    const ref = extractIssueRef(ticket);
    if (!ref) continue;
    const { issueId, repoSlug } = ref;
    const repoArgs = repoSlug
      ? (cmd === "tea" ? ["--repo", repoSlug] : ["-R", repoSlug])
      : [];

    const args = cmd === "gh"
      ? ["issue", "view", issueId, ...repoArgs, "--json", "state"]
      : cmd === "glab"
      ? ["issue", "view", issueId, ...repoArgs, "--output", "json"]
      : [
        "issues",
        issueId,
        ...repoArgs,
        "--output",
        "json",
        "--fields",
        "index,state",
      ];

    const view = spawnSync(cmd, args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FORGE_TIMEOUT_MS,
    });
    if (view.error) {
      const code = (view.error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      throw new Error(
        `pr: ticket ${ticket} check failed: ${view.error.message}`,
      );
    }
    if (view.status !== 0) {
      throw new Error(
        `pr: ticket ${ticket} check failed: ${
          view.stderr.trim() || view.stdout.trim()
        }`,
      );
    }
    const raw = view.stdout.trim();
    if (!raw) {
      throw new Error(`pr: ticket ${ticket} check returned empty output`);
    }
    let state: string | undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const obj = (Array.isArray(parsed) ? parsed[0] : parsed) as {
        state?: string;
      } | undefined;
      state = obj?.state;
    } catch {
      throw new Error(
        `pr: ticket ${ticket} check returned invalid JSON: ${raw}`,
      );
    }
    if (!state) {
      throw new Error(`pr: ticket ${ticket} check returned no state`);
    }
    if (!["OPEN", "OPENED"].includes(state.toUpperCase())) {
      throw new Error(
        `pr: ticket ${ticket} is not open in tracker (state: ${state})`,
      );
    }
    verified.push({ ticket, kind: cmd, issueId, repoSlug });
  }
  return verified;
}

function commentClosedTickets(
  repo: string,
  verified: VerifiedForgeTicket[],
  title: string,
): void {
  if (verified.length === 0) return;
  const headSha = mustGit(repo, "rev-parse", "--short", "HEAD");
  for (const { ticket, kind, issueId, repoSlug } of verified) {
    const msg = `Fixed on ${headSha}: ${title}`;
    const repoArgs = repoSlug
      ? (kind === "tea" ? ["--repo", repoSlug] : ["-R", repoSlug])
      : [];
    const args = kind === "gh"
      ? ["issue", "comment", issueId, ...repoArgs, "--body", msg]
      : kind === "glab"
      ? ["issue", "note", issueId, ...repoArgs, "--message", msg]
      : ["comment", issueId, ...repoArgs, "--description", msg];
    const comment = spawnSync(kind, args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FORGE_TIMEOUT_MS,
    });
    if (comment.status !== 0) {
      throw new Error(
        `pr: failed to comment on ${ticket}: ${
          comment.stderr.trim() || comment.stdout.trim()
        }`,
      );
    }
  }
}

export function openPrAndWait(opts: {
  repoDir: string;
  base: string;
  branch: string;
  title: string;
  body: string;
  closes?: string[];
  prCmd?: string;
  checksCmd?: string;
  onCreated?: (url: string) => void;
  retryDelayMs?: number;
  waitCapMs?: number;
}): { url: string; checks: string } {
  const repo = resolve(opts.repoDir);
  assertSafeGitRef(opts.base, "--base");
  assertSafeGitRef(opts.branch, "--branch");
  const hasOrigin = runGit(repo, ["remote", "get-url", "origin"]).status === 0;
  if (hasOrigin) {
    const localSha = mustGit(repo, "rev-parse", "HEAD");
    const remoteRef = runGit(repo, [
      "rev-parse",
      "--verify",
      `origin/${opts.branch}`,
    ]);
    if (remoteRef.status !== 0 || remoteRef.stdout.trim() !== localSha) {
      throw new Error(
        `pr: local HEAD is not pushed to origin/${opts.branch}; push first`,
      );
    }
  }
  refuseUnseen("pr", repo, opts.base);
  const title = stripAgentSignOff(opts.title);
  const commits = readBranchCommits(repo, opts.base, "HEAD");
  const squashedTickets = commits.length === 1
    ? extractClosingTickets(commits[0]!.body)
    : [];
  const ticketSets = discoverBranchTicketSets({
    repoDir: repo,
    base: opts.base,
    head: "HEAD",
  });
  const tickets = normalizeCloses([
    ...ticketSets.completed,
    ...squashedTickets,
    ...extractClosingTickets(opts.body),
    ...(opts.closes ?? []),
  ]);
  const blockedTickets = normalizeCloses(ticketSets.blocked).filter(
    (t) => !tickets.includes(t),
  );
  const body = appendRefsToBody(
    appendClosesToBody(stripAgentSignOff(opts.body), tickets),
    blockedTickets,
  );
  const guard = preLandGuard({
    repoDir: repo,
    base: opts.base,
    head: "HEAD",
    body,
    closes: tickets,
  });
  if (!guard.ok) {
    throw new Error(guard.errors.join("\n"));
  }
  const baseBranch = opts.base.replace(/^origin\//, "");
  const prEnv = {
    ...process.env,
    SEAL_PR_BASE: baseBranch,
    SEAL_PR_BRANCH: opts.branch,
    SEAL_PR_TITLE: title,
    SEAL_PR_BODY: body,
  };
  let url = "";
  let prForge: "gh" | "glab" | "tea" = "gh";
  if (opts.prCmd) {
    const create = spawnSync("sh", ["-c", opts.prCmd], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: prEnv,
    });
    if (create.error || create.status !== 0) {
      throw new Error(
        `pr --cmd failed: ${
          create.error?.message || (create.stderr ?? "").trim() ||
          (create.stdout ?? "").trim()
        }`,
      );
    }
    url = (create.stdout ?? "").trim();
    opts.onCreated?.(url);
  } else {
    const detected = detectPrForge(repo);
    refuseUnplacedForge(detected.reason);
    prForge = detected.kind === "none" ? "gh" : detected.kind;
    const verified = verifyTicketsOpen(repo, tickets, prForge);
    const prArgs = prForge === "tea"
      ? [
        "pulls",
        "create",
        "--base",
        baseBranch,
        "--head",
        opts.branch,
        "--title",
        title,
        "--description",
        body,
      ]
      : prForge === "glab"
      ? [
        "mr",
        "create",
        "--target-branch",
        baseBranch,
        "--source-branch",
        opts.branch,
        "--title",
        title,
        "--description",
        body,
        "--yes",
      ]
      : [
        "pr",
        "create",
        "--base",
        baseBranch,
        "--head",
        opts.branch,
        "--title",
        title,
        "--body",
        body,
      ];
    const create = spawnSync(prForge, prArgs, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FORGE_TIMEOUT_MS,
    });
    if (create.error || create.status !== 0) {
      throw new Error(
        `${prForge} pr create failed: ${
          create.error?.message || create.stderr.trim() || create.stdout.trim()
        }`,
      );
    }
    url = create.stdout.trim();
    opts.onCreated?.(url);
    commentClosedTickets(repo, verified, title);
  }

  if (opts.checksCmd) {
    const checks = spawnSync("sh", ["-c", opts.checksCmd], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...prEnv, SEAL_PR_URL: url },
    });
    if (checks.error || checks.status !== 0) {
      throw new Error(
        `pr --checks-cmd failed for ${url}: ${
          checks.error?.message || (checks.stderr ?? "").trim() ||
          (checks.stdout ?? "").trim()
        }`,
      );
    }
    return { url, checks: (checks.stdout ?? "").trim() };
  }
  if (opts.prCmd) {
    return { url, checks: "" };
  }

  const delayMs = opts.retryDelayMs ?? 3000;
  const capMs = opts.waitCapMs ?? DEFAULT_WAIT_CAP_MS;
  if (prForge !== "gh") {
    const headSha = mustGit(repo, "rev-parse", "HEAD");
    const res = waitForgeChecks(repo, prForge, headSha, capMs, delayMs);
    if (res.status === "passed" || res.status === "no-checks") {
      return { url, checks: res.message };
    }
    throw new Error(
      `${prForge} checks ${
        res.status === "timeout" ? "timed out" : "failed"
      } for ${url}: ${res.message}`,
    );
  }
  const branch = assertSafeArg(opts.branch, "branch");
  const polled = pollPrChecksWatch(repo, branch, delayMs, capMs);
  if (polled.status === "passed" || polled.status === "no-checks") {
    return { url, checks: polled.message };
  }
  throw new Error(
    `gh pr checks ${
      polled.status === "timeout" ? "timed out" : "failed"
    } for ${url}: ${polled.message}`,
  );
}

export interface FailingCheck {
  name: string;
  state: string;
  bucket: string;
  link: string;
  workflow: string;
  runId: string | null;
  logTail: string;
}

export interface PrChecksResult {
  ok: boolean;
  headSha: string;
  summary: string;
  failing: FailingCheck[];
}

// Terminal colour and cursor codes, which a log tail must not carry.
// deno-lint-ignore no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function boundLog(text: string, maxChars: number): string {
  const trimmed = text.replace(ANSI_RE, "").trim();
  if (trimmed.length <= maxChars) return trimmed;
  const prefix = "...(truncated)\n";
  if (maxChars <= prefix.length) return trimmed.slice(-maxChars);
  return prefix + trimmed.slice(-(maxChars - prefix.length));
}

function extractRunId(link: string): string | null {
  const m = /\/actions\/runs\/(\d+)/.exec(link);
  return m?.[1] ?? null;
}

function waitForPrHead(
  repo: string,
  branch: string,
  headSha: string,
  delayMs: number,
): { matched: boolean; error?: string } {
  for (let attempt = 0; attempt < 5; attempt++) {
    const view = forgeCall(repo, "gh", [
      "pr",
      "view",
      branch,
      "--json",
      "headRefOid",
    ]);
    if (view.error) {
      return { matched: false, error: view.error.message };
    }
    if (view.status === 0) {
      try {
        const parsed = JSON.parse(view.stdout ?? "") as {
          headRefOid?: string;
        };
        if (parsed.headRefOid === headSha) return { matched: true };
      } catch {
        // Retry if gh output was incomplete.
      }
    }
    if (attempt < 4) sleepSync(delayMs);
  }
  return { matched: false };
}

// Runs a forge CLI with no terminal stdin, so a prompt ends in an exit, and a
// timeout, so a stalled forge never hangs seal.
function forgeCall(repo: string, cli: string, args: string[]) {
  return spawnSync(cli, args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: FORGE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
}

// The repository path a remote URL names, without .git: "owner/repo".
function remotePath(remoteUrl: string): string {
  const raw = remoteUrl.trim();
  let path = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      path = new URL(raw).pathname;
    } catch {
      path = "";
    }
  } else {
    path = raw.slice(raw.indexOf(":") + 1);
  }
  return path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
}

type ForgeStatus = {
  id: number;
  name: string;
  status: string;
  link: string;
};

// Fail closed: a status not named here reads as still pending, never a pass.
const FORGE_BUCKETS: Record<string, string> = {
  success: "pass",
  passed: "pass",
  skipped: "pass",
  warning: "pass",
  failure: "fail",
  failed: "fail",
  error: "fail",
  canceled: "cancel",
  cancelled: "cancel",
  pending: "pending",
  running: "pending",
  created: "pending",
  waiting_for_resource: "pending",
  preparing: "pending",
  scheduled: "pending",
};

// The latest attempt of each check: a rerun posts a newer status under the
// same name, and only that one counts.
function latestPerName(statuses: ForgeStatus[]): ForgeStatus[] {
  const byName = new Map<string, ForgeStatus>();
  for (const s of statuses) {
    const prev = byName.get(s.name);
    if (!prev || s.id > prev.id) byName.set(s.name, s);
  }
  return [...byName.values()].sort((a, b) => a.id - b.id);
}

// The name of a Gitea job's first step when that step is the one that
// failed: a policy gate such as a refused title stops there, and its
// message is the whole story.
function failedFirstStep(
  job: { error?: Error; status: number | null; stdout?: string },
): string | null {
  if (job.error || job.status !== 0) return null;
  try {
    const steps = ((JSON.parse(job.stdout ?? "") as {
      steps?: Array<{ number?: number; name?: string; conclusion?: string }>;
    }).steps ?? []).slice().sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const first = steps[0];
    return first?.name && /^fail/i.test(first.conclusion ?? "")
      ? first.name
      : null;
  } catch {
    return null;
  }
}

/** Reads one snapshot of a Gitea or GitLab commit's checks, in gh's shape. */
function forgeChecksSnapshot(opts: {
  repo: string;
  kind: "tea" | "glab";
  headSha: string;
  maxLogChars: number;
}): PrChecksResult {
  const { repo, kind, headSha, maxLogChars } = opts;
  const forge = detectPrForge(repo);
  const remoteUrl = mustGit(repo, "remote", "get-url", "origin");
  const path = remotePath(remoteUrl);
  const enc = encodeURIComponent(path);
  const loginArgs = kind === "tea" && forge.teaLogin?.name
    ? ["--login", forge.teaLogin.name]
    : [];
  const api = (endpoint: string) =>
    forgeCall(repo, kind, ["api", ...loginArgs, endpoint]);
  const listed = api(
    kind === "tea"
      ? `repos/${path}/commits/${headSha}/statuses?limit=50`
      : `projects/${enc}/repository/commits/${headSha}/statuses?per_page=100`,
  );
  if ((listed.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error(
      `${kind} is not installed; install it or pass --checks-cmd`,
    );
  }
  if (listed.error || listed.status !== 0) {
    const msg = listed.error?.message ||
      (listed.stderr ?? "").trim() || (listed.stdout ?? "").trim();
    throw new Error(`${kind} api failed reading checks: ${msg}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(listed.stdout || "[]");
  } catch {
    throw new Error(`${kind} api returned invalid JSON for checks`);
  }
  const webBase = (forge.teaLogin?.url ?? "").replace(/\/+$/, "") ||
    `https://${(forge.reason.match(/\(([^)]+)\)/)?.[1] ?? "")}`;
  const statuses = latestPerName(
    (Array.isArray(raw) ? raw : []).map((e: Record<string, unknown>) => {
      const target = String(e.target_url ?? "");
      return {
        id: Number(e.id ?? 0),
        name: String((kind === "tea" ? e.context : e.name) ?? "unknown"),
        status: String(e.status ?? "").toLowerCase(),
        link: target.startsWith("/") ? webBase + target : target,
      };
    }),
  );
  if (statuses.length === 0) {
    return {
      ok: false,
      headSha,
      summary: "no checks reported",
      failing: [{
        name: "no-checks-reported",
        state: "PENDING",
        bucket: "pending",
        link: "",
        workflow: "",
        runId: null,
        logTail: "no checks reported",
      }],
    };
  }
  const failing: FailingCheck[] = [];
  for (const s of statuses) {
    const bucket = FORGE_BUCKETS[s.status] ?? "pending";
    if (bucket === "pass") continue;
    const runId = kind === "tea"
      ? extractRunId(s.link)
      : (/\/-\/jobs\/(\d+)/.exec(s.link)?.[1] ?? null);
    const jobId = kind === "tea"
      ? (/\/actions\/runs\/\d+\/jobs\/(\d+)/.exec(s.link)?.[1] ?? null)
      : runId;
    let logTail = "";
    if (bucket !== "pending") {
      logTail = "log unavailable";
      if (jobId) {
        const log = api(
          kind === "tea"
            ? `repos/${path}/actions/jobs/${jobId}/logs`
            : `projects/${enc}/jobs/${jobId}/trace`,
        );
        const text = !log.error && log.status === 0 ? (log.stdout ?? "") : "";
        if (text.trim()) logTail = boundLog(text, maxLogChars);
        if (kind === "tea") {
          const step = failedFirstStep(
            api(`repos/${path}/actions/jobs/${jobId}`),
          );
          if (step) {
            const msg = boundLog(text, maxLogChars - step.length - 2);
            logTail = msg ? `${step}: ${msg}` : step;
          }
        }
      }
    }
    failing.push({
      name: s.name,
      state: s.status.toUpperCase(),
      bucket,
      link: s.link,
      workflow: s.name.includes(" / ") ? s.name.split(" / ")[0]! : "",
      runId,
      logTail,
    });
  }
  const failed = failing.filter((c) => c.bucket !== "pending").length;
  const pending = failing.length - failed;
  return {
    ok: failing.length === 0,
    headSha,
    summary: failing.length === 0
      ? `${statuses.length} checks passed`
      : `${failed} failing, ${pending} pending of ${statuses.length} checks`,
    failing,
  };
}

const DEFAULT_WAIT_CAP_MS = 30 * 60_000;
// A repo with no CI never reports a check: after this many reads with
// none, the wait ends without spending the whole cap.
const NO_CHECKS_READS = 40;

/**
 * Polls a Gitea or GitLab commit's checks until all finish or the cap ends,
 * reading once more at the cap. One failed read is retried; a read that
 * still fails at the cap is the result, never "no checks".
 */
function waitForgeChecks(
  repo: string,
  kind: "tea" | "glab",
  headSha: string,
  capMs: number,
  pollMs: number,
): { status: "passed" | "no-checks" | "failed" | "timeout"; message: string } {
  const polls = Math.floor(capMs / Math.max(pollMs, 1));
  let last: PrChecksResult | null = null;
  let lastErr: Error | null = null;
  for (let i = 0; i <= polls; i++) {
    if (i > 0) sleepSync(pollMs);
    try {
      last = forgeChecksSnapshot({ repo, kind, headSha, maxLogChars: 4000 });
      lastErr = null;
    } catch (e) {
      // One failed read is retried; a second in a row ends the wait.
      if (lastErr) throw e;
      lastErr = e as Error;
      continue;
    }
    if (last.ok) return { status: "passed", message: last.summary };
    const noChecks = last.failing.some((c) => c.name === "no-checks-reported");
    if (noChecks && i + 1 >= NO_CHECKS_READS) break;
    const pending = last.failing.some((c) => c.bucket === "pending");
    if (!noChecks && !pending) {
      return {
        status: "failed",
        message: `${last.summary}: ${
          last.failing.map((c) => c.name).join(", ")
        }`,
      };
    }
  }
  if (lastErr) throw lastErr;
  if (!last || last.failing.some((c) => c.name === "no-checks-reported")) {
    return { status: "no-checks", message: "no checks reported" };
  }
  return {
    status: "timeout",
    message: `still pending after ${capMs} ms: ${
      last.failing.filter((c) => c.bucket === "pending").map((c) => c.name)
        .join(", ")
    }`,
  };
}

// A network remote that is not GitHub, not GitLab and matches no tea
// login: gh would only fail against it, so name what places it instead.
function refuseUnplacedForge(reason: string): void {
  const m = /^unrecognized forge host \((.+)\)$/.exec(reason);
  if (m) {
    throw new Error(
      `cannot tell which forge serves ${
        m[1]
      }: sign in to it with tea or glab, or pass --cmd and --checks-cmd`,
    );
  }
}

/** Watch PR checks pinned to local HEAD and extract bounded failing run logs. */
export function watchPrChecks(opts: {
  repoDir: string;
  branch: string;
  head?: string;
  checksCmd?: string;
  retryDelayMs?: number;
  maxLogChars?: number;
}): PrChecksResult {
  const repo = resolve(opts.repoDir);
  const branch = assertSafeArg(opts.branch, "branch");
  const headArg = assertSafeArg(opts.head ?? "HEAD", "head");
  const headSha = mustGit(
    repo,
    "rev-parse",
    "--verify",
    "--end-of-options",
    headArg,
  );
  const delayMs = opts.retryDelayMs ?? 3000;
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error(`invalid retryDelayMs: ${delayMs}`);
  }
  const maxLogChars = opts.maxLogChars ?? 4000;

  if (opts.checksCmd) {
    const res = spawnSync("sh", ["-c", opts.checksCmd], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SEAL_PR_BRANCH: branch,
        SEAL_PR_HEAD: headSha,
      },
    });
    if (!res.error && res.status === 0) {
      return {
        ok: true,
        headSha,
        summary: (res.stdout ?? "").trim() || "checks passed",
        failing: [],
      };
    }
    const raw = [
      res.stdout ?? "",
      res.stderr ?? "",
      res.error?.message ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    const logTail = boundLog(raw, maxLogChars);
    return {
      ok: false,
      headSha,
      summary: raw.trim().split("\n")[0] || "checks-cmd failed",
      failing: [{
        name: "checks-cmd",
        state: "FAILURE",
        bucket: "fail",
        link: "",
        workflow: "",
        runId: null,
        logTail,
      }],
    };
  }

  const forge = detectPrForge(repo);
  refuseUnplacedForge(forge.reason);
  const forgeKind = forge.kind;
  if (forgeKind === "tea" || forgeKind === "glab") {
    return forgeChecksSnapshot({ repo, kind: forgeKind, headSha, maxLogChars });
  }

  const headWait = waitForPrHead(repo, branch, headSha, delayMs);
  if (!headWait.matched) {
    if (headWait.error) {
      return {
        ok: false,
        headSha,
        summary: `gh pr view failed: ${headWait.error}`,
        failing: [{
          name: "gh-error",
          state: "ERROR",
          bucket: "fail",
          link: "",
          workflow: "",
          runId: null,
          logTail: boundLog(headWait.error, maxLogChars),
        }],
      };
    }
    return {
      ok: false,
      headSha,
      summary: `PR headRefOid did not match HEAD (${headSha})`,
      failing: [{
        name: "pr-head-mismatch",
        state: "ERROR",
        bucket: "fail",
        link: "",
        workflow: "",
        runId: null,
        logTail: `Timed out waiting for PR on ${branch} to point to ${headSha}`,
      }],
    };
  }

  const polled = pollPrChecksWatch(repo, branch, delayMs);
  if (polled.status === "passed") {
    return {
      ok: true,
      headSha,
      summary: polled.message,
      failing: [],
    };
  }
  const watchMsg = polled.message;
  if (polled.status === "no-checks") {
    return {
      ok: false,
      headSha,
      summary: watchMsg,
      failing: [{
        name: "no-checks-reported",
        state: "PENDING",
        bucket: "pending",
        link: "",
        workflow: "",
        runId: null,
        logTail: boundLog(watchMsg, maxLogChars),
      }],
    };
  }

  const list = forgeCall(repo, "gh", [
    "pr",
    "checks",
    branch,
    "--json",
    "name,state,bucket,link,workflow",
  ]);
  const failing: FailingCheck[] = [];
  const runLogs = new Map<string, string>();

  if (!list.error && list.status === 0) {
    try {
      const entries = JSON.parse(list.stdout ?? "") as Array<{
        name?: string;
        state?: string;
        bucket?: string;
        link?: string;
        workflow?: string;
      }>;
      for (const entry of entries) {
        const bucket = entry.bucket ?? "";
        if (bucket !== "fail" && bucket !== "cancel") continue;
        const link = entry.link ?? "";
        const runId = extractRunId(link);
        let logTail = "";
        if (runId) {
          const cached = runLogs.get(runId);
          if (cached !== undefined) {
            logTail = cached;
          } else {
            const runView = forgeCall(repo, "gh", [
              "run",
              "view",
              runId,
              "--log-failed",
            ]);
            const raw = runView.status === 0 ? (runView.stdout ?? "") : [
              runView.stdout ?? "",
              runView.stderr ?? "",
              runView.error?.message ?? "",
            ]
              .filter(Boolean)
              .join("\n");
            logTail = boundLog(raw, maxLogChars);
            runLogs.set(runId, logTail);
          }
        }
        failing.push({
          name: entry.name ?? "unknown",
          state: entry.state ?? "FAILURE",
          bucket,
          link,
          workflow: entry.workflow ?? "",
          runId,
          logTail,
        });
      }
    } catch {
      // Fall through to fallback below.
    }
  }

  if (failing.length === 0) {
    failing.push({
      name: "pr-checks",
      state: "FAILURE",
      bucket: "fail",
      link: "",
      workflow: "",
      runId: null,
      logTail: boundLog(watchMsg, maxLogChars),
    });
  }

  return { ok: false, headSha, summary: watchMsg, failing };
}

export function formatPatchSeries(opts: {
  repoDir: string;
  base: string;
  head?: string;
  outDir: string;
  title: string;
  body?: string;
  trailers?: string[];
  closes?: string[];
}): { outDir: string; patches: string[] } {
  const repo = resolve(opts.repoDir);
  const outDir = resolve(opts.outDir);
  const head = opts.head ?? "HEAD";
  const baseSha = mustGit(repo, "rev-parse", opts.base);
  const headSha = mustGit(repo, "rev-parse", head);
  refuseUnseen("format-patch", repo, opts.base, head);
  const commits = readBranchCommits(repo, baseSha, headSha);
  const tickets = normalizeCloses([
    ...discoverBranchTickets({ repoDir: repo, base: opts.base, head }),
    ...(opts.closes ?? []),
  ]);
  const allTrailers = [
    ...(opts.trailers ?? []).filter(Boolean),
    ...tickets.map((t) => `Closes ${t}`),
  ];

  const authorName = runGit(repo, ["config", "user.name"]).stdout.trim() ||
    "seal";
  const authorEmail = runGit(repo, ["config", "user.email"]).stdout.trim() ||
    "seal@example.invalid";
  const cloneDir = mkdtempSync(join(tmpdir(), "seal-patch-"));
  try {
    mustGit(repo, "clone", "--quiet", repo, cloneDir);
    mustGit(cloneDir, "config", "user.name", authorName);
    mustGit(cloneDir, "config", "user.email", authorEmail);
    mustGit(cloneDir, "config", "commit.gpgsign", "false");
    mustGit(cloneDir, "checkout", "--quiet", "--detach", baseSha);

    let hasStagedRed = false;
    for (const c of commits) {
      const changed = mustGit(
        repo,
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        c.sha,
      );
      if (
        changed === "" &&
        (/^(Plan|Pivot): /.test(c.subject) || c.subject !== "")
      ) {
        continue;
      }
      mustGit(cloneDir, "cherry-pick", "--no-commit", c.sha);
      if (/^Red \d+ of \d+:/.test(c.subject)) {
        hasStagedRed = true;
        continue;
      }
      hasStagedRed = false;
      const cleanBody = stripAgentSignOff(c.body);
      const trailerBlock = allTrailers.join("\n");
      const fullBody = [cleanBody, trailerBlock].filter(Boolean).join("\n\n");
      const commitArgs = ["commit", "-m", stripAgentSignOff(c.subject)];
      if (fullBody) commitArgs.push("-m", fullBody);
      mustGit(cloneDir, ...commitArgs);
    }
    if (hasStagedRed) {
      throw new Error("format-patch: Red commit has no following Slice commit");
    }

    mkdirSync(outDir, { recursive: true });
    mustGit(
      cloneDir,
      "format-patch",
      "--quiet",
      "--cover-letter",
      "-o",
      outDir,
      `${baseSha}..HEAD`,
    );

    const coverPath = join(outDir, "0000-cover-letter.patch");
    if (existsSync(coverPath)) {
      let cover = readFileSync(coverPath, "utf8");
      cover = cover.replace(
        "*** SUBJECT HERE ***",
        stripAgentSignOff(opts.title),
      );
      const cleanCoverBody = stripAgentSignOff(opts.body ?? "");
      const trailerBlock = allTrailers.join("\n");
      const blurb = [cleanCoverBody, trailerBlock].filter(Boolean).join("\n\n");
      cover = cover.replace("*** BLURB HERE ***", blurb);
      writeFileSync(coverPath, cover);
    }

    const patches = readdirSync(outDir)
      .filter((f) => f.endsWith(".patch"))
      .sort()
      .map((f) => join(outDir, f));
    return { outDir, patches };
  } finally {
    rmSync(cloneDir, { recursive: true, force: true });
  }
}

type ParsedFlags = {
  single: Record<string, string>;
  multi: Record<string, string[]>;
};

function parseFlags(args: string[]): ParsedFlags {
  const single: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (!k?.startsWith("--")) {
      throw new Error(`unexpected argument: ${k}`);
    }
    const v = args[++i];
    if (v === undefined) throw new Error(`missing value for ${k}`);
    const name = k.slice(2);
    single[name] = v;
    (multi[name] ??= []).push(v);
  }
  if (multi.closes) normalizeCloses(multi.closes);
  return { single, multi };
}

// Resolves the repository's default base branch from remote HEAD symrefs,
// init.defaultBranch, or common default branch names.
export function resolveDefaultBase(
  g: (...args: string[]) => string | null,
): string | null {
  const originHead = g("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (originHead) return originHead;
  const anyHead = g(
    "for-each-ref",
    "--format=%(symref:short)",
    "refs/remotes/*/HEAD",
  )?.split("\n").find(Boolean);
  if (anyHead) return anyHead;
  const cfg = g("config", "--get", "init.defaultBranch");
  const candidates = [
    ...(cfg ? [`origin/${cfg}`, cfg] : []),
    "origin/main",
    "origin/master",
    "origin/trunk",
    "main",
    "master",
    "trunk",
  ];
  for (const ref of candidates) {
    if (g("rev-parse", "--verify", "--quiet", ref) !== null) return ref;
  }
  return null;
}

function resolveBody(
  f: Record<string, string>,
  repoDir: string,
): string | undefined {
  if (f["body-file"]) return readFileSync(f["body-file"], "utf8");
  if (f.body !== undefined) return f.body;
  if (f.what !== undefined || f.why !== undefined || f.proof !== undefined) {
    return formatPrBody({
      repoDir,
      what: f.what ?? "",
      why: f.why ?? "",
      proof: f.proof ?? "",
    });
  }
  return undefined;
}

function msFlag(
  f: Record<string, string>,
  name: string,
  min = 0,
): number | undefined {
  if (f[name] === undefined) return undefined;
  const n = Number(f[name]);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(
      `--${name} must be a ${
        min > 0 ? "positive" : "non-negative"
      } finite number`,
    );
  }
  return n;
}

const BODY =
  "[--body <text> | --body-file <path> | --what <t> --why <t> --proof <t>]";

// One line per subcommand; `seal.ts --help` prints them all, and
// `seal.ts <subcommand> --help` prints its own.
const USAGE: Record<string, string> = {
  "clean-clone": "--cmd <check-cmd> [--repo <dir>] [--ref <ref>]",
  "format-body":
    `[--repo <dir>] [--base <ref>] [--head <ref>] ${BODY} [--closes <ticket>]...`,
  "pre-land":
    `--base <ref> [--repo <dir>] [--head <ref>] ${BODY} [--closes <ticket>]...`,
  pivots: `--base <ref> [--repo <dir>] [--head <ref>] ${BODY}`,
  seen: "--base <ref> [--repo <dir>] [--head <ref>] [--timeout-ms <n>]",
  "format-patch":
    `--base <ref> --out <dir> --title <t> [--repo <dir>] [--head <ref>] ${BODY} [--trailer <line>]... [--closes <ticket>]...`,
  squash:
    `--base <ref> --branch <name> --title <t> [--repo <dir>] ${BODY} [--remote-sha <sha>] [--closes <ticket>]...`,
  pr:
    `--base <ref> --branch <name> --title <t> [--repo <dir>] ${BODY} [--closes <ticket>]... [--cmd <pr-cmd>] [--checks-cmd <cmd>] [--wait-cap-ms <ms>] [--poll-ms <ms>]`,
  checks:
    "--branch <name> [--repo <dir>] [--head <ref>] [--checks-cmd <cmd>] [--retry-delay-ms <ms>]",
};

function usage(only?: string): string {
  const subs = only ? [only] : Object.keys(USAGE);
  return "usage: seal.ts <subcommand> [options]\n" +
    subs.map((s) => `  ${s} ${USAGE[s]}\n`).join("");
}

const HELP = new Set(["--help", "-h", "help"]);

function main(argv: string[]): number | Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub) {
    process.stderr.write(usage());
    return 2;
  }
  if (HELP.has(sub)) {
    process.stdout.write(usage());
    return 0;
  }
  if (HELP.has(rest[0] ?? "")) {
    if (!(sub in USAGE)) {
      console.error(`seal.ts: unknown subcommand: ${sub}`);
      return 2;
    }
    process.stdout.write(usage(sub));
    return 0;
  }
  const { single: f, multi } = parseFlags(rest);
  const closes = multi.closes ?? [];
  const repoDir = f.repo ?? process.cwd();
  if (sub === "clean-clone") {
    if (!f.cmd) throw new Error("clean-clone requires --cmd");
    const r = cleanClone({ repoDir, ref: f.ref, cmd: f.cmd, stream: true });
    return r.status;
  }
  if (sub === "format-body") {
    const baseBody = resolveBody(f, repoDir) ??
      formatPrBody({
        repoDir,
        what: f.what ?? "",
        why: f.why ?? "",
        proof: f.proof ?? "",
      });
    const baseRef = f.base || resolveDefaultBase((...a) => {
      const r = runGit(repoDir, a);
      return r.status === 0 ? r.stdout.trim() : null;
    });
    const ticketSets = baseRef
      ? discoverBranchTicketSets({ repoDir, base: baseRef, head: f.head })
      : { completed: [], blocked: [] };
    const completedSet = new Set([...ticketSets.completed, ...closes]);
    const blocked = ticketSets.blocked.filter((t) => !completedSet.has(t));
    process.stdout.write(
      appendRefsToBody(
        appendClosesToBody(stripAgentSignOff(baseBody), [
          ...ticketSets.completed,
          ...closes,
        ]),
        blocked,
      ),
    );
    return 0;
  }
  if (sub === "pre-land") {
    if (!f.base) throw new Error("pre-land requires --base");
    const body = resolveBody(f, repoDir);
    const res = preLandGuard({
      repoDir,
      base: f.base,
      head: f.head,
      body,
      closes,
    });
    for (const err of res.errors) console.error(err);
    return res.ok ? 0 : 1;
  }
  if (sub === "pivots") {
    if (!f.base) throw new Error("pivots requires --base");
    const body = resolveBody(f, repoDir);
    const res = unresolvedPivots({ repoDir, base: f.base, head: f.head, body });
    for (const item of res.items) {
      console.error(
        `pivots: ${item.sha} ${item.subject} (${item.reason}; offer distill or Follow-up:)`,
      );
    }
    return res.ok ? 0 : 1;
  }
  if (sub === "seen") {
    if (!f.base) throw new Error("seen requires --base");
    const res = unseenExamples({ repoDir, base: f.base, head: f.head });
    for (const item of res.items) console.error(`seen: ${item}`);
    if (!res.ok) return 1;
    return rerunSeen({
      repoDir,
      base: f.base,
      head: f.head,
      timeoutMs: msFlag(f, "timeout-ms", 1),
    }).then((rerun) => {
      for (const item of rerun.items) console.error(`seen: ${item}`);
      return rerun.ok ? 0 : 1;
    });
  }
  if (sub === "format-patch") {
    if (!f.base || !f.out || !f.title) {
      throw new Error("format-patch requires --base, --out, --title");
    }
    const body = resolveBody(f, repoDir);
    const res = formatPatchSeries({
      repoDir,
      base: f.base,
      head: f.head,
      outDir: f.out,
      title: f.title,
      body,
      trailers: multi.trailer ?? [],
      closes,
    });
    for (const p of res.patches) console.log(p);
    return 0;
  }
  if (sub === "squash") {
    if (!f.base || !f.branch || !f.title) {
      throw new Error("squash requires --base, --branch, --title");
    }
    const body = resolveBody(f, repoDir) ?? "";
    squashBranch({
      repoDir,
      base: f.base,
      branch: f.branch,
      title: f.title,
      body,
      remoteSha: f["remote-sha"],
      closes,
    });
    return 0;
  }
  if (sub === "pr") {
    if (!f.base || !f.branch || !f.title) {
      throw new Error("pr requires --base, --branch, --title");
    }
    const resolved = resolveBody(f, repoDir);
    const body = resolved !== undefined
      ? stripAgentSignOff(resolved) + "\n"
      : formatPrBody({ repoDir, what: "", why: "", proof: "" });
    const res = openPrAndWait({
      repoDir,
      base: f.base,
      branch: f.branch,
      title: f.title,
      body,
      closes,
      prCmd: f.cmd,
      checksCmd: f["checks-cmd"],
      retryDelayMs: msFlag(f, "poll-ms"),
      waitCapMs: msFlag(f, "wait-cap-ms"),
      onCreated: (url) => console.log(url),
    });
    if (res.checks) console.log(res.checks);
    return 0;
  }
  if (sub === "checks") {
    if (!f.branch) throw new Error("checks requires --branch");
    const retryDelayMs = f["retry-delay-ms"] !== undefined
      ? Number(f["retry-delay-ms"])
      : undefined;
    if (
      retryDelayMs !== undefined &&
      (!Number.isFinite(retryDelayMs) || retryDelayMs < 0)
    ) {
      throw new Error("--retry-delay-ms must be a non-negative finite number");
    }
    const res = watchPrChecks({
      repoDir,
      branch: f.branch,
      head: f.head,
      checksCmd: f["checks-cmd"],
      retryDelayMs,
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  console.error(`seal.ts: unknown subcommand: ${sub}`);
  return 2;
}

if (
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const fail = (e: unknown) => {
    console.error(`seal.ts: ${(e as Error).message}`);
    process.exit(1);
  };
  try {
    Promise.resolve(main(process.argv.slice(2))).then(
      (code) => process.exit(code),
      fail,
    );
  } catch (e) {
    fail(e);
  }
}
