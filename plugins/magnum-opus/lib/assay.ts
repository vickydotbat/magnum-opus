// Deterministic helpers for the assay review skill (ADR-0002).
//   lib/run-ts lib/assay.ts prepare [--repo <dir>] [--base <ref>] [--lens] [--run-gates] [--timeout <ms>]
//   lib/run-ts lib/assay.ts scope [--repo <dir>] [--base <ref>]
//   lib/run-ts lib/assay.ts leads [--repo <dir>]
//   lib/run-ts lib/assay.ts gates [--repo <dir>] [--cmd <cmd>...] [--timeout <ms>]
//   lib/run-ts lib/assay.ts slice [--repo <dir>] [--base <ref>]
//   lib/run-ts lib/assay.ts test-audit [--repo <dir>] [--base <ref>]
//   lib/run-ts lib/assay.ts baseline [--repo <dir>] [--base <ref>] [--lens]
//   lib/run-ts lib/assay.ts verify-claims [--repo <dir>] [--claims <file> | --claims-json <json>] [--strict]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export type ScopeResult = {
  repo: string;
  base: string;
  branch: string;
  isDefaultBranch: boolean;
  dirty: boolean;
  empty: boolean;
  files: string[];
  addedLines: number;
  deletedLines: number;
  totalChangedLines: number;
  fastPath: boolean;
  causeCheckTrigger: boolean;
};

export type VerifiedCommand = {
  command: string;
  source: string;
  reason: string;
};

export type StaleLead = {
  lead: string;
  source: string;
  reason: string;
};

export type LeadsResult = {
  verifiedCommands: VerifiedCommand[];
  staleLeads: StaleLead[];
  commitConvention: string;
};

export type GateResult = {
  command: string;
  status: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  mutatedFiles: string[];
};

export type GatesRunResult = {
  ok: boolean;
  results: GateResult[];
};

export type CallerHit = {
  file: string;
  line: number;
  snippet: string;
};

export type SymbolCallers = {
  symbol: string;
  definedIn: string;
  callers: CallerHit[];
};

export type TestAuditFinding = {
  kind:
    | "deleted-assertion"
    | "skipped-test"
    | "weakened-assertion"
    | "diff-echo-test"
    | "layout-lock-test";
  file: string;
  line: number;
  snippet: string;
  message: string;
};

export type TestAuditResult = {
  ok: boolean;
  findings: TestAuditFinding[];
};

export type BaselineResult = {
  mode: "lens" | "fix";
  dirty: boolean;
  isDefaultBranch: boolean;
  redHead: boolean;
  reasons: string[];
};

export type ClaimInput = {
  file?: unknown;
  line?: unknown;
  severity?: unknown;
  message?: unknown;
  symbol?: unknown;
  repro?: unknown;
};

export type VerifyClaimsResult = {
  accepted: Array<Record<string, unknown>>;
  rejected: Array<{ claim: unknown; reason: string }>;
};

const GIT_ENV_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_EXEC_PATH",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

function cleanGitEnv(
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

function isEscapeRel(rel: string): boolean {
  return (
    rel === "" ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  );
}

function isInsideRepo(repoReal: string, candidatePath: string): boolean {
  try {
    const real = realpathSync(candidatePath);
    const rel = relative(repoReal, real);
    return !isEscapeRel(rel);
  } catch {
    return false;
  }
}

function runGit(cwd: string, args: string[]) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
  });
}

function gitStdout(cwd: string, args: string[]): string {
  const r = runGit(cwd, args);
  return r.status === 0 ? (r.stdout ?? "").trim() : "";
}

function refExists(cwd: string, ref: string): boolean {
  return runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]).status === 0;
}

export function resolveDefaultBase(
  repo: string,
  explicitBase?: string,
): string {
  if (explicitBase) return explicitBase;
  const sym = gitStdout(repo, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (sym) {
    const short = sym.replace(/^refs\/remotes\//, "");
    if (refExists(repo, short)) return short;
  }
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (refExists(repo, candidate)) return candidate;
  }
  return "HEAD";
}

function defaultBranchShortName(base: string): string {
  return base.replace(/^origin\//, "");
}

function statusEntries(repo: string): Array<{ status: string; path: string }> {
  const r = runGit(repo, ["status", "--porcelain", "-uall"]);
  const raw = r.status === 0 ? (r.stdout ?? "").replace(/\r?\n$/, "") : "";
  if (!raw) return [];
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => ({
      status: line.slice(0, 2),
      path: line.slice(3).trim().replace(/^.* -> /, ""),
    }));
}

function statusPaths(repo: string): string[] {
  return statusEntries(repo).map((e) => e.path);
}

const RISKY_PATH_RE =
  /(auth|security|crypto|permission|secret|token|hook|workflow|ci|migration|schema)/i;
const CAUSE_DIFF_RE =
  /^\+.*\b(catch\s*\(|fallback|workaround|retry|hack|TODO|FIXME|band-?aid)\b/i;

export function inspectScope(opts: {
  repoDir: string;
  base?: string;
}): ScopeResult {
  const repo = resolve(opts.repoDir);
  const base = resolveDefaultBase(repo, opts.base);
  const branch = gitStdout(repo, ["rev-parse", "--abbrev-ref", "HEAD"]) ||
    "HEAD";
  const isDefaultBranch = branch === defaultBranchShortName(base) ||
    branch === "HEAD";
  const dirtyPaths = statusPaths(repo);
  const dirty = dirtyPaths.length > 0;

  const diffRange = `${base}...HEAD`;
  const committedFilesRaw = refExists(repo, base)
    ? gitStdout(repo, ["diff", "--name-only", diffRange])
    : "";
  const fileSet = new Set<string>(
    committedFilesRaw.split("\n").filter(Boolean),
  );
  for (const p of dirtyPaths) fileSet.add(p);
  const files = [...fileSet].sort();

  const numstatRaw = refExists(repo, base)
    ? gitStdout(repo, ["diff", "--numstat", diffRange])
    : "";
  let addedLines = 0;
  let deletedLines = 0;
  for (const line of numstatRaw.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    const add = Number.parseInt(parts[0] ?? "0", 10);
    const del = Number.parseInt(parts[1] ?? "0", 10);
    if (!Number.isNaN(add)) addedLines += add;
    if (!Number.isNaN(del)) deletedLines += del;
  }
  if (dirty) {
    for (
      const args of [["diff", "--numstat"], ["diff", "--cached", "--numstat"]]
    ) {
      const wtNumstat = gitStdout(repo, args);
      for (const line of wtNumstat.split("\n").filter(Boolean)) {
        const parts = line.split("\t");
        const add = Number.parseInt(parts[0] ?? "0", 10);
        const del = Number.parseInt(parts[1] ?? "0", 10);
        if (!Number.isNaN(add)) addedLines += add;
        if (!Number.isNaN(del)) deletedLines += del;
      }
    }
  }

  const totalChangedLines = addedLines + deletedLines;
  const empty = files.length === 0 && !dirty;

  const diffText = [
    refExists(repo, base) ? gitStdout(repo, ["diff", "-U0", diffRange]) : "",
    gitStdout(repo, ["diff", "--cached", "-U0"]),
    gitStdout(repo, ["diff", "-U0"]),
  ].filter(Boolean).join("\n");
  const subjects = refExists(repo, base)
    ? gitStdout(repo, ["log", "--format=%s", `${base}..HEAD`])
    : "";
  const hasFixSubject = /^Fix:/m.test(subjects);
  const hasCauseDiff = diffText.split("\n").some((l) => CAUSE_DIFF_RE.test(l));
  const causeCheckTrigger = hasFixSubject || hasCauseDiff;
  const hasRiskyPath = files.some((f) => RISKY_PATH_RE.test(f));
  const fastPath = !empty &&
    totalChangedLines <= 50 &&
    files.length <= 2 &&
    !hasRiskyPath &&
    !causeCheckTrigger;

  return {
    repo,
    base,
    branch,
    isDefaultBranch,
    dirty,
    empty,
    files,
    addedLines,
    deletedLines,
    totalChangedLines,
    fastPath,
    causeCheckTrigger,
  };
}

function isExecutableOrScript(fullPath: string): boolean {
  if (!existsSync(fullPath)) return false;
  try {
    if (!statSync(fullPath).isFile()) return false;
    accessSync(fullPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const NON_GATE_LEAD_RE = /(?:^|\/)scripts\/eval(?:\s|$)/;

export function discoverLeads(repoDir: string): LeadsResult {
  const repo = resolve(repoDir);
  const verifiedCommands: VerifiedCommand[] = [];
  const staleLeads: StaleLead[] = [];
  const seenCmd = new Set<string>();
  const seenStale = new Set<string>();

  const addVerified = (command: string, source: string, reason: string) => {
    const norm = command.replace(/^\.\//, "");
    if (seenCmd.has(norm)) return;
    seenCmd.add(norm);
    verifiedCommands.push({ command: norm, source, reason });
  };
  const addStale = (lead: string, source: string, reason: string) => {
    if (seenStale.has(lead)) return;
    seenStale.add(lead);
    staleLeads.push({ lead, source, reason });
  };

  const SHELL_META_RE = /[;&|`$<>()\n\\]/;

  const repoReal = realpathSync(repo);

  // 1. Check doc files for script/command leads and verify against disk.
  const docFiles = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];
  for (const doc of docFiles) {
    const docPath = join(repo, doc);
    if (!existsSync(docPath) || !isInsideRepo(repoReal, docPath)) continue;
    const text = readFileSync(docPath, "utf8");
    const codeRe = /`([^`\n]+)`/g;
    for (const m of text.matchAll(codeRe)) {
      const token = (m[1] ?? "").trim();
      if (SHELL_META_RE.test(token)) continue;
      const scriptMatch = token.match(
        /^(?:\.\/)?(scripts\/[A-Za-z0-9._-]+)(?:\s|$)/,
      );
      if (scriptMatch) {
        const relScript = scriptMatch[1]!;
        if (NON_GATE_LEAD_RE.test(token)) continue;
        const scriptFull = join(repo, relScript);
        if (
          isInsideRepo(repoReal, scriptFull) &&
          isExecutableOrScript(scriptFull)
        ) {
          addVerified(token, doc, `${relScript} is executable on disk`);
        } else if (!existsSync(scriptFull)) {
          addStale(token, doc, `${relScript} does not exist on disk`);
        }
      }
    }
  }

  // 2. Direct repo conventions (only if they actually exist).
  for (const rel of ["scripts/check", "scripts/test"]) {
    const full = join(repo, rel);
    if (isInsideRepo(repoReal, full) && isExecutableOrScript(full)) {
      addVerified(rel, rel, `${rel} exists on disk`);
    }
  }

  const pkgPath = join(repo, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      for (const name of ["check", "test", "lint", "typecheck"]) {
        if (pkg.scripts && typeof pkg.scripts[name] === "string") {
          addVerified(
            `npm run ${name}`,
            "package.json",
            `scripts.${name} defined`,
          );
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const denoPath = join(repo, "deno.json");
  if (existsSync(denoPath)) {
    try {
      const deno = JSON.parse(readFileSync(denoPath, "utf8")) as {
        tasks?: Record<string, string>;
      };
      for (const name of ["check", "test", "lint"]) {
        if (deno.tasks && typeof deno.tasks[name] === "string") {
          addVerified(
            `deno task ${name}`,
            "deno.json",
            `tasks.${name} defined`,
          );
        }
      }
    } catch {
      // Ignore malformed deno.json
    }
  }

  // 3. Commit convention discovery
  let commitConvention = "plain";
  const base = resolveDefaultBase(repo);
  const subjects = refExists(repo, base)
    ? gitStdout(repo, ["log", "--reverse", "--format=%s", `${base}..HEAD`])
    : "";
  if (/^Plan:/m.test(subjects)) {
    commitConvention = "magnum-opus-plan-branch";
  } else if (existsSync(join(repo, "AGENTS.md"))) {
    const agentsText = readFileSync(join(repo, "AGENTS.md"), "utf8");
    if (/Fix:/i.test(agentsText)) {
      commitConvention = "fix-prefix";
    }
  }

  return { verifiedCommands, staleLeads, commitConvention };
}

function snapshotDirtyHashes(repo: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const { status, path: rel } of statusEntries(repo)) {
    const full = join(repo, rel);
    try {
      const h = createHash("sha256").update(readFileSync(full)).digest("hex");
      map.set(rel, `${status}:${h}`);
    } catch {
      map.set(rel, `${status}:missing`);
    }
  }
  return map;
}

export function runGates(opts: {
  repoDir: string;
  commands: string[];
  timeoutMs?: number;
}): GatesRunResult {
  const repo = resolve(opts.repoDir);
  const timeout = opts.timeoutMs ?? 300_000;
  const results: GateResult[] = [];
  let ok = true;

  for (const command of opts.commands) {
    const before = snapshotDirtyHashes(repo);
    const started = Date.now();
    const r = spawnSync("sh", ["-c", command], {
      cwd: repo,
      encoding: "utf8",
      timeout,
      env: { ...cleanGitEnv(), CI: "1" },
    });
    const durationMs = Date.now() - started;
    const after = snapshotDirtyHashes(repo);
    const mutatedFiles = [...new Set([...before.keys(), ...after.keys()])]
      .filter((p) => before.get(p) !== after.get(p))
      .sort();
    const timedOut = r.signal === "SIGTERM" || r.error?.name === "Error";
    const status = r.status ?? 1;
    if (status !== 0 || mutatedFiles.length > 0 || timedOut) {
      ok = false;
    }
    results.push({
      command,
      status,
      timedOut: Boolean(timedOut && r.status === null),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      durationMs,
      mutatedFiles,
    });
  }

  return { ok, results };
}

const DEF_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  /^\s*(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/,
];

const SKIP_DIRS = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  "dist",
  "build",
  "target",
]);

function walkRepoFiles(dir: string, rootDir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push(relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
}

function matchDefSymbol(line: string): string | undefined {
  for (const re of DEF_PATTERNS) {
    const m = line.match(re);
    if (m && m[1] && m[1].length >= 3) return m[1];
  }
  return undefined;
}

function findEnclosingSymbol(
  fileLines: string[],
  zeroBasedLine: number,
): string | undefined {
  for (let i = Math.min(zeroBasedLine, fileLines.length - 1); i >= 0; i--) {
    const sym = matchDefSymbol(fileLines[i] ?? "");
    if (sym) return sym;
  }
  return undefined;
}

export function sliceCallers(opts: {
  repoDir: string;
  base?: string;
}): { callers: SymbolCallers[] } {
  const repo = resolve(opts.repoDir);
  const repoReal = realpathSync(repo);
  const base = resolveDefaultBase(repo, opts.base);
  const diff = refExists(repo, base)
    ? gitStdout(repo, ["diff", "-U0", `${base}...HEAD`])
    : "";
  const stagedDiff = gitStdout(repo, ["diff", "--cached", "-U0"]);
  const wtDiff = gitStdout(repo, ["diff", "-U0"]);
  const combinedDiff = [diff, stagedDiff, wtDiff].filter(Boolean).join("\n");

  const symbols = new Map<string, { symbol: string; definedIn: string }>();
  const addSym = (sym: string, file: string) => {
    const key = `${file}::${sym}`;
    if (!symbols.has(key)) symbols.set(key, { symbol: sym, definedIn: file });
  };
  const fileCache = new Map<string, string[]>();
  const getFileLines = (rel: string): string[] => {
    if (fileCache.has(rel)) return fileCache.get(rel)!;
    try {
      const full = join(repo, rel);
      if (!isInsideRepo(repoReal, full)) {
        fileCache.set(rel, []);
        return [];
      }
      const lines = readFileSync(full, "utf8").split("\n");
      fileCache.set(rel, lines);
      return lines;
    } catch {
      fileCache.set(rel, []);
      return [];
    }
  };

  let currentFile = "";
  for (const line of combinedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentFile = "";
      continue;
    }
    if (line.startsWith("+++ ")) {
      currentFile = line === "+++ /dev/null"
        ? ""
        : line.replace(/^\+\+\+ [a-z]\//, "").trim();
      continue;
    }
    if (!currentFile || TEST_FILE_RE.test(currentFile)) continue;
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      const startLine = Number.parseInt(hunk[1] ?? "1", 10);
      const count = Number.parseInt(hunk[2] ?? "1", 10);
      const lines = getFileLines(currentFile);
      const sym = findEnclosingSymbol(lines, Math.max(0, startLine - 1));
      if (sym) addSym(sym, currentFile);
      for (
        let idx = startLine - 1;
        idx < startLine - 1 + Math.max(1, count);
        idx++
      ) {
        const s = matchDefSymbol(lines[idx] ?? "");
        if (s) addSym(s, currentFile);
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const s = matchDefSymbol(line.slice(1));
      if (s) addSym(s, currentFile);
    }
  }

  if (symbols.size === 0) return { callers: [] };

  const allFiles: string[] = [];
  walkRepoFiles(repo, repo, allFiles);
  // Prioritize non-test callers so production references are never crowded out.
  allFiles.sort((a, b) =>
    Number(TEST_FILE_RE.test(a)) - Number(TEST_FILE_RE.test(b))
  );

  const MAX_CALLERS_PER_SYMBOL = 15;
  const callers: SymbolCallers[] = [];
  for (const { symbol, definedIn } of symbols.values()) {
    const wordRe = new RegExp(`\\b${symbol}\\b`);
    const hits: CallerHit[] = [];
    for (const file of allFiles) {
      if (hits.length >= MAX_CALLERS_PER_SYMBOL) break;
      if (file === definedIn) continue;
      let content = "";
      try {
        content = readFileSync(join(repo, file), "utf8");
      } catch {
        continue;
      }
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (hits.length >= MAX_CALLERS_PER_SYMBOL) break;
        const text = lines[i] ?? "";
        if (wordRe.test(text)) {
          hits.push({
            file,
            line: i + 1,
            snippet: text.trim().slice(0, 160),
          });
        }
      }
    }
    callers.push({ symbol, definedIn, callers: hits });
  }

  return { callers };
}

const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|spec)\/|(?:\.test\.|\.spec\.|_test\.|test_[^/]+\.py)/i;
const ASSERTION_RE =
  /\b(?:assert(?:\.\w+)?|expect\s*\(|should\.|t\.(?:Error|Fatal|Equal|Helper)|assertEqual|assert_eq!|assert!)/;
const SKIP_TEST_RE =
  /\b(?:it\.skip|test\.skip|describe\.skip|xit|xtest|t\.Skip)\s*\(|@pytest\.mark\.skip|#\[ignore\]/;
const EXISTENCE_CHECK_RE =
  /(?:\b(?:existsSync|accessSync|statSync|lstatSync|os\.Stat|os\.Lstat|os\.IsNotExist|os\.path\.exists|os\.path\.isfile|os\.path\.isdir)\s*\(|\.exists\s*\(\s*\)|(?:^|\s)(?:test|\[{1,2})\s+(?:!\s+)?-[efd]\s)/;

// An added line asserting a literal repo path is absent: the path is bare or
// joined to a repo-root name, so paths under a temp or fixture variable pass.
const ROOT_NAME = String
  .raw`(?:root|repoRoot|repo|repoDir|cwd|wd|__dirname|ROOT)`;
const REPO_PATH_RE = new RegExp(
  String
    .raw`(?:\bJoin\(\s*${ROOT_NAME}\s*,\s*|\b(?:join|resolve)\(\s*${ROOT_NAME}\s*,\s*|[(\[\s]|^)["'\`]([^"'\`\s]+)["'\`]`,
);
const ABSENCE_RE =
  /!\s*os\.IsNotExist|\bassert\s+not\b|\bnot\s+(?:os\.path\.\w+|Path)\b|toBe\(\s*false\s*\)|,\s*false\s*\)|\.toBeFalsy\(|assertFalse\s*\(|(?:^|\s)(?:test|\[{1,2})\s+!\s+-[efd]\s/;
const STAT_RE = /\bos\.(?:Stat|Lstat)\s*\(/;
const ADR_CITE_RE = /\bADR[- ]?(\d{1,4})\b/i;

// A path the base's history never held is no layout choice to lock in.
function everTracked(repo: string, rev: string, path: string): boolean {
  const r = spawnSync("git", ["log", "-1", "--format=%H", rev, "--", path], {
    cwd: repo,
    encoding: "utf8",
  });
  return r.status === 0 && r.stdout.trim() !== "";
}

function adrExists(repo: string, num: string): boolean {
  const dir = join(repo, "docs", "adr");
  if (!existsSync(dir)) return false;
  const padded = num.padStart(4, "0");
  return readdirSync(dir).some((f) =>
    f.startsWith(padded) || f.startsWith(`${num}-`)
  );
}

export function auditTests(opts: {
  repoDir: string;
  base?: string;
}): TestAuditResult {
  const repo = resolve(opts.repoDir);
  const base = resolveDefaultBase(repo, opts.base);
  const mergeBase = refExists(repo, base)
    ? gitStdout(repo, ["merge-base", base, "HEAD"])
    : "";
  const combined = mergeBase ? gitStdout(repo, ["diff", "-U0", mergeBase]) : [
    gitStdout(repo, ["diff", "--cached", "-U0"]),
    gitStdout(repo, ["diff", "-U0"]),
  ].filter(Boolean).join("\n");
  const deletedRaw = mergeBase
    ? gitStdout(repo, ["diff", "--name-only", "--diff-filter=D", mergeBase])
    : [
      gitStdout(repo, ["diff", "--cached", "--name-only", "--diff-filter=D"]),
      gitStdout(repo, ["diff", "--name-only", "--diff-filter=D"]),
    ].filter(Boolean).join("\n");
  const deletedPathMatchers = [
    ...new Set(
      deletedRaw.split("\n").map((s) => s.trim()).filter(Boolean),
    ),
  ].map((p) => ({
    path: p,
    re: new RegExp(
      `(?:^|["'\`\\s(])${
        p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      }(?:["'\`\\s),]|$)`,
    ),
  }));

  const findings: TestAuditFinding[] = [];
  let currentFile = "";
  let oldFile = "";
  let newLine = 0;
  let removedAssertionsInFile = 0;
  let addedAssertionsInFile = 0;
  const pendingRemoved: Array<{ file: string; line: number; snippet: string }> =
    [];
  const recentAdded: string[] = [];

  const flushFile = () => {
    if (removedAssertionsInFile > addedAssertionsInFile) {
      for (const rem of pendingRemoved) {
        findings.push({
          kind: "deleted-assertion",
          file: rem.file,
          line: rem.line,
          snippet: rem.snippet,
          message: `Assertion removed without replacement in ${rem.file}`,
        });
      }
    }
    removedAssertionsInFile = 0;
    addedAssertionsInFile = 0;
    pendingRemoved.length = 0;
  };

  for (const line of combined.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      recentAdded.length = 0;
      currentFile = "";
      oldFile = "";
      newLine = 0;
      continue;
    }
    if (line.startsWith("--- ")) {
      oldFile = line === "--- /dev/null"
        ? ""
        : line.replace(/^--- [a-z]\//, "").trim();
      continue;
    }
    if (line.startsWith("+++ ")) {
      currentFile = line === "+++ /dev/null"
        ? oldFile
        : line.replace(/^\+\+\+ [a-z]\//, "").trim();
      newLine = 0;
      continue;
    }
    if (!currentFile || !TEST_FILE_RE.test(currentFile)) continue;

    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number.parseInt(hunk[1] ?? "1", 10);
      continue;
    }

    if (line.startsWith("-") && !line.startsWith("---")) {
      const body = line.slice(1);
      if (ASSERTION_RE.test(body)) {
        removedAssertionsInFile++;
        pendingRemoved.push({
          file: currentFile,
          line: Math.max(1, newLine),
          snippet: body.trim().slice(0, 160),
        });
      }
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      const body = line.slice(1);
      if (ASSERTION_RE.test(body)) {
        addedAssertionsInFile++;
      }
      if (SKIP_TEST_RE.test(body)) {
        findings.push({
          kind: "skipped-test",
          file: currentFile,
          line: Math.max(1, newLine),
          snippet: body.trim().slice(0, 160),
          message: `Skipped test introduced at ${currentFile}:${
            Math.max(1, newLine)
          }`,
        });
      }
      if (/\|\|\s*true\b/.test(body)) {
        findings.push({
          kind: "weakened-assertion",
          file: currentFile,
          line: Math.max(1, newLine),
          snippet: body.trim().slice(0, 160),
          message: `Weakened shell check (|| true) at ${currentFile}:${
            Math.max(1, newLine)
          }`,
        });
      }
      if (deletedPathMatchers.length > 0 && EXISTENCE_CHECK_RE.test(body)) {
        for (const m of deletedPathMatchers) {
          if (m.re.test(body)) {
            findings.push({
              kind: "diff-echo-test",
              file: currentFile,
              line: Math.max(1, newLine),
              snippet: body.trim().slice(0, 160),
              message:
                `Test checks existence of branch-deleted path '${m.path}' at ${currentFile}:${
                  Math.max(1, newLine)
                }`,
            });
            break;
          }
        }
      }
      if (ABSENCE_RE.test(body)) {
        const window = [...recentAdded.slice(-3), body];
        const statLine = STAT_RE.test(body)
          ? body
          : /os\.IsNotExist/.test(body)
          ? recentAdded.slice(-3).reverse().find((l) => STAT_RE.test(l)) ?? body
          : body;
        const joinedTo = statLine.match(
          /\b(?:Join|join|resolve)\(\s*([\w.]+)\s*,/,
        )?.[1];
        const m = joinedTo && !new RegExp(`^${ROOT_NAME}$`).test(joinedTo)
          ? null
          : statLine.match(REPO_PATH_RE);
        const repoPath = m?.[1] && everTracked(repo, mergeBase || "HEAD", m[1])
          ? m[1]
          : undefined;
        const cite = window.map((l) => l.match(ADR_CITE_RE)?.[1]).find(Boolean);
        const echoed = repoPath &&
          deletedPathMatchers.some((d) => d.re.test(statLine));
        if (repoPath && !echoed && !(cite && adrExists(repo, cite))) {
          findings.push({
            kind: "layout-lock-test",
            file: currentFile,
            line: Math.max(1, newLine),
            snippet: body.trim().slice(0, 160),
            message:
              `Test bans repo path '${repoPath}' with no cited ADR at ${currentFile}:${
                Math.max(1, newLine)
              }`,
          });
        }
      }
      recentAdded.push(body);
      newLine++;
    }
  }
  flushFile();

  return { ok: findings.length === 0, findings };
}

export function checkBaseline(opts: {
  repoDir: string;
  base?: string;
  lens?: boolean;
}): BaselineResult {
  const scope = inspectScope({ repoDir: opts.repoDir, base: opts.base });
  const headSubject = gitStdout(scope.repo, ["log", "-1", "--format=%s"]);
  const redHead = /^Red \d+ of \d+:/.test(headSubject);
  const reasons: string[] = [];
  if (opts.lens) reasons.push("explicit --lens flag");
  if (scope.isDefaultBranch) reasons.push("on default branch");
  if (scope.dirty) reasons.push("dirty working tree");
  if (redHead) reasons.push("HEAD is a Red commit");

  return {
    mode: reasons.length > 0 ? "lens" : "fix",
    dirty: scope.dirty,
    isDefaultBranch: scope.isDefaultBranch,
    redHead,
    reasons,
  };
}

export function verifyClaims(opts: {
  repoDir: string;
  claims: unknown[];
  runRepro?: boolean;
  timeoutMs?: number;
}): VerifyClaimsResult {
  const repo = resolve(opts.repoDir);
  const timeout = opts.timeoutMs ?? 30_000;
  const accepted: Array<Record<string, unknown>> = [];
  const rejected: Array<{ claim: unknown; reason: string }> = [];

  for (const raw of opts.claims) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      rejected.push({ claim: raw, reason: "claim must be an object" });
      continue;
    }
    const c = raw as ClaimInput;
    if (typeof c.file !== "string" || c.file.trim() === "") {
      rejected.push({ claim: raw, reason: "missing file" });
      continue;
    }
    if (
      typeof c.line !== "number" ||
      !Number.isInteger(c.line) ||
      c.line < 1
    ) {
      rejected.push({ claim: raw, reason: "missing or invalid line number" });
      continue;
    }
    const target = resolve(repo, c.file);
    const rel = relative(repo, target);
    if (isEscapeRel(rel)) {
      rejected.push({ claim: raw, reason: "file escapes repository" });
      continue;
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      rejected.push({ claim: raw, reason: `file does not exist: ${c.file}` });
      continue;
    }
    const repoReal = realpathSync(repo);
    if (!isInsideRepo(repoReal, target)) {
      rejected.push({ claim: raw, reason: "file escapes repository" });
      continue;
    }
    const lines = readFileSync(target, "utf8").split("\n");
    if (c.line > lines.length) {
      rejected.push({
        claim: raw,
        reason: `line ${c.line} out of range (1..${lines.length})`,
      });
      continue;
    }
    if (opts.runRepro) {
      if (typeof c.repro !== "string" || c.repro.trim() === "") {
        rejected.push({
          claim: raw,
          reason: "missing repro command under --run-repro",
        });
        continue;
      }
      const r = spawnSync("sh", ["-c", c.repro], {
        cwd: repo,
        encoding: "utf8",
        timeout,
        env: { ...cleanGitEnv(), CI: "1" },
      });
      if (r.status === null || r.status === 126 || r.status === 127) {
        rejected.push({
          claim: raw,
          reason:
            `repro command failed to execute (status ${r.status}): ${c.repro}`,
        });
        continue;
      }
      if (r.status === 0) {
        rejected.push({
          claim: raw,
          reason: `repro command exited 0 (did not reproduce): ${c.repro}`,
        });
        continue;
      }
    }
    accepted.push(raw as Record<string, unknown>);
  }

  return { accepted, rejected };
}

function getFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function getFlags(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      out.push(args[i + 1]!);
    }
  }
  return out;
}

if (
  (import.meta as { main?: boolean }).main === true ||
  resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)
) {
  const [sub, ...rest] = process.argv.slice(2);
  const repoDir = getFlag(rest, "--repo") ?? ".";
  const base = getFlag(rest, "--base");
  const lens = rest.includes("--lens");

  if (sub === "scope") {
    console.log(JSON.stringify(inspectScope({ repoDir, base }), null, 2));
  } else if (sub === "leads") {
    console.log(JSON.stringify(discoverLeads(repoDir), null, 2));
  } else if (sub === "gates") {
    const cmds = getFlags(rest, "--cmd");
    const timeoutRaw = getFlag(rest, "--timeout");
    const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
    const commands = cmds.length > 0
      ? cmds
      : discoverLeads(repoDir).verifiedCommands.map((c) => c.command);
    console.log(
      JSON.stringify(runGates({ repoDir, commands, timeoutMs }), null, 2),
    );
  } else if (sub === "slice") {
    console.log(JSON.stringify(sliceCallers({ repoDir, base }), null, 2));
  } else if (sub === "test-audit") {
    console.log(JSON.stringify(auditTests({ repoDir, base }), null, 2));
  } else if (sub === "baseline") {
    console.log(
      JSON.stringify(checkBaseline({ repoDir, base, lens }), null, 2),
    );
  } else if (sub === "verify-claims") {
    const claimsFile = getFlag(rest, "--claims");
    const claimsJson = getFlag(rest, "--claims-json");
    const strict = rest.includes("--strict");
    const runRepro = rest.includes("--run-repro");
    const timeoutRaw = getFlag(rest, "--timeout");
    const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
    const rawText = claimsFile
      ? readFileSync(claimsFile, "utf8")
      : (claimsJson ?? "[]");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      console.error(
        claimsFile
          ? `verify-claims: ${claimsFile} does not hold JSON claims.`
          : "verify-claims: --claims-json takes the claims as JSON text; for a file of claims, use --claims <file>.",
      );
      process.exit(2);
    }
    const claims = Array.isArray(parsed) ? parsed : [];
    const res = verifyClaims({ repoDir, claims, runRepro, timeoutMs });
    console.log(JSON.stringify(res, null, 2));
    if (strict && res.rejected.length > 0) process.exit(1);
  } else if (sub === "prepare") {
    const scope = inspectScope({ repoDir, base });
    const leads = discoverLeads(repoDir);
    const baseline = checkBaseline({ repoDir, base, lens });
    const { callers } = sliceCallers({ repoDir, base });
    const testAudit = auditTests({ repoDir, base });
    const out: Record<string, unknown> = {
      scope,
      leads,
      baseline,
      callers,
      testAudit,
    };
    if (rest.includes("--run-gates") && leads.verifiedCommands.length > 0) {
      const timeoutRaw = getFlag(rest, "--timeout");
      out.gates = runGates({
        repoDir,
        commands: leads.verifiedCommands.map((c) => c.command),
        timeoutMs: timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined,
      });
    }
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error(
      "Usage: assay.ts <prepare|scope|leads|gates|slice|test-audit|baseline|verify-claims> [options]",
    );
    process.exit(2);
  }
}
