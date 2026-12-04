// Guard for worktrunk (`wt`) commands across coding agents:
// - Slice 1: guards `wt switch` so created worktrees stay strictly inside
//   <realTop>/.worktrees/ (never nesting inside another worktree), persists
//   canonicalized lastMade only when the whole command passes, and fails closed
//   on unreadable config, env drift, timeouts, or absent `wt`.
// - Slice 2: allowlists read-only `wt` commands and refuses mutators, `wt hook`,
//   `wt switch -x`, `wt config state`, unknown aliases, `git wt`, and
//   main-checkout-targeted `wt step` / `wt config create --project`.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import process from "node:process";
import {
  branchNamed,
  type Decision,
  gitCall,
  skipWrappers,
  type Word,
} from "./main-checkout.ts";
import { guardOff } from "./opt-out.ts";
import { listWorktrees, quote, type Worktree } from "./worktrees.ts";
import { place } from "./write-guard.ts";

const PASS: Decision = { kind: "pass" };
const FOLDER = ".worktrees";
const WT_EVAL_CAP_MS = 2500;

export type WtExecContext = {
  pendingMade: string[];
  baseEnv?: Record<string, string | undefined>;
  wtEnvDrifted: boolean;
};

export type WrapperEnv = {
  env: Record<string, string | undefined>;
  dir: string;
  known: boolean;
  envFailed: boolean;
};

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const isWtEnvVar = (name: string): boolean =>
  /^WORKTRUNK_/.test(name) ||
  name === "XDG_CONFIG_HOME" ||
  name === "XDG_CONFIG_DIRS" ||
  name === "HOME" ||
  name === "PATH";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

// POSIX component-by-component canonicalizer resolving symlinks BEFORE `..`,
// handling non-existent trailing segments and broken symlinks.
function canonicalizeOne(raw: string): string | null {
  const parts = raw.split("/").filter((s) => s !== "" && s !== ".");
  const stack: string[] = [];
  let hops = 0;
  while (parts.length > 0) {
    const seg = parts.shift() as string;
    if (seg === "..") {
      stack.pop();
      continue;
    }
    const next = "/" + [...stack, seg].join("/");
    let isLink = false;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (isLink) {
      if (++hops > 64) return null;
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        return null;
      }
      const tParts = target.split("/").filter((s) => s !== "" && s !== ".");
      if (isAbsolute(target)) stack.length = 0;
      parts.unshift(...tParts);
    } else {
      stack.push(seg);
    }
  }
  return "/" + stack.join("/");
}

export function canonicalizePath(
  rawPath: string,
  baseDir: string,
): string | null {
  if (!rawPath) return null;
  if (isAbsolute(rawPath)) return canonicalizeOne(rawPath);
  const base = canonicalizeOne(resolve(baseDir));
  if (!base) return null;
  return canonicalizeOne(base === "/" ? `/${rawPath}` : `${base}/${rawPath}`);
}

const inside = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

// Walks prefix assignments and wrappers (`env`, `rtk`, `nice`, `timeout`, ...)
// up to cmdIdx, tracking effective env, cwd, and expanding-env failure.
export function extractWrapperEnv(
  words: Word[],
  cmdIdx: number,
  dir: string,
  known: boolean,
  baseEnv?: Record<string, string | undefined>,
): WrapperEnv {
  let env: Record<string, string | undefined> = { ...(baseEnv ?? process.env) };
  let curDir = dir;
  let curKnown = known;
  let envFailed = false;
  let i = 0;
  const applyAssign = (w: Word) => {
    const eq = w.text.indexOf("=");
    const key = w.text.slice(0, eq);
    const val = w.text.slice(eq + 1);
    if (w.expands) {
      if (isWtEnvVar(key)) envFailed = true;
    } else {
      env[key] = val;
    }
  };
  while (i < cmdIdx) {
    while (i < cmdIdx && ENV_ASSIGN.test(words[i]?.text ?? "")) {
      applyAssign(words[i] as Word);
      i++;
    }
    if (i >= cmdIdx) break;
    const w = words[i]?.text ?? "";
    if (["command", "exec", "time", "nohup", "!", "builtin"].includes(w)) {
      i++;
      while (i < cmdIdx && (words[i]?.text ?? "").startsWith("-")) i++;
    } else if (w === "rtk") {
      i++;
      while (i < cmdIdx && (words[i]?.text ?? "").startsWith("-")) i++;
      const sub = words[i]?.text ?? "";
      if (["proxy", "err", "test", "summary", "run"].includes(sub)) {
        i++;
        if (sub === "run") {
          while (i < cmdIdx && (words[i]?.text ?? "").startsWith("-")) i++;
        }
      }
    } else if (w === "env") {
      i++;
      while (i < cmdIdx) {
        const aw = words[i] as Word;
        const a = aw.text;
        if (a === "--") {
          i++;
          break;
        }
        if (a === "-i" || a === "-" || a === "--ignore-environment") {
          env = {};
          i++;
        } else if (a === "-u" || a === "--unset") {
          const v = words[++i];
          if (!v || v.expands) envFailed = true;
          else delete env[v.text];
          i++;
        } else if (a.startsWith("--unset=")) {
          if (aw.expands) envFailed = true;
          else delete env[a.slice(8)];
          i++;
        } else if (a.startsWith("-u") && a.length > 2) {
          if (aw.expands) envFailed = true;
          else delete env[a.slice(2)];
          i++;
        } else if (a === "-C" || a === "--chdir") {
          const d = words[++i];
          if (!d || d.expands || (!curKnown && !isAbsolute(d.text))) {
            curKnown = false;
          } else {
            curDir = resolve(curDir, d.text);
            curKnown = true;
          }
          i++;
        } else if (a.startsWith("--chdir=")) {
          const d = a.slice(8);
          if (aw.expands || (!curKnown && !isAbsolute(d))) {
            curKnown = false;
          } else {
            curDir = resolve(curDir, d);
            curKnown = true;
          }
          i++;
        } else if (
          a === "-S" || a === "--split-string" || a.startsWith("-S") ||
          a.startsWith("--split-string=")
        ) {
          envFailed = true;
          i++;
        } else if (a.startsWith("-")) {
          i++;
        } else if (ENV_ASSIGN.test(a)) {
          applyAssign(aw);
          i++;
        } else {
          break;
        }
      }
    } else if (w === "nice") {
      i++;
      while (i < cmdIdx && (words[i]?.text ?? "").startsWith("-")) {
        if (["-n", "--adjustment"].includes(words[i]?.text ?? "")) i++;
        i++;
      }
    } else if (w === "timeout") {
      i++;
      while (i < cmdIdx && (words[i]?.text ?? "").startsWith("-")) {
        if (
          ["-s", "-k", "--signal", "--kill-after"].includes(
            words[i]?.text ?? "",
          )
        ) i++;
        i++;
      }
      i++;
    } else {
      break;
    }
  }
  return { env, dir: curDir, known: curKnown, envFailed };
}

type ParsedWt = {
  sub?: Word;
  sub2?: Word;
  cDirs: Word[];
  configs: Word[];
  configSets: Word[];
  hasHelp: boolean;
  hasVersion: boolean;
  hasClobber: boolean;
  hasDryRun: boolean;
  hasProject: boolean;
  create: boolean;
  hasExecute: boolean;
  force: boolean;
  forceDelete: boolean;
  pathOpt?: Word;
  baseOpt?: Word;
  branchOpt?: Word;
  toOpt?: Word;
  missingVal: boolean;
  positionals: Word[];
  afterDash: Word[];
};

const WT_SUBCOMMANDS_WITH_SUB2 = new Set(["step", "config", "hook"]);

function parseWtArgs(args: Word[]): ParsedWt {
  const out: ParsedWt = {
    cDirs: [],
    configs: [],
    configSets: [],
    hasHelp: false,
    hasVersion: false,
    hasClobber: false,
    hasDryRun: false,
    hasProject: false,
    create: false,
    hasExecute: false,
    force: false,
    forceDelete: false,
    missingVal: false,
    positionals: [],
    afterDash: [],
  };

  for (let i = 0; i < args.length; i++) {
    const w = args[i] as Word;
    const a = w.text;
    if (a === "--") {
      out.afterDash = args.slice(i + 1);
      break;
    }
    const isFlag = a.startsWith("-") && a !== "-";
    if (!isFlag) {
      if (!out.sub) {
        out.sub = w;
      } else if (
        WT_SUBCOMMANDS_WITH_SUB2.has(out.sub.text) && !out.sub.expands &&
        !out.sub2
      ) {
        out.sub2 = w;
      } else {
        out.positionals.push(w);
      }
      continue;
    }
    if (w.expands) {
      // Unresolved dynamic flag: fail closed via missingVal on switch/mutators.
      out.missingVal = true;
      continue;
    }
    if (a === "-h" || a === "--help") {
      out.hasHelp = true;
      continue;
    }
    if (!out.sub && (a === "-V" || a === "--version")) {
      out.hasVersion = true;
      continue;
    }
    if (a === "-v" || a === "--verbose" || a === "-y" || a === "--yes") {
      continue;
    }
    if (a === "-C") {
      const v = args[++i];
      if (!v) out.missingVal = true;
      else out.cDirs.push(v);
      continue;
    }
    if (a === "--config") {
      const v = args[++i];
      if (!v) out.missingVal = true;
      else out.configs.push(v);
      continue;
    }
    if (a.startsWith("--config=")) {
      out.configs.push({ ...w, text: a.slice(9) });
      continue;
    }
    if (a === "--config-set") {
      const v = args[++i];
      if (!v) out.missingVal = true;
      else out.configSets.push(v);
      continue;
    }
    if (a.startsWith("--config-set=")) {
      out.configSets.push({ ...w, text: a.slice(13) });
      continue;
    }

    const sub = out.sub?.text ?? "";
    const sub2 = out.sub2?.text ?? "";

    // Subcommand long options
    if (a === "--dry-run") {
      out.hasDryRun = true;
      continue;
    }
    if (a === "--project") {
      out.hasProject = true;
      continue;
    }
    if (a === "--clobber") {
      out.hasClobber = true;
      continue;
    }
    if (
      a === "--format" || a === "--stage" || a === "--from" ||
      a === "--min-age" || a === "--var" || a === "--output"
    ) {
      if (!args[++i]) out.missingVal = true;
      continue;
    }
    if (
      a.startsWith("--format=") || a.startsWith("--stage=") ||
      a.startsWith("--from=") || a.startsWith("--min-age=") ||
      a.startsWith("--var=") || a.startsWith("--output=")
    ) {
      continue;
    }
    if (sub === "switch") {
      if (a === "--create") {
        out.create = true;
        continue;
      }
      if (a === "--base") {
        const v = args[++i];
        if (!v) out.missingVal = true;
        else out.baseOpt = v;
        continue;
      }
      if (a.startsWith("--base=")) {
        out.baseOpt = { ...w, text: a.slice(7) };
        continue;
      }
      if (a === "--path") {
        const v = args[++i];
        if (!v) out.missingVal = true;
        else out.pathOpt = v;
        continue;
      }
      if (a.startsWith("--path=")) {
        out.pathOpt = { ...w, text: a.slice(7) };
        continue;
      }
      if (a === "--execute") {
        out.hasExecute = true;
        if (!args[++i]) out.missingVal = true;
        continue;
      }
      if (a.startsWith("--execute=")) {
        out.hasExecute = true;
        continue;
      }
    }
    if (sub === "remove") {
      if (a === "--force") {
        out.force = true;
        continue;
      }
      if (a === "--force-delete") {
        out.forceDelete = true;
        continue;
      }
    }
    if (
      sub === "merge" ||
      (sub === "step" && (sub2 === "commit" || sub2 === "diff"))
    ) {
      if (a === "--branch") {
        const v = args[++i];
        if (!v) out.missingVal = true;
        else out.branchOpt = v;
        continue;
      }
      if (a.startsWith("--branch=")) {
        out.branchOpt = { ...w, text: a.slice(9) };
        continue;
      }
    }
    if (sub === "step" && sub2 === "copy-ignored") {
      if (a === "--to") {
        const v = args[++i];
        if (!v) out.missingVal = true;
        else out.toOpt = v;
        continue;
      }
      if (a.startsWith("--to=")) {
        out.toOpt = { ...w, text: a.slice(5) };
        continue;
      }
    }

    // Short flag clusters (e.g. -Cdir, -yv, -cb main, -cx cmd, -fD)
    if (!a.startsWith("--") && a.length >= 2) {
      for (let idx = 1; idx < a.length; idx++) {
        const ch = a[idx] as string;
        if (ch === "h") {
          out.hasHelp = true;
        } else if (ch === "V" && !out.sub) {
          out.hasVersion = true;
        } else if (ch === "C") {
          const rest = a.slice(idx + 1);
          if (rest) out.cDirs.push({ ...w, text: rest });
          else {
            const v = args[++i];
            if (!v) out.missingVal = true;
            else out.cDirs.push(v);
          }
          break;
        } else if (sub === "switch" && ch === "c") {
          out.create = true;
        } else if (sub === "switch" && ch === "b") {
          const rest = a.slice(idx + 1);
          if (rest) out.baseOpt = { ...w, text: rest };
          else {
            const v = args[++i];
            if (!v) out.missingVal = true;
            else out.baseOpt = v;
          }
          break;
        } else if (sub === "switch" && ch === "x") {
          out.hasExecute = true;
          if (idx + 1 >= a.length && !args[++i]) out.missingVal = true;
          break;
        } else if (sub === "remove" && ch === "f") {
          out.force = true;
        } else if (sub === "remove" && ch === "D") {
          out.forceDelete = true;
        } else if (
          (sub === "merge" ||
            (sub === "step" && (sub2 === "commit" || sub2 === "diff"))) &&
          ch === "b"
        ) {
          const rest = a.slice(idx + 1);
          if (rest) out.branchOpt = { ...w, text: rest };
          else {
            const v = args[++i];
            if (!v) out.missingVal = true;
            else out.branchOpt = v;
          }
          break;
        }
      }
    }
  }
  return out;
}

type RepoInfo =
  | { kind: "none" }
  | { kind: "bare" }
  | { kind: "opt-out" }
  | { kind: "guarded"; trees: Worktree[]; main: Worktree; realTop: string };

function wtRepoInfo(targetDir: string, deadline: number): RepoInfo {
  if (!existsSync(targetDir)) return { kind: "none" };
  const probe = git(
    targetDir,
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
    "--is-bare-repository",
  );
  if (!probe.ok) return { kind: "none" };
  const [, , isBare] = probe.out.split("\n");
  if (isBare === "true") return { kind: "bare" };
  if (guardOff(targetDir)) return { kind: "opt-out" };
  const trees = listWorktrees(targetDir, deadline);
  const main = trees[0];
  if (!main) return { kind: "none" };
  if (git(main.path, "rev-parse", "--is-bare-repository").out === "true") {
    return { kind: "bare" };
  }
  let realTop: string;
  try {
    realTop = realpathSync(main.path);
  } catch {
    realTop = canonicalizeOne(main.path) ?? main.path;
  }
  return { kind: "guarded", trees, main, realTop };
}

function isGuardedNonBare(dir: string, deadline: number): boolean {
  return wtRepoInfo(dir, deadline).kind === "guarded";
}

function switchSteer(
  realTop: string,
  why: string,
  branch?: string,
  create?: boolean,
): string {
  const safeBranch = branch && /^[A-Za-z0-9._/-]+$/.test(branch) &&
      !branch.startsWith("-") && branch !== "@" && branch !== "^"
    ? branch
    : "";
  if (safeBranch && create) {
    return `hermetic: refused. ${why} In ${realTop}, run git worktree add -b ${
      quote(safeBranch)
    } ${FOLDER}/${quote(safeBranch)} <start>, then cd into ${FOLDER}/${
      quote(safeBranch)
    } and work there.`;
  }
  if (safeBranch) {
    return `hermetic: refused. ${why} In ${realTop}, run git worktree add ${FOLDER}/${
      quote(safeBranch)
    } ${quote(safeBranch)}, then cd into ${FOLDER}/${
      quote(safeBranch)
    } and work there.`;
  }
  return `hermetic: refused. ${why} In ${realTop}, run git worktree add -b <name> ${FOLDER}/<name> <start>, then cd into ${FOLDER}/<name> and work there.`;
}

function defaultBranchName(dir: string, main: Worktree): string {
  const head = git(
    dir,
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  if (head.ok && head.out.startsWith("origin/")) return head.out.slice(7);
  return main.branch ?? "";
}

function currentWorktree(dir: string, trees: Worktree[]): Worktree | null {
  const top = git(
    dir,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
  );
  if (!top.ok || !top.out) return null;
  const realHere = canonicalizeOne(top.out) ?? top.out;
  return trees.find((w) => (canonicalizeOne(w.path) ?? w.path) === realHere) ??
    null;
}

function resolveWtTargetDir(
  parsed: ParsedWt,
  wrapperEnv: WrapperEnv,
  fallbackCwd?: string,
  deadline = Date.now() + 5000,
): { targetDir: string; ok: boolean; guardedDir?: string } {
  if (parsed.cDirs.length > 1) {
    const guarded = [
      wrapperEnv.known ? wrapperEnv.dir : "",
      fallbackCwd ?? "",
      ...parsed.cDirs.filter((w) => !w.expands).map((w) =>
        isAbsolute(w.text)
          ? w.text
          : wrapperEnv.known
          ? resolve(wrapperEnv.dir, w.text)
          : ""
      ),
    ].find((d) => d && isGuardedNonBare(d, deadline));
    return { targetDir: "", ok: false, guardedDir: guarded };
  }
  if (parsed.cDirs.length === 1) {
    const c = parsed.cDirs[0] as Word;
    if (c.expands || (!wrapperEnv.known && !isAbsolute(c.text))) {
      const guarded = [
        wrapperEnv.known ? wrapperEnv.dir : "",
        fallbackCwd ?? "",
      ]
        .find((d) => d && isGuardedNonBare(d, deadline));
      return { targetDir: "", ok: false, guardedDir: guarded };
    }
    return { targetDir: resolve(wrapperEnv.dir, c.text), ok: true };
  }
  if (!wrapperEnv.known) {
    const guarded = fallbackCwd && isGuardedNonBare(fallbackCwd, deadline)
      ? fallbackCwd
      : undefined;
    return { targetDir: "", ok: false, guardedDir: guarded };
  }
  return { targetDir: wrapperEnv.dir, ok: true };
}

function resolveSwitchExisting(
  branch: string,
  targetDir: string,
  info: Extract<RepoInfo, { kind: "guarded" }>,
): Worktree | null {
  if (branch === "@") return currentWorktree(targetDir, info.trees);
  if (branch === "^") {
    const def = defaultBranchName(targetDir, info.main);
    return def ? info.trees.find((w) => w.branch === def) ?? null : null;
  }
  const byBranch = info.trees.find((w) => w.branch === branch);
  if (byBranch) return byBranch;
  const canon = canonicalizePath(branch, targetDir);
  if (!canon) return null;
  return info.trees.find((w) =>
    (canonicalizeOne(w.path) ?? w.path) === canon
  ) ??
    null;
}

function validBranchRef(dir: string, branch: string): boolean {
  if (
    !branch || branch === "@" || branch === "^" || branch === "-" ||
    /^(pr|mr):/.test(branch) || branch.includes("://")
  ) {
    return false;
  }
  const chk = git(dir, "check-ref-format", "--branch", branch);
  return chk.ok && chk.out === branch;
}

function resolveEvalPath(
  wtBin: string,
  targetDir: string,
  parsed: ParsedWt,
  wrapperEnv: WrapperEnv,
  branch: string,
  deadline: number,
): string | null {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  const timeout = Math.max(1, Math.min(WT_EVAL_CAP_MS, remaining));
  const resolvedConfigs = parsed.configs.map((c) =>
    isAbsolute(c.text) ? c.text : resolve(targetDir, c.text)
  );
  const args = [
    "-C",
    targetDir,
    ...resolvedConfigs.flatMap((c) => ["--config", c]),
    ...parsed.configSets.flatMap((s) => ["--config-set", s.text]),
    "step",
    "eval",
    "--format",
    "json",
    `{{ expected_worktree_path_of_branch(${JSON.stringify(branch)}) }}`,
  ];
  const evalEnv: Record<string, string | undefined> = {
    ...wrapperEnv.env,
    WORKTRUNK_VERBOSE: "0",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  };
  const removedParentKey = Object.keys(process.env).some((k) =>
    process.env[k] !== undefined && evalEnv[k] === undefined
  );
  const r = removedParentKey
    ? spawnSync(
      "env",
      [
        "-i",
        ...Object.entries(evalEnv)
          .filter((e): e is [string, string] => e[1] !== undefined)
          .map(([k, v]) => `${k}=${v}`),
        wtBin,
        ...args,
      ],
      {
        cwd: targetDir,
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    : spawnSync(wtBin, args, {
      cwd: targetDir,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
      env: evalEnv,
    });
  if (r.error || r.status !== 0) return null;
  try {
    const data = JSON.parse((r.stdout ?? "").trim()) as { result?: unknown };
    return typeof data?.result === "string" && data.result.length > 0
      ? data.result
      : null;
  } catch {
    return null;
  }
}

function guardWtSwitch(
  cmdWord: Word,
  parsed: ParsedWt,
  wrapperEnv: WrapperEnv,
  deadline: number,
  ctx: WtExecContext,
  fallbackCwd?: string,
): Decision {
  if (parsed.hasHelp) return PASS;

  const dirRes = resolveWtTargetDir(parsed, wrapperEnv, fallbackCwd, deadline);
  if (!dirRes.ok) {
    return dirRes.guardedDir
      ? {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          dirRes.guardedDir,
          "wt switch could not resolve its repository directory safely.",
        ),
      }
      : PASS;
  }
  const targetDir = dirRes.targetDir;
  const info = wtRepoInfo(targetDir, deadline);
  if (info.kind !== "guarded") return PASS;

  const { realTop, main, trees } = info;
  const positionals = [...parsed.positionals, ...parsed.afterDash];
  const branchWord = positionals[0];
  const rawBranch = branchWord && !branchWord.expands ? branchWord.text : "";

  if (parsed.hasClobber) {
    return {
      kind: "refuse",
      barrier: true,
      message: switchSteer(
        realTop,
        "wt switch --clobber overwrites paths at the target.",
        rawBranch,
        parsed.create,
      ),
    };
  }
  if (positionals.length === 0) {
    if (parsed.create) {
      return {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          realTop,
          "wt switch --create needs a branch name.",
        ),
      };
    }
    return PASS;
  }
  if (positionals.length > 1 || !branchWord || branchWord.expands) {
    return {
      kind: "refuse",
      barrier: true,
      message: switchSteer(
        realTop,
        "wt switch targets a branch or path that cannot be verified statically.",
      ),
    };
  }

  const branch = branchWord.text;
  const worktreesDir = join(realTop, FOLDER);
  const isStrictUnderWorktrees = (canon: string | null): canon is string => {
    if (!canon || !canon.startsWith(worktreesDir + sep)) return false;
    try {
      if (lstatSync(worktreesDir).isSymbolicLink()) return false;
    } catch {
      // .worktrees may not exist yet
    }
    return !trees.slice(1).some((w) => {
      const wr = canonicalizeOne(w.path) ?? w.path;
      return inside(canon, wr) || inside(wr, canon);
    });
  };

  if (!parsed.create && !parsed.pathOpt) {
    const existing = resolveSwitchExisting(branch, targetDir, info);
    if (existing) {
      if (existing.path !== main.path && existsSync(existing.path)) {
        const canon = canonicalizePath(existing.path, realTop);
        if (canon && canon.startsWith(worktreesDir + sep)) {
          ctx.pendingMade.push(canon);
        }
      }
      return PASS;
    }
  }

  let canonTarget: string | null = null;
  if (parsed.pathOpt) {
    if (parsed.missingVal || parsed.pathOpt.expands || !parsed.pathOpt.text) {
      return {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          realTop,
          "wt switch --path could not be verified inside .worktrees/.",
          branch,
          parsed.create,
        ),
      };
    }
    if (
      parsed.create && !validBranchRef(targetDir, branch) ||
      (!parsed.create &&
        (/^(pr|mr):/.test(branch) || branch.includes("://")))
    ) {
      return {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          realTop,
          `wt switch target ${branch} could not be resolved cleanly.`,
          branch,
          parsed.create,
        ),
      };
    }
    canonTarget = canonicalizePath(parsed.pathOpt.text, targetDir);
  } else {
    if (
      ctx.wtEnvDrifted ||
      wrapperEnv.envFailed ||
      cmdWord.expands ||
      parsed.missingVal ||
      parsed.configs.length > 1 ||
      parsed.configs.some((c) => c.expands) ||
      parsed.configSets.some((s) => s.expands) ||
      !validBranchRef(targetDir, branch)
    ) {
      return {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          realTop,
          `wt switch could not verify target path for ${branch} cleanly.`,
          branch,
          parsed.create,
        ),
      };
    }
    let wtBin = "wt";
    if (cmdWord.text.includes("/")) {
      if (!wrapperEnv.known && !isAbsolute(cmdWord.text)) {
        return {
          kind: "refuse",
          barrier: true,
          message: switchSteer(
            realTop,
            "wt binary path could not be resolved.",
            branch,
            parsed.create,
          ),
        };
      }
      wtBin = resolve(wrapperEnv.dir, cmdWord.text);
    }
    const rawResult = resolveEvalPath(
      wtBin,
      targetDir,
      parsed,
      wrapperEnv,
      branch,
      deadline,
    );
    if (!rawResult) {
      return {
        kind: "refuse",
        barrier: true,
        message: switchSteer(
          realTop,
          `wt step eval could not confirm worktree path inside ${worktreesDir}/.`,
          branch,
          parsed.create,
        ),
      };
    }
    canonTarget = canonicalizePath(rawResult, targetDir);
  }

  if (!isStrictUnderWorktrees(canonTarget)) {
    return {
      kind: "refuse",
      barrier: true,
      message: switchSteer(
        realTop,
        `wt switch would place ${branch} at ${
          canonTarget ?? "an unknown path"
        }, outside ${worktreesDir}/ or nested in another worktree.`,
        branch,
        parsed.create,
      ),
    };
  }

  const branchAlreadyExists = git(
    targetDir,
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ).ok;
  const willCreateOrUse = parsed.create
    ? !branchAlreadyExists
    : branchNamed(targetDir, branch);
  if (willCreateOrUse) ctx.pendingMade.push(canonTarget);
  return PASS;
}

const refuseWt = (why: string, steer: string): Decision => ({
  kind: "refuse",
  barrier: true,
  message: `hermetic: refused. ${why} ${steer}`,
});

function guardGitWt(
  words: Word[],
  cmdIdx: number,
  dir: string,
  known: boolean,
  deadline: number,
  ctx: WtExecContext,
  fallbackCwd?: string,
): Decision | null {
  const wrapperEnv = extractWrapperEnv(
    words,
    cmdIdx,
    dir,
    known,
    ctx.baseEnv,
  );
  const call = gitCall(words, wrapperEnv.dir, ["wt"]);
  if (!call) return null;

  let guardedTop: string | null = null;
  const checkDir = (d: string | undefined) => {
    if (!d || guardedTop) return;
    const info = wtRepoInfo(d, deadline);
    if (info.kind === "guarded") guardedTop = info.realTop;
  };
  if (call.gitDir) {
    if (!guardOff(call.workTree ?? call.gitDir)) {
      const at = place(call.gitDir, deadline);
      if (at) checkDir(at.top);
    }
  } else {
    checkDir(call.workTree ?? call.dir);
  }
  if (call.raw && !guardedTop) {
    checkDir(wrapperEnv.known ? wrapperEnv.dir : undefined);
    checkDir(fallbackCwd);
  }
  if (!guardedTop) {
    const wtParsed = parseWtArgs(call.args);
    const wtEnv = { ...wrapperEnv, dir: call.dir };
    const wtDir = resolveWtTargetDir(wtParsed, wtEnv, fallbackCwd, deadline);
    if (wtDir.ok) checkDir(wtDir.targetDir);
    else if (wtDir.guardedDir) checkDir(wtDir.guardedDir);
  }
  if (!guardedTop) return PASS;
  return refuseWt(
    "git wt delegates to worktrunk without passing hermetic's wt subcommand checks.",
    `Run git worktree commands or read-only wt commands directly inside ${guardedTop}/${FOLDER}/<branch>.`,
  );
}

function resolveTargetWorktree(
  spec: Word | undefined,
  targetDir: string,
  info: Extract<RepoInfo, { kind: "guarded" }>,
): Worktree | null {
  if (!spec) return currentWorktree(targetDir, info.trees);
  if (spec.expands || !spec.text || spec.text === "-") return null;
  if (spec.text === "@") return currentWorktree(targetDir, info.trees);
  if (spec.text === "^") {
    const def = defaultBranchName(targetDir, info.main);
    return def ? info.trees.find((w) => w.branch === def) ?? null : null;
  }
  return info.trees.find((w) => w.branch === spec.text) ?? null;
}

const isMainWorktree = (
  wt: Worktree,
  info: Extract<RepoInfo, { kind: "guarded" }>,
) =>
  wt.path === info.main.path ||
  (canonicalizeOne(wt.path) ?? wt.path) === info.realTop;

const MAIN_TARGETED_STEPS = new Set([
  "commit",
  "squash",
  "rebase",
  "copy-ignored",
  "tether",
]);
const DRY_RUN_STEPS = new Set(["commit", "squash", "copy-ignored"]);

const plainRemoveSteer = (
  mainPath: string,
  targetPath?: string,
  lock = false,
) =>
  targetPath
    ? `Removing it is the person's call. If they want it gone, ask them to run this in their own terminal: git -C ${
      quote(mainPath)
    } worktree remove ${lock ? "--force --force" : "--force"} ${
      quote(targetPath)
    }`
    : `Run plain git -C ${
      quote(mainPath)
    } worktree remove <path> on a specific clean linked worktree.`;

function guardWtRemove(
  parsed: ParsedWt,
  targetDir: string,
  info: Extract<RepoInfo, { kind: "guarded" }>,
): Decision {
  if (parsed.missingVal) {
    return refuseWt(
      "wt remove has an incomplete or dynamic option that hermetic cannot verify.",
      plainRemoveSteer(info.main.path),
    );
  }
  const targets = [...parsed.positionals, ...parsed.afterDash];
  const entries: Worktree[] = [];
  if (targets.length === 0) {
    const cur = currentWorktree(targetDir, info.trees);
    if (!cur || isMainWorktree(cur, info)) {
      return refuseWt(
        `wt remove with no target cannot remove the main checkout (${info.realTop}) or an unresolved location.`,
        plainRemoveSteer(info.main.path),
      );
    }
    entries.push(cur);
  } else {
    for (const w of targets) {
      if (w.expands || !w.text) {
        return refuseWt(
          "An agent removes only a named, clean leftover worktree, never a path the shell expands.",
          plainRemoveSteer(info.main.path),
        );
      }
      const arg = w.text;
      if (arg === "@") {
        const cur = currentWorktree(targetDir, info.trees);
        if (!cur || isMainWorktree(cur, info)) {
          return refuseWt(
            `wt remove @ cannot remove the main checkout (${info.realTop}) or an unresolved location.`,
            plainRemoveSteer(info.main.path),
          );
        }
        entries.push(cur);
        continue;
      }
      if (arg === "^" || arg === "-") {
        return refuseWt(
          `wt remove ${arg} targets the default branch or an unverified previous worktree.`,
          plainRemoveSteer(info.main.path),
        );
      }
      // Branch names resolve before filesystem paths, matching wt remove.
      const byBranch = info.trees.find((wt) => wt.branch === arg);
      if (byBranch) {
        if (isMainWorktree(byBranch, info)) {
          return refuseWt(
            `wt remove ${arg} targets the main checkout (${info.realTop}).`,
            plainRemoveSteer(info.main.path),
          );
        }
        entries.push(byBranch);
        continue;
      }
      if (
        git(targetDir, "show-ref", "--verify", "--quiet", `refs/heads/${arg}`)
          .ok
      ) {
        return refuseWt(
          `wt remove ${arg} refers to branch ${arg}, which has no checked-out worktree.`,
          plainRemoveSteer(info.main.path),
        );
      }
      const canon = canonicalizePath(arg, targetDir);
      const byPath = canon
        ? info.trees.find((wt) =>
          (canonicalizeOne(wt.path) ?? wt.path) === canon
        )
        : undefined;
      if (!byPath || isMainWorktree(byPath, info)) {
        return refuseWt(
          `wt remove ${arg} targets the main checkout or a worktree hermetic could not resolve.`,
          plainRemoveSteer(info.main.path),
        );
      }
      entries.push(byPath);
    }
  }

  for (const entry of entries) {
    if (isMainWorktree(entry, info)) {
      return refuseWt(
        `wt remove targets the main checkout (${info.realTop}).`,
        plainRemoveSteer(info.main.path),
      );
    }
    if (parsed.force) {
      return refuseWt(
        `An agent removes only a clean leftover worktree, and ${entry.path} is not one: --force throws away what is in it.`,
        plainRemoveSteer(info.main.path, entry.path, entry.locked),
      );
    }
    if (entry.locked) {
      return refuseWt(
        `An agent removes only a clean leftover worktree, and ${entry.path} is not one: it is locked.`,
        plainRemoveSteer(info.main.path, entry.path, true),
      );
    }
    if (existsSync(entry.path)) {
      const status = git(
        entry.path,
        "status",
        "--porcelain",
        "--ignored",
        "--untracked-files=all",
      );
      const flags = git(entry.path, "ls-files", "-v");
      const why = !status.ok
        ? "git cannot read its state"
        : status.out !== ""
        ? "it holds uncommitted, untracked or ignored files"
        : !flags.ok || /^([a-z]|S) /m.test(flags.out)
        ? "it holds assume-unchanged or skip-worktree files"
        : "";
      if (why) {
        return refuseWt(
          `An agent removes only a clean leftover worktree, and ${entry.path} is not one: ${why}.`,
          plainRemoveSteer(info.main.path, entry.path, false),
        );
      }
    }
  }
  return PASS;
}

export function decideWt(
  words: Word[],
  dir: string,
  known: boolean,
  deadline: number,
  ctx: WtExecContext,
  fallbackCwd?: string,
): Decision | null {
  const cmdIdx = skipWrappers(words);
  const cmdWord = words[cmdIdx];
  if (!cmdWord) return null;
  const cmdName = basename(cmdWord.text);
  if (cmdName === "git") {
    return guardGitWt(words, cmdIdx, dir, known, deadline, ctx, fallbackCwd);
  }
  if (cmdName !== "wt") return null;

  const wrapperEnv = extractWrapperEnv(
    words,
    cmdIdx,
    dir,
    known,
    ctx.baseEnv,
  );
  const parsed = parseWtArgs(words.slice(cmdIdx + 1));
  if (parsed.hasHelp) return PASS;

  const dirRes = resolveWtTargetDir(parsed, wrapperEnv, fallbackCwd, deadline);
  if (!dirRes.ok) {
    return dirRes.guardedDir
      ? refuseWt(
        "wt could not resolve its repository directory safely.",
        `Run read-only wt commands directly or use plain git worktree in ${dirRes.guardedDir}.`,
      )
      : PASS;
  }
  const info = wtRepoInfo(dirRes.targetDir, deadline);
  if (info.kind !== "guarded") return PASS;

  if (!parsed.sub) return PASS;
  if (parsed.sub.expands) {
    return refuseWt(
      "wt subcommand uses a shell expansion that hermetic cannot allowlist.",
      "Use an explicit read-only wt subcommand or plain git worktree.",
    );
  }
  const sub = parsed.sub.text;
  if (sub === "switch") {
    if (parsed.hasExecute) {
      return refuseWt(
        "wt switch -x / --execute runs an external command that can mutate the main checkout.",
        `Run commands directly inside your ${FOLDER}/<branch> worktree instead.`,
      );
    }
    return guardWtSwitch(
      cmdWord,
      parsed,
      wrapperEnv,
      deadline,
      ctx,
      fallbackCwd,
    );
  }
  if (sub === "list") return PASS;
  if (sub === "remove") return guardWtRemove(parsed, dirRes.targetDir, info);
  if (sub === "merge") {
    return refuseWt(
      `wt merge mutates or removes worktrees and target branches in ${info.realTop}.`,
      "Commit in your worktree, push to origin, and let the person merge or run wt merge in their own terminal.",
    );
  }
  if (parsed.sub2?.expands) {
    return refuseWt(
      `wt ${sub} subcommand uses a shell expansion that hermetic cannot allowlist.`,
      "Use an explicit read-only wt subcommand.",
    );
  }
  const sub2 = parsed.sub2?.text ?? "";
  if (sub === "hook") {
    if (sub2 === "show" || parsed.hasDryRun) return PASS;
    return refuseWt(
      `wt hook ${
        sub2 || "<hook>"
      } can run configured commands outside your worktree.`,
      "Use --dry-run to preview hooks, or let the person run wt hook in their own terminal.",
    );
  }
  if (sub === "config") {
    if (!sub2 || sub2 === "show" || sub2 === "alias") return PASS;
    if (sub2 === "create") {
      if (!parsed.hasProject) {
        return refuseWt(
          "wt config create writes user configuration outside the repository.",
          "Ask the person to manage their user worktrunk config in their own terminal.",
        );
      }
      const cur = currentWorktree(dirRes.targetDir, info.trees);
      if (cur && !isMainWorktree(cur, info)) return PASS;
      return refuseWt(
        `wt config create --project would write inside the main checkout (${info.realTop}).`,
        `Run wt config create --project inside a linked worktree under ${FOLDER}/<branch>.`,
      );
    }
    return refuseWt(
      `wt config ${sub2} modifies worktrunk state or configuration.`,
      "Use wt config show or wt config alias for read-only inspection.",
    );
  }
  if (sub === "step") {
    if (!sub2 || sub2 === "diff" || sub2 === "eval") {
      return PASS;
    }
    if (sub2 === "prune") {
      if (parsed.hasDryRun) return PASS;
      return refuseWt(
        `wt step prune can remove worktrees and delete branches across ${info.realTop}.`,
        plainRemoveSteer(info.main.path),
      );
    }
    if (sub2 === "relocate") {
      if (parsed.hasDryRun) return PASS;
      return refuseWt(
        "wt step relocate moves worktrees across the repository.",
        "Use --dry-run to preview, or let the person relocate worktrees in their own terminal.",
      );
    }
    if (sub2 === "push" || sub2 === "promote" || sub2 === "for-each") {
      return refuseWt(
        `wt step ${sub2} can mutate branches or run commands in the main checkout (${info.realTop}).`,
        "Work in your linked worktree and use git push to a branch instead.",
      );
    }
    if (MAIN_TARGETED_STEPS.has(sub2)) {
      if (parsed.hasDryRun && DRY_RUN_STEPS.has(sub2)) return PASS;
      if (parsed.missingVal) {
        return refuseWt(
          `wt step ${sub2} has an incomplete target option.`,
          `Run wt step ${sub2} inside your linked worktree under ${FOLDER}/<branch>.`,
        );
      }
      const spec = sub2 === "commit"
        ? parsed.branchOpt
        : sub2 === "copy-ignored"
        ? parsed.toOpt
        : undefined;
      const target = resolveTargetWorktree(spec, dirRes.targetDir, info);
      if (!target || isMainWorktree(target, info)) {
        return refuseWt(
          `wt step ${sub2} targets the main checkout (${info.realTop}) or an unverified target.`,
          `Target a linked worktree under ${FOLDER}/<branch> instead.`,
        );
      }
      return PASS;
    }
    return refuseWt(
      `wt step ${sub2} is not in hermetic's read-only allowlist.`,
      "Use wt step diff, wt step eval, or a linked-worktree wt step command.",
    );
  }
  return refuseWt(
    `wt ${sub} is not in hermetic's allowlist (unknown subcommand or alias).`,
    "Use an explicit allowlisted wt command or plain git worktree.",
  );
}
