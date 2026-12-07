// PreToolUse decision for magnum-opus's commit-title rule: inspects a shell
// command for `git commit` invocations with -m, -am, --message=, -F, or -F -
// heredoc and refuses bad titles on plan branches. Unparsed or dynamic forms
// fail open so the guard never blocks legitimate commands.
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  onPlanBranch,
  steer,
  titleOf,
  titleOk,
} from "../hooks/commit-title.ts";

export type Verdict = { kind: "pass" } | { kind: "refuse"; message: string };

const PASS: Verdict = { kind: "pass" };

type Word = { text: string; expands: boolean };
type Heredoc = { text: string; expands: boolean };
type Segment = { words: Word[]; sepAfter: string; heredocs: Heredoc[] };

const SEPS = ["&&", "||", ";;", "|&", ";", "|", "&", "\n", "(", ")"];

function hasExpansion(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "$" || s[i] === "`") return true;
  }
  return false;
}

function unescapeAnsiC(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) {
      const n = s[++i];
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === "r") out += "\r";
      else out += n;
    } else {
      out += s[i];
    }
  }
  return out;
}

function skipBacktick(src: string, start: number): number | null {
  let i = start + 1;
  while (i < src.length) {
    const c = src[i] ?? "";
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i + 1;
    i++;
  }
  return null;
}

function skipDollarParen(src: string, start: number): number | null {
  let i = start + 2;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const c = src[i] ?? "";
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        const ch = src[i] ?? "";
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "$" && src[i + 1] === "(") {
          const next = skipDollarParen(src, i);
          if (next === null) return null;
          i = next;
          continue;
        }
        if (ch === "`") {
          const next = skipBacktick(src, i);
          if (next === null) return null;
          i = next;
          continue;
        }
        i++;
      }
      if (i >= src.length) return null;
      i++;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      depth++;
      i += 2;
      continue;
    }
    if (c === "`") {
      const next = skipBacktick(src, i);
      if (next === null) return null;
      i = next;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    i++;
  }
  return depth === 0 ? i : null;
}

function readWord(
  src: string,
  start: number,
): { word: Word; next: number; quoted: boolean } | null {
  let i = start;
  let text = "";
  let expands = false;
  let quoted = false;
  let any = false;

  while (i < src.length) {
    const c = src[i] ?? "";
    if (c === " " || c === "\t" || c === "\n") break;
    if (SEPS.some((s) => src.startsWith(s, i)) || c === "<" || c === ">") break;

    any = true;
    if (c === "'" || (c === "$" && src[i + 1] === "'")) {
      quoted = true;
      const ansi = c === "$";
      i += ansi ? 2 : 1;
      let close = -1;
      if (!ansi) {
        close = src.indexOf("'", i);
      } else {
        for (let k = i; k < src.length; k++) {
          if (src[k] === "\\") {
            k++;
            continue;
          }
          if (src[k] === "'") {
            close = k;
            break;
          }
        }
      }
      if (close < 0) return null;
      const raw = src.slice(i, close);
      text += ansi ? unescapeAnsiC(raw) : raw;
      i = close + 1;
      continue;
    }
    if (c === '"') {
      quoted = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        const ch = src[i] ?? "";
        if (ch === "\\") {
          const n = src[i + 1] ?? "";
          if (n === "\n") {
            i += 2;
            continue;
          }
          if (n === '"' || n === "\\" || n === "$" || n === "`") {
            text += n;
            i += 2;
            continue;
          }
        }
        if (ch === "$" && src[i + 1] === "(") {
          const next = skipDollarParen(src, i);
          if (next === null) return null;
          expands = true;
          text += src.slice(i, next);
          i = next;
          continue;
        }
        if (ch === "`") {
          const next = skipBacktick(src, i);
          if (next === null) return null;
          expands = true;
          text += src.slice(i, next);
          i = next;
          continue;
        }
        if (ch === "$") expands = true;
        text += ch;
        i++;
      }
      if (i >= src.length) return null;
      i++;
      continue;
    }
    if (c === "\\") {
      quoted = true;
      if (i + 1 >= src.length) {
        i++;
        break;
      }
      const n = src[i + 1] ?? "";
      if (n === "\n") {
        i += 2;
        continue;
      }
      text += n;
      i += 2;
      continue;
    }
    if (c === "$" || c === "`") expands = true;
    text += c;
    i++;
  }

  return any ? { word: { text, expands }, next: i, quoted } : null;
}

function segments(src: string): Segment[] | null {
  const out: Segment[] = [];
  let words: Word[] = [];
  let pendingHeredocs: {
    tag: string;
    tabs: boolean;
    quoted: boolean;
    target: Heredoc[];
  }[] = [];
  let segHeredocs: Heredoc[] = [];

  const close = (sep: string) => {
    if (words.length || segHeredocs.length || sep === "(" || sep === ")") {
      out.push({ words, sepAfter: sep, heredocs: segHeredocs });
    }
    words = [];
    segHeredocs = [];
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
      pendingHeredocs.push({
        tag: tag.word.text,
        tabs: doc[1] === "-",
        quoted: tag.quoted,
        target: segHeredocs,
      });
      i = tag.next;
      continue;
    }
    const redirect = /^(\d*(<<<|>>|>&|<&|<>|>\||>|<)|&>>?)\s*/.exec(
      src.slice(i),
    );
    if (redirect) {
      i += redirect[0].length;
      const target = readWord(src, i);
      if (!target) return null;
      i = target.next;
      continue;
    }
    const sep = SEPS.find((s) => src.startsWith(s, i));
    if (sep) {
      close(sep);
      i += sep.length;
      if (sep === "\n" && pendingHeredocs.length > 0) {
        for (const h of pendingHeredocs) {
          const lines: string[] = [];
          while (i < src.length) {
            const nl = src.indexOf("\n", i);
            const rawLine = src.slice(i, nl < 0 ? src.length : nl);
            i = nl < 0 ? src.length : nl + 1;
            const line = h.tabs ? rawLine.replace(/^\t+/, "") : rawLine;
            if (line === h.tag) break;
            lines.push(line);
          }
          const body = lines.join("\n") + (lines.length ? "\n" : "");
          h.target.push({
            text: body,
            expands: !h.quoted && hasExpansion(body),
          });
        }
        pendingHeredocs = [];
      }
      continue;
    }
    const w = readWord(src, i);
    if (!w) return null;
    words.push(w.word);
    i = w.next;
  }
  close("");
  return out;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripWrappers(
  words: Word[],
): { words: Word[]; hasGitDirEnv: boolean } {
  let i = 0;
  let hasGitDirEnv = false;
  while (i < words.length) {
    const t = words[i]?.text ?? "";
    if (ENV_ASSIGN.test(t)) {
      if (t.startsWith("GIT_DIR=") || t.startsWith("GIT_WORK_TREE=")) {
        hasGitDirEnv = true;
      }
      i++;
      continue;
    }
    if (t === "env") {
      i++;
      while (i < words.length) {
        const a = words[i]?.text ?? "";
        if (ENV_ASSIGN.test(a)) {
          if (a.startsWith("GIT_DIR=") || a.startsWith("GIT_WORK_TREE=")) {
            hasGitDirEnv = true;
          }
          i++;
        } else if (a === "-i") {
          i++;
        } else if (a === "-u" || a === "--unset") {
          i += 2;
        } else if (a === "--") {
          i++;
          break;
        } else {
          break;
        }
      }
      continue;
    }
    if (t === "command") {
      i++;
      while (i < words.length && words[i]?.text === "-p") i++;
      continue;
    }
    if (t === "timeout") {
      i++;
      while (i < words.length) {
        const a = words[i]?.text ?? "";
        if (a === "--") {
          i++;
          break;
        }
        if (
          a === "-s" || a === "-k" || a === "--signal" ||
          a === "--kill-after"
        ) {
          i += 2;
        } else if (a.startsWith("-")) {
          i++;
        } else {
          break;
        }
      }
      if (i < words.length) i++;
      continue;
    }
    if (t === "rtk") {
      const sub = words[i + 1]?.text ?? "";
      if (
        sub === "proxy" || sub === "err" || sub === "test" ||
        sub === "summary" || sub === "run"
      ) {
        i += 2;
        continue;
      }
      if (sub && !sub.startsWith("-")) {
        i += 1;
        continue;
      }
    }
    break;
  }
  return { words: words.slice(i), hasGitDirEnv };
}

const GLOBAL_VALUED = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const GLOBAL_FLAGS = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
]);

const FAIL_OPEN_FLAGS = new Set([
  "--fixup",
  "--squash",
  "--reuse-message",
  "--reedit-message",
  "--dry-run",
  "--help",
  "-h",
]);

function readMessageFile(
  target: Word,
  cmdDir: string,
  heredocs: Heredoc[],
): { text: string; expands: boolean } | null {
  if (target.expands) return { text: "", expands: true };
  if (target.text === "-") {
    const h = heredocs[0];
    return h ?? null;
  }
  try {
    return {
      text: readFileSync(resolve(cmdDir, target.text), "utf8"),
      expands: false,
    };
  } catch {
    return null;
  }
}

function checkGitCommit(
  words: Word[],
  heredocs: Heredoc[],
  baseDir: string,
  hasGitDirEnv = false,
): Verdict {
  if (words.length === 0 || basename(words[0]?.text ?? "") !== "git") {
    return PASS;
  }
  let cmdDir = baseDir;
  let explicitGitDir = hasGitDirEnv;
  let explicitWorkTree = false;
  let i = 1;
  while (i < words.length) {
    const w = words[i] as Word;
    const t = w.text;
    if (t === "-C") {
      const next = words[++i];
      if (!next || next.expands) return PASS;
      cmdDir = resolve(cmdDir, next.text);
      i++;
      continue;
    }
    if (t.startsWith("-C") && t.length > 2) {
      if (w.expands) return PASS;
      cmdDir = resolve(cmdDir, t.slice(2));
      i++;
      continue;
    }
    if (t.startsWith("-c") && t.length > 2) {
      i++;
      continue;
    }
    if (t === "--work-tree") {
      const next = words[++i];
      if (!next || next.expands) return PASS;
      cmdDir = resolve(baseDir, next.text);
      explicitWorkTree = true;
      i++;
      continue;
    }
    if (t.startsWith("--work-tree=")) {
      if (w.expands) return PASS;
      cmdDir = resolve(baseDir, t.slice(12));
      explicitWorkTree = true;
      i++;
      continue;
    }
    if (t === "--git-dir") {
      i += 2;
      explicitGitDir = true;
      continue;
    }
    if (t.startsWith("--git-dir=")) {
      i++;
      explicitGitDir = true;
      continue;
    }
    if (GLOBAL_VALUED.has(t)) {
      i += 2;
      continue;
    }
    if (
      t.startsWith("--namespace=") || t.startsWith("--super-prefix=") ||
      t.startsWith("--config-env=") || t.startsWith("--exec-path=")
    ) {
      i++;
      continue;
    }
    if (GLOBAL_FLAGS.has(t)) {
      i++;
      continue;
    }
    if (t.startsWith("-")) return PASS;
    break;
  }
  if (explicitGitDir && !explicitWorkTree) return PASS;
  if (words[i]?.text !== "commit") return PASS;
  i++;

  const messages: { text: string; expands: boolean }[] = [];
  for (; i < words.length; i++) {
    const w = words[i] as Word;
    const t = w.text;
    if (t === "--") break;
    if (
      FAIL_OPEN_FLAGS.has(t) ||
      t.startsWith("--fixup=") ||
      t.startsWith("--squash=") ||
      t.startsWith("--reuse-message=") ||
      t.startsWith("--reedit-message=")
    ) {
      return PASS;
    }
    if (t === "--message") {
      const next = words[++i];
      if (!next) return PASS;
      messages.push({ text: next.text, expands: next.expands });
      continue;
    }
    if (t.startsWith("--message=")) {
      messages.push({ text: t.slice(10), expands: w.expands });
      continue;
    }
    if (t === "--file") {
      const next = words[++i];
      if (!next) return PASS;
      const m = readMessageFile(next, cmdDir, heredocs);
      if (!m) return PASS;
      messages.push(m);
      continue;
    }
    if (t.startsWith("--file=")) {
      const m = readMessageFile(
        { text: t.slice(7), expands: w.expands },
        cmdDir,
        heredocs,
      );
      if (!m) return PASS;
      messages.push(m);
      continue;
    }
    if (t.startsWith("-") && !t.startsWith("--") && t.length > 1) {
      for (let j = 1; j < t.length; j++) {
        const ch = t[j] ?? "";
        if (ch === "C" || ch === "c" || ch === "h") return PASS;
        if (ch === "S" || ch === "u" || ch === "t") {
          if (ch === "t" && j + 1 >= t.length) i++;
          break;
        }
        if (ch === "m") {
          const rest = t.slice(j + 1);
          if (rest) {
            messages.push({ text: rest, expands: w.expands });
          } else {
            const next = words[++i];
            if (!next) return PASS;
            messages.push({ text: next.text, expands: next.expands });
          }
          break;
        }
        if (ch === "F") {
          const rest = t.slice(j + 1);
          const target = rest ? { text: rest, expands: w.expands } : words[++i];
          if (!target) return PASS;
          const m = readMessageFile(target, cmdDir, heredocs);
          if (!m) return PASS;
          messages.push(m);
          break;
        }
      }
      continue;
    }
  }

  if (messages.length === 0 || messages.some((m) => m.expands)) return PASS;
  const title = titleOf(messages.map((m) => m.text).join("\n\n"));
  if (titleOk(title) || !onPlanBranch(cmdDir)) return PASS;
  return { kind: "refuse", message: steer(title) };
}

function resolveCd(
  dir: string | null,
  target: Word | undefined,
): string | null {
  if (
    !target || target.expands || target.text === "-" ||
    target.text.startsWith("~")
  ) {
    return null;
  }
  if (dir !== null) return resolve(dir, target.text);
  if (target.text.startsWith("/")) return resolve(target.text);
  return null;
}

/** Decide whether a shell command's git commit invocations are allowed. */
export function decide(command: string, cwd: string): Verdict {
  const segs = segments(command);
  if (!segs) return PASS;

  let dir: string | null = cwd;
  const dirStack: (string | null)[] = [];
  const pushdStack: (string | null)[] = [];

  for (const seg of segs) {
    if (seg.sepAfter === "(") dirStack.push(dir);
    const { words, hasGitDirEnv } = stripWrappers(seg.words);
    const cmd = words[0]?.text;
    if (cmd === "cd") {
      dir = resolveCd(dir, words[1]);
    } else if (cmd === "pushd") {
      if (!words[1]) {
        if (pushdStack.length === 0) {
          dir = null;
        } else {
          const top = pushdStack.pop() ?? null;
          pushdStack.push(dir);
          dir = top;
        }
      } else {
        pushdStack.push(dir);
        dir = resolveCd(dir, words[1]);
      }
    } else if (cmd === "popd") {
      dir = pushdStack.length > 0 ? (pushdStack.pop() ?? null) : null;
    } else if (dir !== null && words.length > 0) {
      const v = checkGitCommit(words, seg.heredocs, dir, hasGitDirEnv);
      if (v.kind === "refuse") return v;
    }
    if (seg.sepAfter === ")") {
      dir = dirStack.length > 0 ? (dirStack.pop() ?? null) : dir;
    }
  }
  return PASS;
}
