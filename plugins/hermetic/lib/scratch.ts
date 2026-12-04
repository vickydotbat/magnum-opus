// The decision behind hermetic's scratch folders, for any coding agent. Each
// session gets its own folder, <TMPDIR, or /tmp>/<session id>, marked as
// hermetic's, and TMPDIR points at it where the coding agent lets a hook set
// the shell's environment. A write straight into a temp folder every session
// shares, or into another session's marked folder, is refused with a steer to
// the session's own. It reads paths and the folders' state; a path it cannot
// read, such as one the shell expands, passes.
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import process from "node:process";
import { guardOff } from "./opt-out.ts";
import {
  enterSeg,
  initDir,
  KEYWORDS,
  quote,
  scanSubst,
  segments,
  shellString,
  skipWrappers,
  stepDir,
} from "./main-checkout.ts";

export type Verdict = { kind: "pass" } | { kind: "refuse"; message: string };
export type Context = { session: string; tmp?: string };

const PASS: Verdict = { kind: "pass" };
// The file that marks a folder as a session's scratch folder.
export const MARK = ".hermetic-scratch";
// Temp folders every session shares, beside the temp root itself.
const SHARED = ["/tmp", "/var/tmp", "/dev/shm"];

// A session id names one folder, so it holds no separator.
const usable = (session: string) =>
  /^[\w.-]+$/.test(session) && session !== "." && session !== "..";

// The temp root: TMPDIR, or /tmp. A TMPDIR that is already a session's folder,
// as a nested session inherits, counts as its parent, so folders never nest.
export function base(tmp: string | undefined): string {
  const t = tmp && tmp.startsWith("/")
    ? tmp.replace(/\/+$/, "") || "/"
    : "/tmp";
  return existsSync(join(t, MARK)) ? dirname(t) : t;
}

export function folder(session: string, tmp: string | undefined): string {
  return join(base(tmp), session);
}

// A path with every folder that exists resolved through its links, including
// dangling symlinks, so a link or .. never hides where a write lands.
function real(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  for (let steps = 0; steps < 64; steps++) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      const st = lstatSync(head, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        try {
          head = resolve(dirname(head), readlinkSync(head));
          continue;
        } catch {
          return resolve(head, ...rest);
        }
      }
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest.unshift(basename(head));
      head = up;
    }
  }
  return resolve(path);
}

// Makes the session's folder, mode 0700, and marks it. With an environment
// file, adds one line that points TMPDIR at it, once. Null when the folder
// cannot be the session's own: a link, or a folder someone else owns.
export function start(
  session: string,
  tmp: string | undefined,
  envFile?: string,
): string | null {
  if (!usable(session)) return null;
  const dir = folder(session, tmp);
  try {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      if (process.getuid && st.uid !== process.getuid()) return null;
    } else mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mark = join(dir, MARK);
    if (!existsSync(mark)) writeFileSync(mark, "");
    if (envFile) {
      // Only where the shell can write it: a sandbox may mount it read-only.
      const line = `if [ -w ${quote(dir)} ]; then export TMPDIR=${
        quote(dir)
      }; fi`;
      const now = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
      if (!now.split("\n").includes(line)) {
        appendFileSync(
          envFile,
          (now && !now.endsWith("\n") ? "\n" : "") + line + "\n",
        );
      }
    }
    return dir;
  } catch {
    return null;
  }
}

const inside = (path: string, dir: string) => {
  const r = relative(dir, path);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && r !== "..");
};

export function judgePath(target: string, cwd: string, ctx: Context): Verdict {
  if (!target || !usable(ctx.session) || guardOff(cwd)) return PASS;
  const path = real(resolve(cwd, target));
  const ownRaw = folder(ctx.session, ctx.tmp);
  const ownSt = lstatSync(ownRaw, { throwIfNoEntry: false });
  const ownUsable = !ownSt ||
    (!ownSt.isSymbolicLink() && ownSt.isDirectory() &&
      (!process.getuid || ownSt.uid === process.getuid()));
  const own = real(ownRaw);
  if (ownUsable && inside(path, own)) return PASS;
  const roots = [...new Set([base(ctx.tmp), ...SHARED].map(real))];
  const steer = ownUsable
    ? `Write it under ${own}, this session's own scratch folder, instead. Where the shell cannot write there, as under a sandbox, write in a folder from mktemp -d.`
    : `Write in a folder from mktemp -d instead.`;
  for (const root of roots) {
    if (!inside(path, root) || path === root) continue;
    if (dirname(path) === root) {
      start(ctx.session, ctx.tmp);
      return {
        kind: "refuse",
        message:
          `hermetic: refused. ${path} sits straight in ${root}, a temp folder every session shares. ${steer}`,
      };
    }
    const top = join(root, relative(root, path).split(sep)[0] ?? "");
    if (existsSync(join(top, MARK))) {
      start(ctx.session, ctx.tmp);
      return {
        kind: "refuse",
        message:
          `hermetic: refused. ${path} sits in ${top}, another session's scratch folder. ${steer}`,
      };
    }
  }
  return PASS;
}

// The commands inside each $( ) and backtick substitution of a word.
function inner(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end < 0) break;
      out.push(text.slice(i + 1, end));
      i = end;
    } else if (text[i] === "$" && text[i + 1] === "(") {
      const end = scanSubst(text, i);
      if (end < 0) break;
      out.push(text.slice(i + 2, end));
      i = end;
    }
  }
  return out;
}

// The files a command writes through a redirect or tee, with the folder each
// is written from, following cd, pushd, popd, subshells and sh -c.
function writes(command: string, cwd: string, depth = 0): string[] {
  const segs = segments(command);
  if (!segs) return [];
  const out: string[] = [];
  const state = initDir(cwd);
  const put = (p: string) => {
    if (state.known || isAbsolute(p)) out.push(resolve(state.dir, p));
  };
  for (const [index, seg] of segs.entries()) {
    const prevSep = index > 0 ? segs[index - 1]?.sepAfter ?? "" : "";
    enterSeg(state, prevSep);
    if (depth < 4) {
      for (const w of [...seg.words, ...seg.writes]) {
        if (!w.expands) continue; // quoted: the shell runs nothing in it
        for (const c of inner(w.text)) {
          out.push(...writes(c, state.dir, depth + 1));
        }
      }
    }
    for (const target of seg.writes) {
      if (!target.expands) put(target.text);
    }
    let k = 0;
    while (KEYWORDS.includes(seg.words[k]?.text ?? "")) k++;
    const all = seg.words.slice(k);
    const words = all.slice(skipWrappers(all));
    const first = words[0]?.text ?? "";
    if (
      prevSep !== "|" &&
      seg.sepAfter !== "|" &&
      stepDir(state, words, prevSep, seg.sepAfter)
    ) {
      continue;
    }
    const ran = shellString(all);
    if (ran !== null) {
      if (depth < 4) out.push(...writes(ran, state.dir, depth + 1));
    } else if (basename(first) === "tee") {
      for (const w of words.slice(1)) {
        if (w.expands || w.text.startsWith("-")) continue;
        put(w.text);
      }
    }
  }
  return out;
}

export function judgeCommand(
  command: string,
  cwd: string,
  ctx: Context,
): Verdict {
  if (guardOff(cwd)) return PASS;
  for (const path of writes(command, cwd)) {
    const v = judgePath(path, cwd, ctx);
    if (v.kind === "refuse") return v;
  }
  return PASS;
}
