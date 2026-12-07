// Forge-agnostic ticket lifecycle helper (ADR-0002).
//   lib/run-ts lib/tracker.ts detect [--repo <dir>] [--ticket <ticket>]
//   lib/run-ts lib/tracker.ts sync [--repo <dir>] [--base <base>] [--head <head>] [--ticket <t>]... [--state <todo|in-progress|in-review|done>] [--claim] [--comment <text>] [--close] [--strict]
//   lib/run-ts lib/tracker.ts verify-open [--repo <dir>] [--ticket <t>]...
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

export function isForgeIssueRef(ticket: string): boolean {
  return FORGE_ISSUE_RE.test(ticket.trim());
}

export function extractIssueNumber(ticket: string): string | null {
  const m = FORGE_ISSUE_RE.exec(ticket.trim());
  if (!m) return null;
  return m[1] ?? m[3] ?? null;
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
  const scp = /^[^@]+@([^:]+):.+$/.exec(raw);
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

function findMatchingTeaLogin(
  cwd: string,
  remoteUrl: string,
): TeaLogin | null {
  const remoteHost = parseRemoteHost(remoteUrl);
  if (!remoteHost) return null;
  for (const login of listTeaLogins(cwd)) {
    if (!login.url) continue;
    const loginHost = parseRemoteHost(login.url);
    if (loginHost && loginHost === remoteHost) {
      return login;
    }
  }
  return null;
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

  const hostname = host.split(":")[0] ?? host;
  if (hostname === "github.com" || hostname.endsWith(".github.com")) {
    return { kind: "gh", reason: `GitHub remote (${hostname})` };
  }
  if (hostname === "gitlab.com" || hostname.startsWith("gitlab.")) {
    return { kind: "glab", reason: `GitLab remote (${hostname})` };
  }
  const teaLogin = findMatchingTeaLogin(repo, remoteUrl);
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

export function detectTracker(opts: {
  repoDir: string;
  ticket?: string;
}): { kind: ForgeKind; reason: string; teaLogin?: TeaLogin } {
  const repo = resolve(opts.repoDir);
  const agentsPath = join(repo, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const agents = readFileSync(agentsPath, "utf8");
    if (
      /\b(plane|jira|linear|youtrack|shortcut|asana|clickup|redmine)\b/i.test(
        agents,
      )
    ) {
      return {
        kind: "external",
        reason: "AGENTS.md declares standalone tracker",
      };
    }
    if (/\b(?:no tracker|tracker:\s*none)\b/i.test(agents)) {
      return { kind: "none", reason: "AGENTS.md declares no tracker" };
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

export function discoverTicketsFromCommits(opts: {
  repoDir: string;
  base: string;
  head?: string;
}): string[] {
  const repo = resolve(opts.repoDir);
  const head = opts.head ?? "HEAD";
  const r = runGit(repo, [
    "log",
    "--reverse",
    "--format=%b",
    "--end-of-options",
    `${opts.base}..${head}`,
  ]);
  if (r.status !== 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of (r.stdout ?? "").matchAll(/^[ \t]*Ticket:[ \t]*(.+)$/gim)) {
    for (const part of (m[1] ?? "").split(/[\s,]+/)) {
      const t = part.replace(/^[([{"']+|[)\]}"'.;:]+$/g, "").trim();
      if (t && ANY_TICKET_RE.test(t) && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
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

function viewIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  issueId: string,
): { ok: true; info: IssueInfo } | { ok: false; error: string } {
  if (kind === "gh") {
    const r = runCli(cwd, "gh", [
      "issue",
      "view",
      issueId,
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
    const parsed = JSON.parse(r.stdout.trim()) as {
      state?: string;
      assignees?: unknown;
    };
    if (!parsed.state) {
      return { ok: false, error: "gh issue view returned no state" };
    }
    return {
      ok: true,
      info: {
        state: parsed.state,
        assignees: parseAssignees(parsed.assignees),
      },
    };
  }
  if (kind === "glab") {
    const r = runCli(cwd, "glab", [
      "issue",
      "view",
      issueId,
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
    const parsed = JSON.parse(r.stdout.trim()) as {
      state?: string;
      assignees?: unknown;
    };
    if (!parsed.state) {
      return { ok: false, error: "glab issue view returned no state" };
    }
    return {
      ok: true,
      info: {
        state: parsed.state,
        assignees: parseAssignees(parsed.assignees),
      },
    };
  }
  const r = runCli(cwd, "tea", [
    "issues",
    issueId,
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
  const raw = JSON.parse(r.stdout.trim()) as unknown;
  const obj = (Array.isArray(raw) ? raw[0] : raw) as {
    state?: string;
    assignees?: unknown;
  } | undefined;
  if (!obj?.state) {
    return { ok: false, error: "tea issues returned no state" };
  }
  return {
    ok: true,
    info: {
      state: obj.state,
      assignees: parseAssignees(obj.assignees),
    },
  };
}

function claimIssue(
  cwd: string,
  kind: "gh" | "glab" | "tea",
  issueId: string,
  teaLogin?: TeaLogin,
): string | null {
  if (kind === "gh") {
    const r = runCli(cwd, "gh", [
      "issue",
      "edit",
      issueId,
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
      issueId,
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
    issueId,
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
  issueId: string,
): string | null {
  const args = kind === "tea"
    ? ["issues", "close", issueId]
    : ["issue", "close", issueId];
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
  issueId: string,
  text: string,
): string | null {
  const args = kind === "gh"
    ? ["issue", "comment", issueId, "--body", text]
    : kind === "glab"
    ? ["issue", "note", issueId, "--message", text]
    : ["comment", issueId, text];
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
    const issueId = extractIssueNumber(ticket);
    if (!issueId) continue;

    const viewed = viewIssue(repo, detected.kind, issueId);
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
      const err = claimIssue(repo, detected.kind, issueId, detected.teaLogin);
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
      const err = closeIssue(repo, detected.kind, issueId);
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
      const err = commentIssue(repo, detected.kind, issueId, opts.comment);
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

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const take = (flag: string): string | undefined => {
    const idx = rest.indexOf(flag);
    if (idx === -1) return undefined;
    const val = rest[idx + 1];
    if (val === undefined) throw new Error(`missing value for ${flag}`);
    return val;
  };
  const takeAll = (flag: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === flag) {
        const val = rest[i + 1];
        if (val === undefined) throw new Error(`missing value for ${flag}`);
        out.push(val);
      }
    }
    return out;
  };
  const hasFlag = (flag: string): boolean => rest.includes(flag);
  const repoDir = take("--repo") ?? process.cwd();

  if (cmd === "detect") {
    const res = detectTracker({ repoDir, ticket: take("--ticket") });
    console.log(JSON.stringify({ kind: res.kind, reason: res.reason }));
    return 0;
  }

  if (cmd === "sync") {
    const stateArg = take("--state") as StateBucket | undefined;
    const res = syncTracker({
      repoDir,
      base: take("--base"),
      head: take("--head"),
      tickets: takeAll("--ticket"),
      state: stateArg,
      claim: hasFlag("--claim"),
      comment: take("--comment"),
      close: hasFlag("--close"),
      strict: hasFlag("--strict"),
    });
    for (const w of res.warnings) {
      console.error(w);
    }
    console.log(JSON.stringify(res));
    return res.ok ? 0 : 1;
  }

  console.error(
    "usage: lib/run-ts lib/tracker.ts <detect|sync> [--repo <dir>] ...",
  );
  return 2;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
