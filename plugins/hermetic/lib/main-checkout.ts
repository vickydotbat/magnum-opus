// The decision behind hermetic's main-checkout hook, for any coding agent: an
// agent never changes the branch of the main checkout. A command that would is
// rewritten to add a worktree for that branch under .worktrees/ and cd into
// it, or refused with the same steer when it cannot be rewritten safely.
// It reads the command's form and the repository's state, nothing else.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import {
  git as runGit,
  type Holder,
  listWorktrees,
  noteMade,
  quote,
} from "./worktrees.ts";
import { guard, isGitConfig, place } from "./write-guard.ts";
import { sweep } from "./sweep.ts";
import { guardOff, KEY, optOutMessage } from "./opt-out.ts";
import {
  decideWt,
  extractWrapperEnv,
  isWtEnvVar,
  type WtExecContext,
} from "./wt.ts";

// What the agent's own coding agent offers when its shell cannot write a
// worktree, as under Claude Code's sandbox: the words that name its worktree
// tool.
// who: the session the command runs for. With it, a command that changes
// files in the main checkout is refused as the write guard refuses a write;
// without it, only a branch change is judged.
export type Options = {
  worktreeTool?: string;
  who?: Holder;
  deadline?: number;
  rewrite?: boolean;
  // The folder the command starts in, which decide sets for the write guard.
  cwd?: string;
};

export type Decision =
  | { kind: "pass" }
  | { kind: "rewrite"; command: string; message: string }
  | { kind: "refuse"; message: string; barrier?: true };

const PASS: Decision = { kind: "pass" };
const FOLDER = ".worktrees";

const git = (cwd: string, ...args: string[]) => runGit(cwd, args);

export { quote };

// A shell word, flagged when the shell would expand any part of it, with
// where it starts in the source, and any unescaped command substitutions.
export type Word = {
  text: string;
  expands: boolean;
  at: number;
  substs?: string[];
};
// One simple command: its words, the separator after it, and where it ends
// in the source, so a rewrite can keep the rest of the command as written.
// writes holds the files its output redirects open for writing.
export type Segment = {
  words: Word[];
  sepAfter: string;
  end: number;
  writes: Word[];
};

const SEPS = ["&&", "||", ";;", "|&", ";", "|", "&", "\n", "(", ")"];

// Splits a command into simple commands. Heredoc bodies are skipped, and a
// backslash before a newline joins the lines, as the shell does. Null when
// a quote is left open.
export function segments(src: string): Segment[] | null {
  const out: Segment[] = [];
  let words: Word[] = [];
  let writes: Word[] = [];
  let end = 0;
  const heredocs: { tag: string; tabs: boolean }[] = [];
  const close = (sep: string) => {
    // An opening or closing bracket is kept even with no words before it, so
    // a subshell's cd starts and ends at the right segment.
    if (words.length || writes.length || sep === "(" || sep === ")") {
      out.push({ words, sepAfter: sep, end, writes });
    }
    words = [];
    writes = [];
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? "";
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    const doc = /^<<(-?)\s*/.exec(src.slice(i));
    if (doc && src[i + 2] !== "<") {
      i += doc[0].length;
      const tag = readWord(src, i);
      if (!tag) return null;
      heredocs.push({ tag: tag.word.text, tabs: doc[1] === "-" });
      i = tag.next;
      end = i;
      continue;
    }
    // A redirect, such as 2>&1, >/dev/null, &>log or <<<word, and its target.
    const redirect = /^(\d*(<<<|>>|>&|<&|<>|>\||>|<)|&>>?)\s*/.exec(
      src.slice(i),
    );
    if (redirect) {
      i += redirect[0].length;
      const target = readWord(src, i);
      if (!target) return null;
      const op = redirect[1] ?? "";
      const dup = /[<>]&$/.test(op) && /^(\d+|-)$/.test(target.word.text);
      if (op.includes(">") && !dup) writes.push(target.word);
      i = target.next;
      end = i;
      continue;
    }
    const sep = SEPS.find((s) => src.startsWith(s, i));
    if (sep) {
      close(sep);
      i += sep.length;
      if (sep === "\n") {
        // The heredoc bodies start on the line after the one that opens them.
        for (const h of heredocs.splice(0)) {
          for (;;) {
            if (i >= src.length) return out;
            const nl = src.indexOf("\n", i);
            const line = src.slice(i, nl < 0 ? src.length : nl);
            i = nl < 0 ? src.length : nl + 1;
            if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.tag) break;
          }
        }
      }
      continue;
    }
    const w = readWord(src, i);
    if (!w) return null;
    words.push(w.word);
    i = w.next;
    end = i;
  }
  close("");
  return out;
}

// Scans from $( to its matching ), respecting quotes and escapes inside.
// Returns the index of the closing ), or -1 when unclosed.
export function scanSubst(src: string, at: number): number {
  let depth = 0;
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) i++;
        else if (src[i] === "$" && src[i + 1] === "(") {
          const end = scanSubst(src, i);
          if (end < 0) return -1;
          i = end;
        }
        i++;
      }
      if (i >= src.length) return -1;
    } else if (c === "\\" && i + 1 < src.length) {
      i++;
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function scanBacktick(src: string, at: number): number {
  for (let i = at + 1; i < src.length; i++) {
    if (src[i] === "\\" && i + 1 < src.length) i++;
    else if (src[i] === "`") return i;
  }
  return -1;
}

// The commands inside each $( ) and backtick substitution of a word,
// preserving $((...)) arithmetic expansion and respecting quotes and escapes.
export function innerSubsts(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i++;
    } else if (text[i] === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) break;
      i = end;
    } else if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) i++;
        else if (text[i] === "`") {
          const end = scanBacktick(text, i);
          if (end < 0) break;
          out.push(text.slice(i + 1, end));
          i = end;
        } else if (text[i] === "$" && text[i + 1] === "(") {
          const end = scanSubst(text, i);
          if (end < 0) break;
          if (text[i + 2] === "(") {
            out.push(...innerSubsts(text.slice(i + 3, end - 1)));
          } else {
            out.push(text.slice(i + 2, end));
          }
          i = end;
        }
        i++;
      }
    } else if (text[i] === "`") {
      const end = scanBacktick(text, i);
      if (end < 0) break;
      out.push(text.slice(i + 1, end));
      i = end;
    } else if (text[i] === "$" && text[i + 1] === "(") {
      const end = scanSubst(text, i);
      if (end < 0) break;
      if (text[i + 2] === "(") {
        out.push(...innerSubsts(text.slice(i + 3, end - 1)));
      } else {
        out.push(text.slice(i + 2, end));
      }
      i = end;
    }
  }
  return out;
}

function readWord(
  src: string,
  i: number,
): { word: Word; next: number } | null {
  let text = "";
  let expands = false;
  const substs: string[] = [];
  const first = i;
  while (i < src.length) {
    const d = src[i] ?? "";
    if (" \t\n;|&()<>".includes(d)) break;
    if (d === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      text += src.slice(i + 1, end);
      i = end + 1;
    } else if (d === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          i++;
          text += src[i];
        } else if (src[i] === "$" && src[i + 1] === "(") {
          expands = true;
          const close = scanSubst(src, i);
          if (close < 0) return null;
          if (!(src[i + 2] === "(" && src[close - 1] === ")")) {
            substs.push(src.slice(i + 2, close));
          }
          text += src.slice(i, close + 1);
          i = close;
        } else if (src[i] === "`") {
          expands = true;
          const close = scanBacktick(src, i);
          if (close < 0) return null;
          substs.push(src.slice(i + 1, close));
          text += src.slice(i, close + 1);
          i = close;
        } else {
          if (src[i] === "$") expands = true;
          text += src[i];
        }
        i++;
      }
      if (i >= src.length) return null;
      i++;
    } else if (d === "\\") {
      if (src[i + 1] !== "\n") text += src[i + 1] ?? "";
      i += 2;
    } else {
      const home = process.env.HOME;
      if (
        d === "~" && i === first && home &&
        (i + 1 >= src.length || `/ \t\n;|&()<>`.includes(src[i + 1] ?? ""))
      ) {
        // ~ and ~/x are the home folder's, as the shell reads them.
        text += home;
        i++;
        continue;
      }
      if ("$`*?[".includes(d) || (d === "~" && i === first)) expands = true;
      if (d === "`") {
        // A backtick substitution can hold spaces too.
        const close = scanBacktick(src, i);
        if (close < 0) return null;
        substs.push(src.slice(i + 1, close));
        text += src.slice(i, close + 1);
        i = close;
      } else if (d === "$" && src[i + 1] === "(") {
        // A command substitution can hold spaces: take it whole.
        const close = scanSubst(src, i);
        if (close < 0) return null;
        if (!(src[i + 2] === "(" && src[close - 1] === ")")) {
          substs.push(src.slice(i + 2, close));
        }
        text += src.slice(i, close + 1);
        i = close;
      } else text += d;
      i++;
    }
  }
  const word: Word = substs.length
    ? { text, expands, at: first, substs }
    : { text, expands, at: first };
  return { word, next: i };
}

// What a git switch or checkout asks for, read from its arguments.
type Ask =
  | { kind: "none" }
  | {
    kind: "new";
    name: string;
    force: boolean;
    start?: string;
    track?: string;
  }
  | { kind: "branch"; name: string }
  | { kind: "other"; why: string };

const EXPANDS: Ask = {
  kind: "other",
  why: "names its branch through a value the shell expands",
};
const QUIET_FLAGS = [
  "-f",
  "--force",
  "--discard-changes",
  "-m",
  "--merge",
  "-q",
  "--quiet",
  "--progress",
  "--no-progress",
  "--guess",
  "--no-guess",
  "--ignore-other-worktrees",
  "--ignore-skip-worktree-bits",
  "--recurse-submodules",
  "--no-recurse-submodules",
  "-l",
];

// A branch the command names, when it names one git can open: a local branch,
// or a name exactly one remote has, which git turns into a local branch.
export function branchNamed(dir: string, name: string): boolean {
  if (git(dir, "show-ref", "--verify", "--quiet", `refs/heads/${name}`).ok) {
    return true;
  }
  const remote = git(
    dir,
    "for-each-ref",
    "--format=%(refname)",
    `refs/remotes/*/${name}`,
  ).out;
  return remote !== "" && remote.split("\n").length === 1;
}

function readArgs(
  sub: "switch" | "checkout",
  args: Word[],
  dir: string,
): Ask {
  let name: Word | undefined;
  let force = false;
  let track: string | undefined;
  let detach = false;
  const before: Word[] = [];
  let after: Word[] | null = null;
  const creates = sub === "switch"
    ? ["-c", "-C", "--create", "--force-create"]
    : ["-b", "-B"];
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as Word;
    const a = w.text;
    if (after) {
      after.push(w);
      continue;
    }
    if (a === "--") {
      after = [];
      continue;
    }
    if (creates.includes(a)) {
      name = args[++i];
      force = a === "-C" || a === "-B" || a === "--force-create";
      if (!name) return { kind: "none" };
    } else if (sub === "switch" && /^--(force-)?create=/.test(a)) {
      name = { ...w, text: a.slice(a.indexOf("=") + 1) };
      force = a.startsWith("--force");
    } else if (a === "--orphan" || a.startsWith("--orphan=")) {
      return { kind: "other", why: "makes an orphan branch" };
    } else if (a === "-t" || a === "--track" || a.startsWith("--track=")) {
      track = a === "-t" ? "--track" : a;
    } else if (a === "--no-track") track = a;
    else if (a === "--detach" || (sub === "switch" && a === "-d")) {
      detach = true;
    } else if (
      sub === "checkout" &&
      (["-p", "--patch", "--ours", "--theirs", "--overlay", "--no-overlay"]
        .includes(a) || a.startsWith("--pathspec-from-file"))
    ) return { kind: "none" };
    else if (a === "-h" || a === "--help") return { kind: "none" };
    else if (QUIET_FLAGS.includes(a) || a.startsWith("--conflict=")) continue;
    else if (a === "-") {
      return { kind: "other", why: "returns to the previous branch" };
    } else if (a.startsWith("-")) {
      return {
        kind: "other",
        why: `takes ${a}, which this guard does not read`,
      };
    } else before.push(w);
  }
  // git checkout <rev> -- <paths> and git checkout -- <paths> restore files.
  if (sub === "checkout" && after && after.length > 0 && !name && !detach) {
    return { kind: "none" };
  }
  if (sub === "checkout" && !after && !name && !detach && before.length > 1) {
    return { kind: "none" }; // git checkout <rev> <paths>
  }
  if (name) {
    if (before.length > 1) return { kind: "none" };
    if (name.expands || before.some((w) => w.expands)) return EXPANDS;
    return {
      kind: "new",
      name: name.text,
      force,
      start: before[0]?.text,
      track,
    };
  }
  if (before.length !== 1) {
    return detach ? { kind: "other", why: "detaches HEAD" } : { kind: "none" };
  }
  const p = before[0] as Word;
  if (p.expands) return EXPANDS;
  if (p.text.startsWith("@{")) {
    return { kind: "other", why: "names a branch by its place in the reflog" };
  }
  if (detach) return { kind: "other", why: "detaches HEAD" };
  if (track) {
    // git switch -t origin/x and git checkout --track origin/x make x.
    return {
      kind: "new",
      name: p.text.replace(/^[^/]+\//, ""),
      force: false,
      start: p.text,
      track,
    };
  }
  if (branchNamed(dir, p.text)) return { kind: "branch", name: p.text };
  if (git(dir, "rev-parse", "--verify", "--quiet", `${p.text}^{commit}`).ok) {
    return { kind: "other", why: "detaches HEAD at a commit" };
  }
  return { kind: "none" }; // a path, or a name git refuses itself
}

const RTK_RUNS = ["proxy", "err", "test", "summary", "run"];
const RTK_C = ["-c", "--command"];

// Words that run the command after them: env, time, timeout, rtk and the like.
export function skipWrappers(words: Word[]): number {
  let i = 0;
  for (;;) {
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]?.text ?? "")) i++;
    const w = words[i]?.text ?? "";
    if (["command", "exec", "time", "nohup", "!", "builtin"].includes(w)) {
      i++;
      while ((words[i]?.text ?? "").startsWith("-")) i++;
    } else if (w === "rtk") {
      // A command proxy: rtk <command>, and rtk proxy, err, test, summary or
      // run <command>, run <command>. rtk run -c <string> stops at the -c, so
      // shellString reads it as sh -c.
      i++;
      while ((words[i]?.text ?? "").startsWith("-")) i++;
      const sub = words[i]?.text ?? "";
      if (RTK_RUNS.includes(sub)) i++;
      if (sub === "run") {
        while ((words[i]?.text ?? "").startsWith("-")) {
          if (RTK_C.includes(words[i]?.text ?? "")) return i;
          i++;
        }
      }
    } else if (w === "env" || w === "nice") {
      const wrapIdx = i;
      i++;
      while ((words[i]?.text ?? "").startsWith("-")) {
        const flag = words[i]?.text ?? "";
        if (flag === "--") {
          i++;
          break;
        }
        if (
          w === "env" &&
          (flag === "-S" || flag === "--split-string" ||
            (flag.startsWith("-S") && flag.length > 2) ||
            flag.startsWith("--split-string="))
        ) {
          return wrapIdx;
        }
        if (
          [
            "-u",
            "--unset",
            "-n",
            "--adjustment",
            "-C",
            "--chdir",
          ].includes(flag)
        ) i++;
        i++;
      }
    } else if (w === "timeout") {
      i++;
      while ((words[i]?.text ?? "").startsWith("-")) {
        if (
          ["-s", "-k", "--signal", "--kill-after"].includes(
            words[i]?.text ?? "",
          )
        ) i++;
        i++;
      }
      i++; // the duration
    } else return i;
  }
}

// The folder git runs in for one segment, and the switch or checkout it asks
// for, or null when the segment is not one.
export type GitCall = {
  dir: string;
  sub: string;
  args: Word[];
  raw: boolean;
  workTree?: string;
  gitDir?: string;
};

export function gitCall(
  words: Word[],
  dir: string,
  subs = ["switch", "checkout"],
): GitCall | null {
  let i = skipWrappers(words);
  if (basename(words[i]?.text ?? "") !== "git") return null;
  let raw = false;
  let workTree: string | undefined;
  let gitDir: string | undefined;
  const gitDirEnv = words.slice(0, i).findLast((w) =>
    w.text.startsWith("GIT_DIR=")
  );
  if (gitDirEnv) {
    raw = true;
    if (!gitDirEnv.expands) gitDir = resolve(dir, gitDirEnv.text.slice(8));
  }
  i++;
  for (; i < words.length; i++) {
    const w = words[i] as Word;
    const a = w.text;
    if (a === "-C") {
      const p = words[++i];
      if (!p) return null;
      if (p.expands) raw = true;
      dir = resolve(dir, p.text);
    } else if (
      a === "-c" || a === "--namespace" || a === "--config-env" ||
      a === "--exec-path"
    ) i++;
    else if (a === "--git-dir" || a === "--work-tree") {
      const p = words[++i];
      raw = true;
      if (a === "--work-tree" && p && !p.expands) {
        workTree = resolve(dir, p.text);
      }
      if (a === "--git-dir" && p && !p.expands) {
        gitDir = resolve(dir, p.text);
      }
    } else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) {
      raw = true;
      if (a.startsWith("--work-tree=") && !w.expands) {
        workTree = resolve(dir, a.slice(12));
      }
      if (a.startsWith("--git-dir=") && !w.expands) {
        gitDir = resolve(dir, a.slice(10));
      }
    } else if (a.startsWith("-")) continue;
    else break;
  }
  const sub = words[i]?.text;
  if (!sub || !subs.includes(sub)) return null;
  return { dir, sub, args: words.slice(i + 1), raw, workTree, gitDir };
}

// The top of the main checkout that holds dir, or null when dir is in a
// linked worktree, a bare repository or no repository.
function mainCheckout(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const gd = git(
    dir,
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
    "--is-bare-repository",
    "--show-toplevel",
  );
  if (!gd.ok) return null;
  const [gitDir, common, bare, top] = gd.out.split("\n");
  if (bare === "true" || !top || gitDir !== common) return null;
  return top;
}

// Worktree paths by the branch each holds.
function worktrees(top: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const w of listWorktrees(top)) {
    if (w.branch) map.set(w.branch, w.path);
  }
  return map;
}

function exclude(top: string) {
  if (git(top, "check-ignore", "-q", `${FOLDER}/x`).ok) return;
  const common =
    git(top, "rev-parse", "--path-format=absolute", "--git-common-dir").out;
  mkdirSync(join(common, "info"), { recursive: true });
  appendFileSync(join(common, "info", "exclude"), `${FOLDER}/\n`);
}

// The cap on a fetch of the default branch; each hook that fetches has 20 s.
export const FETCH_MS = 8000;

// origin's default branch, fetched now when origin answers by the deadline:
// its name, its remote-tracking ref and whether the fetch ran. The name comes
// from the clone's origin/HEAD, or from origin when the clone has none. Null
// when there is no origin, or its default branch is not known.
export function freshDefault(
  dir: string,
  deadline: number,
): { name: string; ref: string; fetched: boolean } | null {
  const left = () => Math.max(1, deadline - Date.now());
  const head = git(
    dir,
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  let name = head.ok && head.out.startsWith("origin/") ? head.out.slice(7) : "";
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!name) {
    const ls = spawnSync("git", ["ls-remote", "--symref", "origin", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      timeout: left(),
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    name = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(ls.stdout ?? "")?.[1] ?? "";
  }
  if (!name) return null;
  const ref = `refs/remotes/origin/${name}`;
  const f = deadline > Date.now()
    ? spawnSync("git", [
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/heads/${name}:${ref}`,
    ], {
      cwd: dir,
      timeout: left(),
      stdio: "ignore",
      env,
    })
    : { status: null };
  return { name, ref, fetched: f.status === 0 };
}

const steer = (top: string, why: string) =>
  `hermetic: refused. This command ${why}, and an agent never changes the main checkout's branch. ` +
  `Each branch gets its own worktree: in ${top}, run git worktree add -b <name> ${FOLDER}/<name> <start> for a new branch, ` +
  `or git worktree add ${FOLDER}/<name> <name> for one that exists, then cd into ${FOLDER}/<name> and work there.`;

export const SHELLS = ["sh", "bash", "dash", "zsh"];

// The string a shell runs for this command, past any wrapper: sh -c '<string>'
// (with any shell flags like -l, -e, -o errexit before -c) or rtk run -c '<string>';
// null for any other command.
export function shellString(words: Word[]): string | null {
  const i = skipWrappers(words);
  const a = words[i];
  if (a && SHELLS.includes(basename(a.text))) {
    for (let j = i + 1; j < words.length; j++) {
      const opt = words[j]?.text ?? "";
      if (opt === "--" || opt === "-") break;
      if (
        opt === "-o" || opt === "+o" || opt === "--rcfile" ||
        opt === "--init-file"
      ) {
        j++;
        continue;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(opt)) {
        const next = words[j + 1];
        const cmd = next?.text === "--" ? words[j + 2] : next;
        return cmd?.text ?? null;
      }
      if (!opt.startsWith("-") && !opt.startsWith("+")) break;
    }
    return null;
  }
  if (a && a.text === "env") {
    for (let j = i + 1; j < words.length; j++) {
      const opt = words[j]?.text ?? "";
      if (opt === "--" || !opt.startsWith("-")) break;
      let splitStr: string | null = null;
      let restStart = j + 1;
      if (opt === "-S" || opt === "--split-string") {
        splitStr = words[j + 1]?.text ?? null;
        restStart = j + 2;
      } else if (opt.startsWith("--split-string=")) {
        splitStr = opt.slice(15);
      } else if (opt.startsWith("-S") && opt.length > 2) {
        splitStr = opt.slice(2);
      }
      if (splitStr !== null) {
        const rest = words.slice(restStart).map((w) => quote(w.text)).join(" ");
        return rest ? `${splitStr} ${rest}` : splitStr;
      }
      if (["-u", "--unset", "-C", "--chdir"].includes(opt)) j++;
    }
    return null;
  }
  const b = words[i + 1];
  const c = words[i + 2];
  if (a && b && RTK_C.includes(a.text)) {
    const rtk = words.slice(0, i).findIndex((w) => w.text === "rtk");
    const after = rtk >= 0
      ? words.slice(rtk + 1, i).find((w) => !w.text.startsWith("-"))
      : undefined;
    if (after?.text === "run") {
      return (b.text === "--" ? c?.text : b.text) ?? null;
    }
  }
  return null;
}

export type DirState = {
  dir: string;
  known: boolean;
  chained: boolean;
  wtEnvDrifted: boolean;
  stack: (string | null)[];
  subshells: { dir: string; known: boolean; wtEnvDrifted: boolean }[];
  cases: ("pat" | "body")[];
  created: Set<string>;
};

export const initDir = (cwd: string, known = true): DirState => ({
  dir: cwd,
  known,
  chained: true,
  wtEnvDrifted: false,
  stack: [],
  subshells: [],
  cases: [],
  created: new Set(),
});

export function enterSeg(state: DirState, prevSep: string): void {
  if (!CHAIN.includes(prevSep)) state.chained = false;
  const inCase = state.cases[state.cases.length - 1];
  if (prevSep === "(") {
    if (inCase !== "pat") {
      state.subshells.push({
        dir: state.dir,
        known: state.known,
        wtEnvDrifted: state.wtEnvDrifted,
      });
    }
  } else if (prevSep === ")") {
    if (inCase === "pat") {
      state.cases[state.cases.length - 1] = "body";
    } else {
      const saved = state.subshells.pop();
      if (saved) {
        state.dir = saved.dir;
        state.known = saved.known;
        state.wtEnvDrifted = saved.wtEnvDrifted;
      }
    }
  } else if (prevSep === ";;" && state.cases.length > 0) {
    state.cases[state.cases.length - 1] = "pat";
  }
}

function stepWtEnv(state: DirState, words: Word[]): boolean {
  const first = words[0]?.text ?? "";
  if (first === "source" || first === "." || first === "eval") {
    state.wtEnvDrifted = true;
    return true;
  }
  if (
    first === "export" || first === "unset" || first === "declare" ||
    first === "typeset"
  ) {
    for (const w of words.slice(1)) {
      if (w.text.startsWith("-") && !w.expands) continue;
      if (w.expands || isWtEnvVar(w.text.split("=")[0] ?? "")) {
        state.wtEnvDrifted = true;
      }
    }
    return true;
  }
  if (
    words.length > 0 &&
    words.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text))
  ) {
    for (const w of words) {
      const name = w.text.slice(0, w.text.indexOf("="));
      if (isWtEnvVar(name)) state.wtEnvDrifted = true;
    }
    return true;
  }
  return false;
}

// Updates state for mkdir, cd, pushd or popd; returns true when words was one.
export function stepDir(
  state: DirState,
  words: Word[],
  _prevSep = "",
  sepAfter = "",
): boolean {
  const mkIdx = skipWrappers(words);
  if (basename(words[mkIdx]?.text ?? "") === "mkdir") {
    if (sepAfter !== "||") {
      let parents = false;
      let endOpts = false;
      const dirs: string[] = [];
      const args = words.slice(mkIdx + 1);
      for (let j = 0; j < args.length; j++) {
        const w = args[j] as Word;
        if (!endOpts && w.text === "--") {
          endOpts = true;
          continue;
        }
        if (!endOpts && w.text.startsWith("-") && w.text.length > 1) {
          if (w.text === "--parents") parents = true;
          else if (w.text === "-m" || w.text === "--mode") j++;
          else if (!w.text.startsWith("--")) {
            const flags = w.text.slice(1);
            if (flags.includes("p")) parents = true;
            const mIdx = flags.indexOf("m");
            if (mIdx >= 0 && mIdx === flags.length - 1) j++;
          }
          continue;
        }
        if (!w.expands) dirs.push(w.text);
      }
      for (const d of dirs) {
        if (!state.known && !isAbsolute(d)) continue;
        let abs = resolve(state.dir, d);
        if (parents) {
          while (!state.created.has(abs)) {
            state.created.add(abs);
            const up = dirname(abs);
            if (up === abs) break;
            abs = up;
          }
        } else {
          const parent = dirname(abs);
          if (existsSync(parent) || state.created.has(parent)) {
            state.created.add(abs);
          }
        }
      }
    }
    return true;
  }
  if (words[0]?.text === "popd" && words.length === 1) {
    const back = state.stack.pop();
    if (back === undefined || back === null) {
      state.chained = false;
      state.known = false;
    } else {
      state.dir = back;
      state.known = true;
    }
    return true;
  }
  if (words[0]?.text === "pushd") {
    state.stack.push(state.known ? state.dir : null);
  }
  if (
    (words[0]?.text === "cd" || words[0]?.text === "pushd") &&
    words.length <= 2
  ) {
    const p = words[1];
    if (p && !p.expands && p.text !== "-") {
      const to = state.known || isAbsolute(p.text)
        ? resolve(state.dir, p.text)
        : null;
      if (to !== null && (existsSync(to) || state.created.has(to))) {
        state.dir = to; // a cd that fails leaves the folder as it was
        state.known = true;
      }
    } else {
      state.chained = false;
      state.known = false;
    }
    return true;
  }
  return false;
}
export const KEYWORDS = [
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
];
// Separators after which the next command runs in the same shell, in order.
export const CHAIN = ["", "&&", "||", ";", "\n"];

const looksLikeSwitch = (s: string) =>
  /(^|[\s;&|(`]|\$\()(\S*\/)?git(\s+\S+)*\s+(checkout|switch)(\s|$)/.test(s);

export function decide(
  command: string,
  cwd: string,
  options: Options = {},
): Decision {
  const ctx: WtExecContext = { pendingMade: [], wtEnvDrifted: false };
  const d = decideInner(command, cwd, options, ctx, true);
  if (d.kind === "pass" && options.who && ctx.pendingMade.length > 0) {
    noteMade(
      options.who.session,
      ctx.pendingMade[ctx.pendingMade.length - 1] as string,
    );
  }
  return d;
}

function decideInner(
  command: string,
  cwd: string,
  options: Options,
  ctx: WtExecContext,
  initialKnown: boolean,
): Decision {
  options = { ...options, cwd: options.cwd ?? cwd };
  const deadline = options.deadline ?? Date.now() + 5000;
  const segs = segments(command);
  if (!segs) {
    // An open quote: a shell would refuse it too, unless it reads more.
    const top = !guardOff(cwd) && looksLikeSwitch(command)
      ? mainCheckout(cwd)
      : null;
    return top
      ? {
        kind: "refuse",
        message: steer(top, "could not be read, and may change the branch"),
      }
      : PASS;
  }
  const state = initDir(cwd, initialKnown);
  state.wtEnvDrifted = ctx.wtEnvDrifted;
  for (const [index, seg] of segs.entries()) {
    const prevSep = index > 0 ? segs[index - 1]?.sepAfter ?? "" : "";
    enterSeg(state, prevSep);
    const { dir, known, chained } = state;
    let k = 0;
    while (KEYWORDS.includes(seg.words[k]?.text ?? "")) k++;
    const words = seg.words.slice(k);
    if (words[0]?.text === "case") state.cases.push("pat");
    else if (words[0]?.text === "esac" && state.cases.length > 0) {
      state.cases.pop();
    }
    if (setsOptOut(seg.writes, words, dir, known)) {
      return { kind: "refuse", barrier: true, message: optOutMessage };
    }
    for (const w of [...seg.writes, ...words]) {
      for (const s of w.substs ?? []) {
        const subCtx: WtExecContext = {
          pendingMade: [],
          baseEnv: ctx.baseEnv,
          wtEnvDrifted: state.wtEnvDrifted,
        };
        const sub = decideInner(
          s,
          dir,
          { ...options, rewrite: false },
          subCtx,
          known,
        );
        if (sub.kind === "refuse") return sub;
        ctx.pendingMade.push(...subCtx.pendingMade);
      }
    }
    if (words.length) {
      const wtDecision = decideWt(
        words,
        dir,
        known,
        deadline,
        {
          pendingMade: ctx.pendingMade,
          baseEnv: ctx.baseEnv,
          wtEnvDrifted: state.wtEnvDrifted,
        },
        options.cwd,
      );
      if (wtDecision && wtDecision.kind !== "pass") return wtDecision;
    }
    if (options.who) {
      const stop = barrier(seg.writes, words, dir, known, options);
      if (stop) return stop;
    }
    if (!words.length) continue;
    if (stepDir(state, words, prevSep, seg.sepAfter)) continue;
    if (stepWtEnv(state, words)) continue;
    // sh -c '<command>': decide on the inner command.
    const innerCmd = shellString(words);
    if (innerCmd !== null) {
      const shIdx = skipWrappers(words);
      const wrap = extractWrapperEnv(words, shIdx, dir, known, ctx.baseEnv);
      const innerCtx: WtExecContext = {
        pendingMade: [],
        baseEnv: wrap.env,
        wtEnvDrifted: state.wtEnvDrifted || wrap.envFailed ||
          words[shIdx]?.text === "env",
      };
      const inner = decideInner(
        innerCmd,
        wrap.dir,
        options,
        innerCtx,
        wrap.known,
      );
      if (inner.kind === "refuse" && inner.barrier) return inner;
      if (inner.kind !== "pass") {
        return {
          kind: "refuse",
          message:
            "hermetic: refused. The command inside the shell's -c changes the main checkout's branch, which an agent never does. Run the git command on its own, so it can become a worktree.",
        };
      }
      ctx.pendingMade.push(...innerCtx.pendingMade);
      continue;
    }
    const call = gitCall(words, dir);
    if (!call) continue;
    let top: string | null = null;
    if (call.gitDir) {
      if (guardOff(call.workTree ?? call.gitDir)) continue;
      const at = place(call.gitDir, options.deadline ?? Date.now() + 5000);
      top = at?.main ? at.top : null;
    } else {
      if (guardOff(call.workTree ?? call.dir)) continue;
      top = mainCheckout(call.dir);
    }
    if (!top) {
      // A switch in a linked worktree changes that worktree's files.
      const checkDirs = call.workTree ? [call.dir, call.workTree] : [call.dir];
      const stop = options.who &&
        judge(checkDirs, options as Options & { who: Holder });
      if (stop) return stop;
      continue;
    }
    const ask = readArgs(
      call.sub as "switch" | "checkout",
      call.args,
      call.dir,
    );
    if (ask.kind === "none") {
      // git checkout <paths> restores files in the main checkout.
      const restores = call.sub === "checkout" &&
        !call.args.some((w) => w.text === "-h" || w.text === "--help") &&
        call.args.some((w) => w.text === "--" || !w.text.startsWith("-"));
      const checkDirs = call.workTree ? [call.dir, call.workTree] : [call.dir];
      const stop = restores && options.who &&
        judge(checkDirs, options as Options & { who: Holder });
      if (stop) return stop;
      continue;
    }
    if (call.raw) {
      return {
        kind: "refuse",
        message: steer(
          top,
          "names its repository through --git-dir, --work-tree or a value the shell expands",
        ),
      };
    }
    if (ask.kind === "other") {
      return { kind: "refuse", message: steer(top, ask.why) };
    }
    if (!chained || !CHAIN.includes(seg.sepAfter)) {
      return {
        kind: "refuse",
        message: steer(
          top,
          "changes the branch inside a pipe, a background job or a subshell, which this guard cannot rewrite",
        ),
      };
    }
    if (options.rewrite === false) {
      return {
        kind: "refuse",
        message: steer(top, "changes the main checkout's branch"),
      };
    }
    const done = rewrite(top, ask, options);
    if (done.kind !== "rewrite") return done;
    const start = (words[0] as Word).at;
    return {
      ...done,
      command: command.slice(0, start) + done.command +
        command.slice(seg.end),
    };
  }
  return PASS;
}

// The command guard: the files a simple command changes, judged as the write
// guard judges a write. Each name below is a command whose targets it reads
// from its words; any other command passes, as do targets the shell expands.
const READS_ONLY_GIT = [
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "fetch",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "grep",
  "blame",
  "describe",
  "shortlog",
  "reflog",
  "cat-file",
  "show-ref",
  "for-each-ref",
  "check-ignore",
  "check-ref-format",
  "merge-base",
  "rev-list",
  "help",
  "version",
  "var",
  "config",
  "remote",
  "branch",
  "tag",
  "push",
  "notes",
  "gc",
  "prune",
  "count-objects",
  "fsck",
  "archive",
  "bundle",
  "clone",
  "init",
  "name-rev",
  "whatchanged",
  "range-diff",
  "cherry",
  "verify-commit",
  "verify-tag",
  "switch",
  "checkout",
];
// Commands that change every path they name.
const CHANGES_ALL = [
  "rm",
  "rmdir",
  "unlink",
  "touch",
  "mkdir",
  "truncate",
  "shred",
  "tee",
  "mv",
];
// Commands that change only the last path they name, or their -t folder.
const CHANGES_LAST = ["cp", "ln", "install", "rsync"];
// Commands whose first word after the flags is a mode or an owner.
const CHANGES_AFTER_FIRST = ["chmod", "chown", "chgrp"];
// Flags that take the next word as their value, by command.
const VALUE_FLAGS: Record<string, string[]> = {
  touch: ["-d", "--date", "-r", "--reference", "-t"],
  mkdir: ["-m", "--mode"],
  truncate: ["-s", "--size", "-r", "--reference"],
  install: ["-m", "--mode", "-o", "--owner", "-g", "--group", "-S", "--suffix"],
  cp: ["-S", "--suffix"],
  mv: ["-S", "--suffix"],
  ln: ["-S", "--suffix"],
  shred: ["-n", "--iterations", "-s", "--size"],
  rsync: ["-e", "--rsh", "--exclude", "--include", "--filter", "-f"],
  sed: ["-e", "--expression", "-f", "--file", "-l", "--line-length"],
};

function targets(
  words: Word[],
  dir: string,
  known: boolean,
): string[] {
  const at = (w: Word | undefined): string | null => {
    if (!w || w.expands) return null;
    if (isAbsolute(w.text)) return w.text;
    return known ? resolve(dir, w.text) : null;
  };
  const i = skipWrappers(words);
  const cmd = basename(words[i]?.text ?? "");
  const args = words.slice(i + 1);
  if (cmd === "git") {
    // GIT_WORK_TREE / GIT_DIR before git name the worktree / repo it changes.
    const envTree = words.slice(0, i).findLast((w) =>
      w.text.startsWith("GIT_WORK_TREE=")
    );
    const tree = envTree
      ? at({ ...envTree, text: envTree.text.slice(14) })
      : undefined;
    if (tree === null) return [];
    const envDir = words.slice(0, i).findLast((w) =>
      w.text.startsWith("GIT_DIR=")
    );
    const gdir = envDir
      ? at({ ...envDir, text: envDir.text.slice(8) })
      : undefined;
    if (gdir === null) return [];
    return gitTargets(args, dir, known, tree, gdir);
  }
  if (cmd === "find") {
    // find -delete, or -exec with a command that changes what it names,
    // changes under each folder it starts from.
    const changes = args.some((w, j) =>
      w.text === "-delete" ||
      (["-exec", "-execdir", "-ok", "-okdir"].includes(w.text) &&
        CHANGES_ALL.includes(basename(args[j + 1]?.text ?? "")))
    );
    if (!changes) return [];
    let j = 0;
    while (["-H", "-L", "-P"].includes(args[j]?.text ?? "")) j++;
    const starts: Word[] = [];
    for (; j < args.length; j++) {
      const t = (args[j] as Word).text;
      if (t.startsWith("-") || t === "(" || t === "!") break;
      starts.push(args[j] as Word);
    }
    const from = starts.length
      ? starts
      : [{ text: ".", expands: false, at: 0 }];
    return from.map(at).filter((p): p is string => p !== null);
  }
  if (cmd === "tar" || cmd === "unzip" || cmd === "patch") {
    // Each writes into its -C, -d or --directory folder, or else here.
    const flag = cmd === "tar" ? "-C" : "-d";
    let into: Word = { text: ".", expands: false, at: 0 };
    let reads = false;
    for (let j = 0; j < args.length; j++) {
      const w = args[j] as Word;
      if (w.text === flag || w.text === "--directory") {
        into = args[++j] ?? into;
      } else if (w.text.startsWith("--directory=")) {
        into = { ...w, text: w.text.slice(12) };
      } else if (cmd === "tar" && j === 0 && !w.text.startsWith("-")) {
        reads = !w.text.includes("x"); // tar xf: the old form's first word
      } else if (cmd === "tar" && /^-[a-zA-Z]*$/.test(w.text)) {
        if (/[ctr]/.test(w.text) && !w.text.includes("x")) reads = true;
      } else if (cmd === "tar" && /^--(create|list|append)$/.test(w.text)) {
        reads = true;
      } else if (cmd === "unzip" && /^-[a-zA-Z]*[ltvz]/.test(w.text)) {
        reads = true;
      } else if (cmd === "patch" && w.text === "--dry-run") reads = true;
    }
    if (reads) return [];
    const p = at(into);
    return p === null ? [] : [p];
  }
  if (cmd === "perl") {
    // perl -i changes the files it reads; its script is -e's value or the
    // first word.
    let inPlace = false;
    let script = false;
    const plain: Word[] = [];
    for (let j = 0; j < args.length; j++) {
      const t = (args[j] as Word).text;
      if (t === "--") {
        plain.push(...args.slice(j + 1));
        break;
      }
      if (!t.startsWith("-") || t === "-") {
        plain.push(args[j] as Word);
        continue;
      }
      for (const ch of t.slice(1)) {
        if (ch === "i") {
          inPlace = true;
          break; // the rest of the word is the backup's suffix
        }
        if (ch === "e" || ch === "E") {
          script = true;
          j++;
          break;
        }
      }
    }
    if (!inPlace) return [];
    return (script ? plain : plain.slice(1)).map(at).filter((p): p is string =>
      p !== null
    );
  }
  // The words that are not flags, and the -t folder if there is one.
  const values = VALUE_FLAGS[cmd] ?? [];
  const plain: Word[] = [];
  let folder: Word | undefined;
  let script = false; // sed's script came through -e or -f
  let inPlace = false;
  for (let j = 0; j < args.length; j++) {
    const w = args[j] as Word;
    if (w.text === "--") {
      plain.push(...args.slice(j + 1));
      break;
    }
    if (
      (w.text === "-t" && cmd !== "touch") || w.text === "--target-directory"
    ) {
      folder = args[++j];
    } else if (w.text.startsWith("--target-directory=")) {
      folder = { ...w, text: w.text.slice(19) };
    } else if (values.includes(w.text)) {
      if (
        cmd === "sed" && ["-e", "--expression", "-f", "--file"].includes(w.text)
      ) {
        script = true;
      }
      j++;
    } else if (w.text.startsWith("-") && w.text !== "-") {
      if (
        cmd === "sed" &&
        (/^-[a-zA-Z]*i/.test(w.text) || w.text.startsWith("--in-place"))
      ) {
        inPlace = true;
      }
      if (cmd === "sed" && /^(-e|-f|--expression=|--file=)/.test(w.text)) {
        script = true;
      }
    } else plain.push(w);
  }
  let named: (Word | undefined)[] = [];
  if (CHANGES_ALL.includes(cmd)) {
    named = folder && cmd === "mv" ? [...plain, folder] : plain;
  } else if (CHANGES_LAST.includes(cmd)) {
    named = folder
      ? [folder]
      : plain.length > 1
      ? [plain[plain.length - 1]]
      : [];
  } else if (CHANGES_AFTER_FIRST.includes(cmd)) named = plain.slice(1);
  else if (cmd === "sed" && inPlace) named = script ? plain : plain.slice(1);
  else if (cmd === "dd") {
    named = args.filter((w) => w.text.startsWith("of=")).map((w) => ({
      ...w,
      text: w.text.slice(3),
    }));
  }
  return named.map(at).filter((p): p is string => p !== null);
}

// The folders a git command changes: its worktree, unless it only reads, or
// the worktree git worktree remove or move names.
function gitTargets(
  args: Word[],
  dir: string,
  known: boolean,
  tree?: string,
  initGitDir?: string,
): string[] {
  let where: string | null = known ? dir : null;
  let gitDir: string | undefined = initGitDir;
  let i = 0;
  for (; i < args.length; i++) {
    const w = args[i] as Word;
    if (w.text === "-C") {
      const p = args[++i];
      if (!p || p.expands) where = null;
      else if (isAbsolute(p.text)) where = p.text;
      else where = where === null ? null : resolve(where, p.text);
    } else if (w.text === "--work-tree") {
      const p = args[++i];
      where = !p || p.expands ? null : resolve(where ?? "/", p.text);
    } else if (w.text.startsWith("--work-tree=")) {
      const p = w.text.slice(12);
      where = w.expands ? null : resolve(where ?? "/", p);
    } else if (w.text === "--git-dir") {
      const p = args[++i];
      gitDir = !p || p.expands ? undefined : resolve(where ?? "/", p.text);
    } else if (w.text.startsWith("--git-dir=")) {
      const p = w.text.slice(10);
      gitDir = w.expands ? undefined : resolve(where ?? "/", p);
    } else if (
      w.text === "-c" || w.text === "--namespace" || w.text === "--config-env"
    ) i++;
    else if (!w.text.startsWith("-")) break;
  }
  const sub = args[i]?.text ?? "";
  const verb = args[i + 1]?.text ?? "";
  if (sub === "stash" && ["list", "show"].includes(verb)) return [];
  if (sub === "submodule" && ["status", "summary"].includes(verb)) return [];
  // git symbolic-ref <ref> reads a ref; with a second ref it points HEAD or
  // another ref elsewhere, and with -d/--delete (down to --del) it deletes one.
  if (sub === "symbolic-ref") {
    const rest = args.slice(i + 1);
    let seenDash = false;
    const named: Word[] = [];
    let deletes = false;
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k] as Word;
      if (w.expands) {
        named.push(w);
        continue;
      }
      if (!seenDash && w.text === "--") {
        seenDash = true;
        continue;
      }
      if (!seenDash && (w.text === "-m" || w.text === "--message")) {
        k++;
        continue;
      }
      if (!seenDash && w.text.startsWith("--message=")) continue;
      if (!seenDash && w.text.startsWith("-")) {
        if (
          /^-[^-]*d/.test(w.text) ||
          (w.text.startsWith("--del") && "--delete".startsWith(w.text))
        ) deletes = true;
        continue;
      }
      named.push(w);
    }
    if (named.length === 1 && !named[0]?.expands && !deletes) return [];
    return gitDir ? [gitDir] : where === null ? [] : [where];
  }
  if (sub === "worktree") {
    const verb = args[i + 1]?.text ?? "";
    if (verb !== "remove" && verb !== "move") return [];
    const p = args.slice(i + 2).find((w) => !w.text.startsWith("-"));
    if (!p || p.expands || where === null && !isAbsolute(p.text)) return [];
    return [resolve(where ?? "/", p.text)];
  }
  if (!sub || READS_ONLY_GIT.includes(sub)) return [];
  if (tree) return [tree];
  if (gitDir) return [gitDir];
  return where === null ? [] : [where];
}

function judge(
  paths: string[],
  options: Options & { who: Holder },
): Decision | null {
  for (const p of paths) {
    const v = guard(p, options.who, options);
    if (v.kind === "deny") {
      return { kind: "refuse", message: v.message, barrier: true };
    }
  }
  return null;
}

// What one simple command may not do for this session: change files outside
// its own worktree, or take a worktree back from another live session.
// Git's options before its subcommand that take the next word as a value.
const GIT_VALUED = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
];
const CONFIG_READS = [
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
  "get",
  "list",
];

// Whether a simple command sets hermetic.guard: through git -c or
// --config-env, through git config, or by writing a git config file itself.
function setsOptOut(
  writes: Word[],
  words: Word[],
  dir: string,
  known: boolean,
): boolean {
  if (
    words.some((w) =>
      /^GIT_CONFIG_PARAMETERS=.*hermetic\.guard/i.test(w.text) ||
      /^GIT_CONFIG_KEY_\d+=hermetic\.guard$/i.test(w.text)
    )
  ) return true;
  const i = skipWrappers(words);
  if (basename(words[i]?.text ?? "") === "git") {
    const key = (t: string) => t.toLowerCase().split("=")[0] === KEY;
    let j = i + 1;
    for (; j < words.length; j++) {
      const t = (words[j] as Word).text;
      if (!t.startsWith("-")) break;
      const v = t.startsWith("--config-env=") ? t.slice(13) : null;
      if (v !== null && key(v)) return true;
      if (t.startsWith("-c") && t.length > 2 && key(t.slice(2))) return true;
      if (GIT_VALUED.includes(t)) {
        const next = words[++j]?.text ?? "";
        if ((t === "-c" || t === "--config-env") && key(next)) return true;
      }
    }
    if (words[j]?.text === "config") {
      const args = words.slice(j + 1).map((w) => w.text);
      if (args.some((a) => ["-e", "--edit", "edit"].includes(a))) return true;
      if (
        args.some((a) => a.toLowerCase() === KEY) &&
        !args.some((a) => CONFIG_READS.includes(a))
      ) return true;
    }
  }
  const paths = [
    ...writes.filter((w) => !w.expands).map((w) =>
      isAbsolute(w.text) ? w.text : known ? resolve(dir, w.text) : null
    ).filter((p): p is string => p !== null),
    ...targets(words, dir, known),
  ];
  return paths.some(isGitConfig);
}

function barrier(
  writes: Word[],
  words: Word[],
  dir: string,
  known: boolean,
  options: Options,
): Decision | null {
  const who = options.who as Holder;
  const leftover = removal(words, dir, known, options);
  if (leftover) return leftover;
  const paths = [
    ...writes.map((w) =>
      w.expands
        ? null
        : isAbsolute(w.text)
        ? w.text
        : known
        ? resolve(dir, w.text)
        : null
    ).filter((p): p is string => p !== null),
    ...(leftover === null ? [] : targets(words, dir, known)),
  ];
  return judge(paths, { ...options, who });
}

// git worktree remove on a leftover worktree: null when it may go (unlocked,
// without --force, and no uncommitted, untracked or ignored files), else a
// refusal naming the command the person runs. Undefined for any other command
// or the main checkout.
function removal(
  words: Word[],
  dir: string,
  known: boolean,
  options: Options,
): Decision | null | undefined {
  const g = skipWrappers(words);
  if (basename(words[g]?.text ?? "") !== "git") return undefined;
  let where: string | null = known ? dir : null;
  let gitDir: string | undefined;
  const envDir = words.slice(0, g).findLast((w) =>
    w.text.startsWith("GIT_DIR=")
  );
  if (envDir) {
    const raw = envDir.text.slice(8);
    if (!envDir.expands && (known || isAbsolute(raw))) {
      gitDir = resolve(dir, raw);
    }
  }
  let i = g + 1;
  for (; i < words.length; i++) {
    const w = words[i] as Word;
    if (w.text === "-C") {
      const p = words[++i];
      where = !p || p.expands || where === null && !isAbsolute(p.text)
        ? null
        : resolve(where ?? "/", p.text);
    } else if (w.text === "--git-dir") {
      const p = words[++i];
      gitDir = !p || p.expands || where === null && !isAbsolute(p.text)
        ? undefined
        : resolve(where ?? "/", p.text);
    } else if (w.text.startsWith("--git-dir=")) {
      const p = w.text.slice(10);
      gitDir = w.expands || where === null && !isAbsolute(p)
        ? undefined
        : resolve(where ?? "/", p);
    } else if (GIT_VALUED.includes(w.text)) i++;
    else if (!w.text.startsWith("-")) break;
  }
  if (words[i]?.text !== "worktree" || words[i + 1]?.text !== "remove") {
    return undefined;
  }
  const rest = words.slice(i + 2);
  let seenDash = false;
  let forced = false;
  let named: Word | undefined;
  for (const w of rest) {
    if (!seenDash && w.text === "--") {
      seenDash = true;
      continue;
    }
    if (!seenDash && w.text.startsWith("-") && !w.expands) {
      if (w.text === "--force" || /^-[^-]*f/.test(w.text)) forced = true;
      continue;
    }
    if (!named) named = w;
  }
  if (!named) return undefined;
  if (named.expands || (where === null && !isAbsolute(named.text))) {
    return {
      kind: "refuse",
      barrier: true,
      message:
        "hermetic: refused. An agent removes only a named, clean leftover worktree, never a path the shell expands or whose folder is unknown.",
    };
  }
  const path = resolve(where ?? "/", named.text);
  const trees = listWorktrees(gitDir ?? where ?? dir, options.deadline);
  if (!trees.length) return undefined;
  const main = trees[0]?.path ?? "";
  const entry = trees.find((w) => {
    if (w.path === path) return true;
    try {
      return realpathSync(w.path) === realpathSync(path);
    } catch {
      return false;
    }
  }) ?? null;
  if (!entry || entry.path === main || guardOff(entry.path)) return undefined;
  if (!existsSync(entry.path)) return null;
  const userLocked = entry.locked;
  const status = git(
    entry.path,
    "status",
    "--porcelain",
    "--untracked-files=all",
  );
  const why = forced
    ? "--force throws away what is in it"
    : userLocked
    ? "it is locked"
    : !status.ok
    ? "git cannot read its state"
    : status.out
    ? "it holds uncommitted or untracked files"
    : "";
  if (!why) return null;
  const force = userLocked ? "--force --force" : "--force";
  return {
    kind: "refuse",
    barrier: true,
    message:
      `hermetic: refused. An agent removes only a clean leftover worktree, and ${entry.path} is not one: ${why}. ` +
      `Removing it is the person's call. If they want it gone, ask them to run this in their own terminal: git -C ${
        quote(main)
      } worktree remove ${force} ${quote(entry.path)}`,
  };
}

function rewrite(
  top: string,
  ask: Extract<Ask, { kind: "new" | "branch" }>,
  options: Options,
): Decision {
  const name = ask.name;
  const current = git(top, "branch", "--show-current").out;
  // Already on it: git switch main on main is a no-op, while -B/-C resets it.
  if (name === current && ask.kind === "branch") return PASS;
  if (name === current && ask.kind === "new" && ask.force) {
    return {
      kind: "refuse",
      message: steer(top, `resets ${name} in the main checkout`),
    };
  }
  if (!git(top, "check-ref-format", "--branch", name).ok) return PASS; // git refuses it itself
  if (
    ask.kind === "new" && !ask.force &&
    git(top, "show-ref", "--verify", "--quiet", `refs/heads/${name}`).ok
  ) return PASS; // git refuses to make a branch that exists
  if (
    ask.kind === "new" && ask.start &&
    !git(top, "rev-parse", "--verify", "--quiet", `${ask.start}^{commit}`).ok
  ) return PASS; // git refuses a start point it cannot find
  // A new branch from the local default branch, named or, with no start
  // point, checked out, starts at origin's default branch as fetched now, or
  // as last fetched when origin does not answer. Another start point may be
  // a stack's parent, so it stays as git would take it.
  let fresh = "";
  if (ask.kind === "new" && (!ask.track || ask.track === "--no-track")) {
    const head = git(
      top,
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    );
    const knownName = head.ok && head.out.startsWith("origin/")
      ? head.out.slice(7)
      : "";
    const mightFetch = !knownName ||
      (ask.start
        ? ask.start === knownName || ask.start === `origin/${knownName}`
        : current === knownName);
    const d = mightFetch ? freshDefault(top, Date.now() + FETCH_MS) : null;
    if (
      d && (ask.start ? ask.start === d.name : current === d.name) &&
      git(top, "rev-parse", "--verify", "--quiet", `${d.ref}^{commit}`).ok
    ) {
      ask = { ...ask, start: d.ref };
      fresh = d.fetched
        ? ` It starts at origin/${d.name}, fetched just now.`
        : ` It starts at origin/${d.name} as last fetched, since origin did not answer.`;
    }
  }
  const open = worktrees(top).get(name);
  if (open) {
    return {
      kind: "refuse",
      message:
        `hermetic: refused. Branch ${name} is already open in the worktree ${open}. Work there: cd ${
          quote(open)
        }.`,
    };
  }
  const path = join(top, FOLDER, name);
  if (existsSync(path)) {
    return {
      kind: "refuse",
      message: steer(
        top,
        `would need the folder ${path}, which already exists`,
      ),
    };
  }
  exclude(top);
  try {
    sweep(top, { fetch: false, deadline: Date.now() + 2000 }); // landed worktrees go first
  } catch {
    // a broken cleanup never stops the worktree from being made
  }
  // A new branch is made in a detached worktree first, so a worktree git
  // cannot write leaves no branch behind.
  const add = ["git", "-C", top, "worktree", "add", "--quiet"];
  const then: string[] = [];
  if (ask.kind === "new") {
    add.push("--detach", path);
    if (ask.start) add.push(ask.start);
    const make = ["git", "-C", path, "switch", "--quiet"];
    if (ask.track) make.push(ask.track);
    make.push(ask.force ? "-C" : "-c", name);
    // The worktree already sits at the start point. Tracking needs its name
    // again, which is a branch, so it reads the same from the worktree.
    // With no start point, git tracks the branch the main checkout is on.
    const from = ask.start ?? current;
    if (ask.track && from) make.push(from);
    // A branch git refuses here takes its new worktree with it.
    // A branch git refuses here takes its new worktree with it, and the empty
    // folders a nested name made.
    const parents: string[] = [];
    for (let d = dirname(path); d !== join(top, FOLDER); d = dirname(d)) {
      parents.push(d);
    }
    const undo = [
      `git -C ${quote(top)} worktree remove ${quote(path)}`,
      ...parents.map((d) => `rmdir ${quote(d)} 2>/dev/null`),
    ].join("; ");
    then.push(`{ ${make.map(quote).join(" ")} || { ${undo}; exit 1; }; }`);
  } else add.push(path, name);
  const tool = options.worktreeTool ?? "your coding agent's own worktree tool";
  const cannot =
    `hermetic: this shell cannot make the worktree ${path}, so nothing ran and the main checkout stays on ${
      current || "its commit"
    }. If git's error above says it cannot write there, as under a sandbox, make a worktree with ${tool}, then run this command again inside it, where a branch change runs as written.`;
  // exit, not false: the rest of the command must not run in the main checkout.
  const command = [
    `{ ${add.map(quote).join(" ")} || { printf '%s\\n' ${
      quote(cannot)
    } >&2; exit 1; }; }`,
    ...then,
    `cd ${quote(path)}`,
  ].join(" && ");
  const dirty = git(top, "status", "--porcelain").out !== "";
  if (options.who) noteMade(options.who.session, path);
  const message =
    `hermetic: an agent never changes the main checkout's branch, so this command was rewritten. ` +
    `It makes the worktree ${path} on branch ${name} and moves the shell there; the main checkout stays on ${
      current || "its commit"
    }. ` +
    `Read and edit files under ${path} from now on, and run git there or as git -C ${
      quote(path)
    } <command>; a command in the main checkout is refused.` + fresh +
    (dirty
      ? " The main checkout's uncommitted changes stayed there; they are not in the new worktree."
      : "");
  return { kind: "rewrite", command, message };
}
