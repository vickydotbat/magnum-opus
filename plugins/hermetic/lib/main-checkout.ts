// The decision behind hermetic's main-checkout hook, for any coding agent: an
// agent never changes the branch of the main checkout. A command that would is
// rewritten to add a worktree for that branch under .worktrees/ and cd into
// it, or refused with the same steer when it cannot be rewritten safely.
// It reads the command's form and the repository's state, nothing else.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { sweep } from "./sweep.ts";

// What the agent's own coding agent offers when its shell cannot write a
// worktree, as under Claude Code's sandbox: the words that name its worktree
// tool.
export type Options = { worktreeTool?: string };

export type Decision =
  | { kind: "pass" }
  | { kind: "rewrite"; command: string; message: string }
  | { kind: "refuse"; message: string };

const PASS: Decision = { kind: "pass" };
const FOLDER = ".worktrees";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

export const quote = (s: string) =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

// A shell word, flagged when the shell would expand any part of it, with
// where it starts in the source.
export type Word = { text: string; expands: boolean; at: number };
// One simple command: its words, the separator after it, and where it ends
// in the source, so a rewrite can keep the rest of the command as written.
export type Segment = {
  words: Word[];
  sepAfter: string;
  end: number;
  // Each redirect's operator, such as > or 2>>, and its target.
  redirects?: { op: string; target: Word }[];
};

const SEPS = ["&&", "||", ";;", "|&", ";", "|", "&", "\n", "(", ")"];

// Splits a command into simple commands. Heredoc bodies are skipped, and a
// backslash before a newline joins the lines, as the shell does. Null when
// a quote is left open.
export function segments(src: string): Segment[] | null {
  const out: Segment[] = [];
  let words: Word[] = [];
  let end = 0;
  const heredocs: { tag: string; tabs: boolean }[] = [];
  let redirects: { op: string; target: Word }[] = [];
  const close = (sep: string) => {
    // An opening bracket is kept even with no words before it, so a command
    // after it is known to run in a subshell.
    if (words.length || redirects.length || sep === "(") {
      out.push({ words, sepAfter: sep, end, redirects });
    }
    words = [];
    redirects = [];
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
      redirects.push({ op: redirect[1] ?? "", target: target.word });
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

function readWord(
  src: string,
  i: number,
): { word: Word; next: number } | null {
  let text = "";
  let expands = false;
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
        if (src[i] === "\\" && i + 1 < src.length) i++;
        else if (src[i] === "$" || src[i] === "`") expands = true;
        text += src[i];
        i++;
      }
      if (i >= src.length) return null;
      i++;
    } else if (d === "\\") {
      if (src[i + 1] !== "\n") text += src[i + 1] ?? "";
      i += 2;
    } else {
      if ("$`*?[".includes(d) || (d === "~" && i === first)) expands = true;
      if (d === "`") {
        // A backtick substitution can hold spaces too.
        const close = src.indexOf("`", i + 1);
        if (close < 0) return null;
        text += src.slice(i, close + 1);
        i = close;
      } else if (d === "$" && src[i + 1] === "(") {
        // A command substitution can hold spaces: take it whole.
        let depth = 0;
        for (; i < src.length; i++) {
          text += src[i];
          if (src[i] === "(") depth++;
          if (src[i] === ")" && --depth === 0) break;
        }
        if (i >= src.length) return null;
      } else text += d;
      i++;
    }
  }
  return { word: { text, expands, at: first }, next: i };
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
function branchNamed(dir: string, name: string): boolean {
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
      i++;
      while ((words[i]?.text ?? "").startsWith("-")) {
        if (["-u", "-n", "-C", "--chdir"].includes(words[i]?.text ?? "")) i++;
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
};

export function gitCall(
  words: Word[],
  dir: string,
  subs = ["switch", "checkout"],
): GitCall | null {
  let i = skipWrappers(words);
  if (basename(words[i]?.text ?? "") !== "git") return null;
  i++;
  let raw = false;
  for (; i < words.length; i++) {
    const a = (words[i] as Word).text;
    if (a === "-C") {
      const p = words[++i];
      if (!p) return null;
      if (p.expands) raw = true;
      dir = resolve(dir, p.text);
    } else if (a === "-c" || a === "--namespace" || a === "--config-env") i++;
    else if (a === "--git-dir" || a === "--work-tree") {
      i++;
      raw = true;
    } else if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) {
      raw = true;
    } else if (a.startsWith("-")) continue;
    else break;
  }
  const sub = words[i]?.text;
  if (!sub || !subs.includes(sub)) return null;
  return { dir, sub, args: words.slice(i + 1), raw };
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
  let path = "";
  for (
    const line of git(top, "worktree", "list", "--porcelain").out.split("\n")
  ) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    else if (line.startsWith("branch refs/heads/")) {
      map.set(line.slice(18), path);
    }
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
// or rtk run -c '<string>'; null for any other command.
export function shellString(words: Word[]): string | null {
  const i = skipWrappers(words);
  const [a, b, c] = words.slice(i);
  if (
    a && b && SHELLS.includes(basename(a.text)) && /^-[a-z]*c$/.test(b.text)
  ) return c?.text ?? null;
  if (
    a && b && RTK_C.includes(a.text) &&
    words.slice(0, i).some((w) => w.text === "run")
  ) {
    return b.text;
  }
  return null;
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
  const segs = segments(command);
  if (!segs) {
    // An open quote: a shell would refuse it too, unless it reads more.
    const top = looksLikeSwitch(command) ? mainCheckout(cwd) : null;
    return top
      ? {
        kind: "refuse",
        message: steer(top, "could not be read, and may change the branch"),
      }
      : PASS;
  }
  let dir = cwd;
  let chained = true; // every command so far runs before this one, in this shell
  for (const [index, seg] of segs.entries()) {
    const prevSep = index > 0 ? segs[index - 1]?.sepAfter ?? "" : "";
    if (!CHAIN.includes(prevSep)) chained = false;
    let k = 0;
    while (KEYWORDS.includes(seg.words[k]?.text ?? "")) k++;
    const words = seg.words.slice(k);
    if (!words.length) continue;
    if (words[0]?.text === "cd" && words.length <= 2) {
      const p = words[1];
      if (p && !p.expands && p.text !== "-") {
        const to = resolve(dir, p.text);
        if (existsSync(to)) dir = to; // a cd that fails leaves the folder as it was
      } else chained = false;
      continue;
    }
    // sh -c '<command>': decide on the inner command.
    const inner = shellString(words);
    if (inner !== null) {
      if (decide(inner, dir, options).kind !== "pass") {
        return {
          kind: "refuse",
          message:
            "hermetic: refused. The command inside the shell's -c changes the main checkout's branch, which an agent never does. Run the git command on its own, so it can become a worktree.",
        };
      }
      continue;
    }
    const call = gitCall(words, dir);
    if (!call) continue;
    const top = mainCheckout(call.dir);
    if (!top) continue;
    const ask = readArgs(
      call.sub as "switch" | "checkout",
      call.args,
      call.dir,
    );
    if (ask.kind === "none") continue;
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

function rewrite(
  top: string,
  ask: Extract<Ask, { kind: "new" | "branch" }>,
  options: Options,
): Decision {
  const name = ask.name;
  const current = git(top, "branch", "--show-current").out;
  // Already on it: git switch main on main is a no-op, and git checkout -B
  // main <start> on main resets the branch without changing it.
  if (name === current && (ask.kind === "branch" || ask.force)) return PASS;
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
    const d = freshDefault(top, Date.now() + FETCH_MS);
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
  const message =
    `hermetic: an agent never changes the main checkout's branch, so this command was rewritten. ` +
    `It makes the worktree ${path} on branch ${name} and moves the shell there; the main checkout stays on ${
      current || "its commit"
    }. ` +
    `Read and edit files under ${path} from now on.` + fresh +
    (dirty
      ? " The main checkout's uncommitted changes stayed there; they are not in the new worktree."
      : "");
  return { kind: "rewrite", command, message };
}
