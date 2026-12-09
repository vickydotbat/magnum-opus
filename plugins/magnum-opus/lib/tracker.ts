// Forge-agnostic ticket lifecycle helper (ADR-0002).
//   lib/run-ts lib/tracker.ts detect [--repo <dir>] [--ticket <ticket>]
//   lib/run-ts lib/tracker.ts sync [--repo <dir>] [--base <base>] [--head <head>] [--ticket <t>]... [--state <todo|in-progress|in-review|done>] [--claim] [--comment <text>] [--close] [--strict]
//   lib/run-ts lib/tracker.ts verify-open [--repo <dir>] [--ticket <t>]...
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export type StateBucket = "todo" | "in-progress" | "in-review" | "done";
export type ForgeKind = "gh" | "glab" | "tea" | "external" | "none";

const BUCKET_ORDER: Record<StateBucket, number> = {
  todo: 0,
  "in-progress": 1,
  "in-review": 2,
  done: 3,
};

const DEFAULT_TIMEOUT_MS = 10_000;

export function stateBucket(state: string): StateBucket {
  const s = state.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (
    [
      "closed",
      "done",
      "completed",
      "resolved",
      "merged",
      "cancelled",
      "canceled",
      "wontfix",
    ]
      .includes(s)
  ) {
    return "done";
  }
  if (["in review", "review", "pr"].includes(s)) {
    return "in-review";
  }
  if (["in progress", "doing", "started", "active", "wip"].includes(s)) {
    return "in-progress";
  }
  return "todo";
}

export function shouldTransitionState(
  currentState: string,
  targetBucket: StateBucket,
): boolean {
  return BUCKET_ORDER[targetBucket] > BUCKET_ORDER[stateBucket(currentState)];
}

const GIT_ENV_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

export function cleanGitEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  // Deno's node:child_process merges options.env onto Deno.env unless deleted from process.env.
  for (const key of GIT_ENV_OVERRIDES) {
    if (key in process.env) delete process.env[key];
  }
  const out = { ...env };
  for (const key of GIT_ENV_OVERRIDES) {
    delete out[key];
  }
  return out;
}

function runGit(cwd: string, args: string[]) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: cleanGitEnv(),
    timeout: DEFAULT_TIMEOUT_MS,
  });
}

function runCli(cwd: string, cmd: string, args: string[]) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: DEFAULT_TIMEOUT_MS,
  });
}

const FORGE_ISSUE_RE =
  /^(?:#([0-9]+)|((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)#([0-9]+))$/;

const ANY_TICKET_RE =
  /^(?:#[0-9]+|[A-Z][A-Z0-9]*-[0-9]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+#[0-9]+)$/;

export type IssueRef = {
  repoSlug?: string;
  issueId: string;
};

export function isForgeIssueRef(ticket: string): boolean {
  return FORGE_ISSUE_RE.test(ticket.trim());
}

export function extractIssueRef(ticket: string): IssueRef | null {
  const m = FORGE_ISSUE_RE.exec(ticket.trim());
  if (!m) return null;
  if (m[1]) return { issueId: m[1] };
  if (m[2] && m[3]) return { repoSlug: m[2], issueId: m[3] };
  return null;
}

export function extractIssueNumber(ticket: string): string | null {
  return extractIssueRef(ticket)?.issueId ?? null;
}

function parseRemoteHost(remoteUrl: string): string | null {
  const raw = remoteUrl.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw) || /^ssh:\/\//i.test(raw)) {
    try {
      return new URL(raw).host.toLowerCase();
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/:]+@)?([^/:@]+):(?!\/\/)[^\\].*$/.exec(raw);
  if (scp?.[1]) return scp[1].toLowerCase();
  return null;
}

type TeaLogin = {
  name?: string;
  url?: string;
  user?: string;
  default?: boolean;
};

function listTeaLogins(cwd: string): TeaLogin[] {
  const r = runCli(cwd, "tea", ["logins", "list", "--output", "json"]);
  if (r.error || r.status !== 0) return [];
  try {
    const parsed = JSON.parse((r.stdout ?? "").trim() || "[]");
    return Array.isArray(parsed) ? (parsed as TeaLogin[]) : [];
  } catch {
    return [];
  }
}

function stripPort(host: string): string {
  return host.split(":")[0] ?? host;
}

function findMatchingTeaLogin(
  cwd: string,
  remoteUrl: string,
): TeaLogin | null {
  const remoteHost = parseRemoteHost(remoteUrl);
  if (!remoteHost) return null;
  const remoteHostname = stripPort(remoteHost);
  const logins = listTeaLogins(cwd);
  for (const login of logins) {
    if (!login.url) continue;
    const loginHost = parseRemoteHost(login.url);
    if (loginHost && loginHost === remoteHost) {
      return login;
    }
  }
  for (const login of logins) {
    if (!login.url) continue;
    const loginHost = parseRemoteHost(login.url);
    if (loginHost && stripPort(loginHost) === remoteHostname) {
      return login;
    }
  }
  return null;
}

// An SSH host alias such as `forge:owner/repo` names no real host; ssh -G
// prints the hostname the alias stands for, without connecting.
function resolveSshAlias(
  cwd: string,
  remoteUrl: string,
  alias: string,
): string {
  const r = spawnSync("ssh", ["-G", alias], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
  if (r.error || r.status !== 0) return remoteUrl;
  const m = /^hostname\s+(\S+)/m.exec(r.stdout ?? "");
  if (!m?.[1] || m[1] === alias) return remoteUrl;
  const path = remoteUrl.slice(remoteUrl.indexOf(":") + 1);
  return `ssh://${m[1]}/${path}`;
}

export function detectPrForge(
  repoDir: string,
): {
  kind: "gh" | "glab" | "tea" | "none";
  reason: string;
  teaLogin?: TeaLogin;
} {
  const repo = resolve(repoDir);
  const remote = runGit(repo, ["remote", "get-url", "origin"]);
  if (remote.status !== 0) {
    return { kind: "none", reason: "no origin remote" };
  }
  const remoteUrl = (remote.stdout ?? "").trim();
  const host = parseRemoteHost(remoteUrl);
  if (!host) {
    return { kind: "none", reason: "local or non-network origin remote" };
  }

  const named = host.split(":")[0] ?? host;
  const resolvedUrl = named.includes(".")
    ? remoteUrl
    : resolveSshAlias(repo, remoteUrl, named);
  const resolvedHost = parseRemoteHost(resolvedUrl) ?? host;
  const hostname = resolvedHost.split(":")[0] ?? resolvedHost;
  if (hostname === "github.com" || hostname.endsWith(".github.com")) {
    return { kind: "gh", reason: `GitHub remote (${hostname})` };
  }
  if (hostname === "gitlab.com" || hostname.startsWith("gitlab.")) {
    return { kind: "glab", reason: `GitLab remote (${hostname})` };
  }
  const teaLogin = findMatchingTeaLogin(repo, resolvedUrl);
  if (teaLogin) {
    return {
      kind: "tea",
      reason: `Gitea login matches remote (${host})`,
      teaLogin,
    };
  }
  if (hostname.includes("gitea") || hostname.includes("forgejo")) {
    return { kind: "tea", reason: `Gitea/Forgejo remote (${hostname})` };
  }
  return { kind: "none", reason: `unrecognized forge host (${host})` };
}

function readRepoAgentsMd(repo: string): string | null {
  const agentsPath = join(repo, "AGENTS.md");
  if (!existsSync(agentsPath)) return null;
  try {
    const realRepo = realpathSync(repo);
    const lstat = lstatSync(agentsPath);
    if (lstat.isSymbolicLink()) {
      const realAgents = realpathSync(agentsPath);
      if (
        realAgents !== realRepo &&
        !realAgents.startsWith(
          realRepo.endsWith(sep) ? realRepo : realRepo + sep,
        )
      ) {
        return null;
      }
    }
    const realAgents = realpathSync(agentsPath);
    if (
      realAgents !== realRepo &&
      !realAgents.startsWith(realRepo.endsWith(sep) ? realRepo : realRepo + sep)
    ) {
      return null;
    }
    if (!statSync(realAgents).isFile()) return null;
    return readFileSync(realAgents, "utf8");
  } catch {
    return null;
  }
}

export function detectTracker(opts: {
  repoDir: string;
  ticket?: string;
}): { kind: ForgeKind; reason: string; teaLogin?: TeaLogin } {
  const repo = resolve(opts.repoDir);
  const agents = readRepoAgentsMd(repo);
  if (agents !== null) {
    for (
      const m of agents.matchAll(
        /^[ \t]*(?:[-*][ \t]*)?tracker[ \t]*:[ \t]*(.+)$/gim,
      )
    ) {
      const val = (m[1] ?? "").trim();
      if (/^none\b/i.test(val)) {
        return { kind: "none", reason: "AGENTS.md declares no tracker" };
      }
      if (
        /^(?:plane|jira|linear|youtrack|shortcut|asana|clickup|redmine|external)\b/i
          .test(val)
      ) {
        return {
          kind: "external",
          reason: "AGENTS.md declares standalone tracker",
        };
      }
    }
  }

  if (opts.ticket && !isForgeIssueRef(opts.ticket)) {
    return {
      kind: "external",
      reason: `non-forge ticket key ${opts.ticket}`,
    };
  }

  return detectPrForge(repo);
}

type BranchCommit = { sha: string; subject: string; body: string };

function readBranchCommits(
  repo: string,
  base: string,
  head: string,
): BranchCommit[] {
  const recSep = "\x1e";
  const fieldSep = "\x1f";
  const r = runGit(repo, [
    "log",
    "--reverse",
    `--format=${recSep}%H${fieldSep}%s${fieldSep}%b`,
    "--end-of-options",
    `${base}..${head}`,
  ]);
  if (r.status !== 0) return [];
  const commits: BranchCommit[] = [];
  for (const rec of (r.stdout ?? "").split(recSep)) {
    if (!rec.trim()) continue;
    const [sha = "", subject = "", ...bodyParts] = rec.split(fieldSep);
    commits.push({
      sha: sha.trim(),
      subject: subject.trim(),
      body: bodyParts.join(fieldSep),
    });
  }
  return commits;
}

function parseTicketTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const m of text.matchAll(/^[ \t]*Ticket:[ \t]*(.+)$/gim)) {
    for (const part of (m[1] ?? "").split(/[\s,]+/)) {
      const t = part.replace(/^[([{"']+|[)\]}"'.;:]+$/g, "").trim();
      if (t && !/^[0-9a-f]{7,40}$/i.test(t) && ANY_TICKET_RE.test(t)) {
        tokens.push(t);
      }
    }
  }
  return tokens;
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

export function discoverTicketsFromCommits(opts: {
  repoDir: string;
  base: string;
  head?: string;
}): string[] {
  return discoverBranchTicketSets(opts).completed;
}

type IssueInfo = {
  state: string;
  assignees: string[];
};

function parseAssignees(raw: unknown): string[] {
  if (!raw) return [];
  if (typeof raw === "string") {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === "object") {
        const obj = item as {
          login?: unknown;
          username?: unknown;
          name?: unknown;
        };
        const name = typeof obj.login === "string"
          ? obj.login
          : typeof obj.username === "string"
          ? obj.username
          : typeof obj.name === "string"
          ? obj.name
          : "";
        if (name.trim()) out.push(name.trim());
      }
    }
    return out;
  }
  return [];
}

function getTeaTokenUser(cwd: string, login?: TeaLogin): string {
  if (login?.user?.trim()) return login.user.trim();
  const who = runCli(cwd, "tea", ["whoami"]);
  if (!who.error && who.status === 0) {
    const line = (who.stdout ?? "").trim().split("\n")[0]?.trim() ?? "";
    const m = /([A-Za-z0-9_.-]+)$/.exec(line);
    if (m?.[1]) return m[1];
  }
  return "";
}

function getGlabTokenUser(cwd: string): string {
  const r = runCli(cwd, "glab", ["api", "user"]);
  if (r.error || r.status !== 0) return "";
  try {
    const parsed = JSON.parse((r.stdout ?? "").trim()) as {
      username?: string;
    };
    return parsed.username?.trim() ?? "";
  } catch {
    return "";
  }
}

function forgeRepoArgs(
  kind: "gh" | "glab" | "tea",
  repoSlug?: string,
): string[] {
  if (!repoSlug) return [];
  return kind === "tea" ? ["--repo", repoSlug] : ["-R", repoSlug];
}

function parseIssueJson(
  stdout: string,
  label: string,
): { ok: true; info: IssueInfo } | { ok: false; error: string } {
  const rawText = stdout.trim();
  if (!rawText) {
    return { ok: false, error: `${label} returned empty output` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: `${label} returned invalid JSON` };
  }
  const obj = (Array.isArray(parsed) ? parsed[0] : parsed) as
    | {
      state?: unknown;
      assignees?: unknown;
    }
    | null
    | undefined;
  if (
    !obj || typeof obj !== "object" || typeof obj.state !== "string" ||
    !obj.state.trim()
  ) {
    return { ok: false, error: `${label} returned no state` };
  }
  return {
    ok: true,
    info: {
      state: obj.state,
      assignees: parseAssignees(obj.assignees),
    },
  };
}

function viewIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  ref: IssueRef,
): { ok: true; info: IssueInfo } | { ok: false; error: string } {
  const repoArgs = forgeRepoArgs(kind, ref.repoSlug);
  if (kind === "gh") {
    const r = runCli(cwd, "gh", [
      "issue",
      "view",
      ref.issueId,
      ...repoArgs,
      "--json",
      "state,assignees",
    ]);
    if (r.error || r.status !== 0) {
      return {
        ok: false,
        error: r.error?.message || r.stderr.trim() || r.stdout.trim() ||
          "gh issue view failed",
      };
    }
    return parseIssueJson(r.stdout ?? "", "gh issue view");
  }
  if (kind === "glab") {
    const r = runCli(cwd, "glab", [
      "issue",
      "view",
      ref.issueId,
      ...repoArgs,
      "--output",
      "json",
    ]);
    if (r.error || r.status !== 0) {
      return {
        ok: false,
        error: r.error?.message || r.stderr.trim() || r.stdout.trim() ||
          "glab issue view failed",
      };
    }
    return parseIssueJson(r.stdout ?? "", "glab issue view");
  }
  const r = runCli(cwd, "tea", [
    "issues",
    ref.issueId,
    ...repoArgs,
    "--output",
    "json",
    "--fields",
    "index,state,assignees",
  ]);
  if (r.error || r.status !== 0) {
    return {
      ok: false,
      error: r.error?.message || r.stderr.trim() || r.stdout.trim() ||
        "tea issues failed",
    };
  }
  return parseIssueJson(r.stdout ?? "", "tea issues");
}

function claimIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  ref: IssueRef,
  teaLogin?: TeaLogin,
): string | null {
  const repoArgs = forgeRepoArgs(kind, ref.repoSlug);
  if (kind === "gh") {
    const r = runCli(cwd, "gh", [
      "issue",
      "edit",
      ref.issueId,
      ...repoArgs,
      "--add-assignee",
      "@me",
    ]);
    if (r.error || r.status !== 0) {
      return r.error?.message || r.stderr.trim() || r.stdout.trim() ||
        "gh issue edit failed";
    }
    return null;
  }
  if (kind === "glab") {
    const user = getGlabTokenUser(cwd);
    if (!user) return "could not determine glab token user";
    const r = runCli(cwd, "glab", [
      "issue",
      "update",
      ref.issueId,
      ...repoArgs,
      "--assignee",
      user,
    ]);
    if (r.error || r.status !== 0) {
      return r.error?.message || r.stderr.trim() || r.stdout.trim() ||
        "glab issue update failed";
    }
    return null;
  }
  const user = getTeaTokenUser(cwd, teaLogin);
  if (!user) return "could not determine tea token user";
  const r = runCli(cwd, "tea", [
    "issues",
    "edit",
    ref.issueId,
    ...repoArgs,
    "--add-assignees",
    user,
  ]);
  if (r.error || r.status !== 0) {
    return r.error?.message || r.stderr.trim() || r.stdout.trim() ||
      "tea issues edit failed";
  }
  return null;
}

function closeIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  ref: IssueRef,
): string | null {
  const repoArgs = forgeRepoArgs(kind, ref.repoSlug);
  const args = kind === "tea"
    ? ["issues", "close", ref.issueId, ...repoArgs]
    : ["issue", "close", ref.issueId, ...repoArgs];
  const r = runCli(cwd, kind, args);
  if (r.error || r.status !== 0) {
    return r.error?.message || r.stderr.trim() || r.stdout.trim() ||
      `${kind} close failed`;
  }
  return null;
}

function commentIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  ref: IssueRef,
  text: string,
): string | null {
  const repoArgs = forgeRepoArgs(kind, ref.repoSlug);
  const args = kind === "gh"
    ? ["issue", "comment", ref.issueId, ...repoArgs, "--body", text]
    : kind === "glab"
    ? ["issue", "note", ref.issueId, ...repoArgs, "--message", text]
    : ["comment", ref.issueId, ...repoArgs, "--description", text];
  const r = runCli(cwd, kind, args);
  if (r.error || r.status !== 0) {
    return r.error?.message || r.stderr.trim() || r.stdout.trim() ||
      `${kind} comment failed`;
  }
  return null;
}

export function syncTracker(opts: {
  repoDir: string;
  base?: string;
  head?: string;
  tickets?: string[];
  state?: StateBucket;
  claim?: boolean;
  comment?: string;
  close?: boolean;
  strict?: boolean;
}): { ok: boolean; kind: ForgeKind; warnings: string[]; updated: string[] } {
  const repo = resolve(opts.repoDir);
  const tickets = [
    ...(opts.tickets ?? []),
    ...(opts.base
      ? discoverTicketsFromCommits({
        repoDir: repo,
        base: opts.base,
        head: opts.head,
      })
      : []),
  ];
  const uniqueTickets = [
    ...new Set(tickets.map((t) => t.trim()).filter(Boolean)),
  ];
  if (uniqueTickets.length === 0) {
    return { ok: true, kind: "none", warnings: [], updated: [] };
  }

  const warnings: string[] = [];
  const updated: string[] = [];
  let lastKind: ForgeKind = "none";

  for (const ticket of uniqueTickets) {
    const detected = detectTracker({ repoDir: repo, ticket });
    lastKind = detected.kind;
    if (detected.kind === "none" || detected.kind === "external") {
      continue;
    }
    const ref = extractIssueRef(ticket);
    if (!ref) continue;

    const viewed = viewIssue(repo, detected.kind, ref);
    if (!viewed.ok) {
      const msg = `warning: tracker ${ticket} view failed: ${viewed.error}`;
      warnings.push(msg);
      if (opts.strict) {
        return { ok: false, kind: detected.kind, warnings, updated };
      }
      continue;
    }

    const { info } = viewed;
    const isClosed = stateBucket(info.state) === "done";

    if (opts.claim && !isClosed && info.assignees.length === 0) {
      const err = claimIssue(repo, detected.kind, ref, detected.teaLogin);
      if (err) {
        warnings.push(`warning: tracker ${ticket} claim failed: ${err}`);
        if (opts.strict) {
          return { ok: false, kind: detected.kind, warnings, updated };
        }
      } else {
        updated.push(`${ticket}:claimed`);
      }
    }

    if (
      opts.close &&
      opts.state === "done" &&
      shouldTransitionState(info.state, "done")
    ) {
      const err = closeIssue(repo, detected.kind, ref);
      if (err) {
        warnings.push(`warning: tracker ${ticket} close failed: ${err}`);
        if (opts.strict) {
          return { ok: false, kind: detected.kind, warnings, updated };
        }
      } else {
        updated.push(`${ticket}:closed`);
      }
    }

    if (opts.comment) {
      const err = commentIssue(repo, detected.kind, ref, opts.comment);
      if (err) {
        warnings.push(`warning: tracker ${ticket} comment failed: ${err}`);
        if (opts.strict) {
          return { ok: false, kind: detected.kind, warnings, updated };
        }
      } else {
        updated.push(`${ticket}:commented`);
      }
    }
  }

  return { ok: true, kind: lastKind, warnings, updated };
}

const VALID_STATES = new Set<StateBucket>([
  "todo",
  "in-progress",
  "in-review",
  "done",
]);

function parseArgs(rest: string[]): {
  values: Map<string, string[]>;
  flags: Set<string>;
} {
  const valueFlags = new Set([
    "--repo",
    "--ticket",
    "--state",
    "--base",
    "--head",
    "--comment",
  ]);
  const boolFlags = new Set(["--claim", "--close", "--strict"]);
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (valueFlags.has(arg)) {
      const val = rest[i + 1];
      if (val === undefined) throw new Error(`missing value for ${arg}`);
      const list = values.get(arg) ?? [];
      list.push(val);
      values.set(arg, list);
      i++;
    } else if (boolFlags.has(arg)) {
      flags.add(arg);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { values, flags };
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd !== "detect" && cmd !== "sync") {
    console.error(
      "usage: lib/run-ts lib/tracker.ts <detect|sync> [--repo <dir>] ...",
    );
    return 2;
  }
  const { values, flags } = parseArgs(rest);
  const take = (flag: string): string | undefined => values.get(flag)?.[0];
  const takeAll = (flag: string): string[] => values.get(flag) ?? [];
  const repoDir = take("--repo") ?? process.cwd();

  if (cmd === "detect") {
    const res = detectTracker({ repoDir, ticket: take("--ticket") });
    console.log(JSON.stringify({ kind: res.kind, reason: res.reason }));
    return 0;
  }

  const rawState = take("--state");
  if (rawState !== undefined && !VALID_STATES.has(rawState as StateBucket)) {
    console.error(
      `invalid --state "${rawState}" (expected todo|in-progress|in-review|done)`,
    );
    return 2;
  }
  const stateArg = rawState as StateBucket | undefined;
  const res = syncTracker({
    repoDir,
    base: take("--base"),
    head: take("--head"),
    tickets: takeAll("--ticket"),
    state: stateArg,
    claim: flags.has("--claim"),
    comment: take("--comment"),
    close: flags.has("--close"),
    strict: flags.has("--strict"),
  });
  for (const w of res.warnings) {
    console.error(w);
  }
  console.log(JSON.stringify(res));
  return res.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
