// The decision behind hermetic's push check, for any coding agent: a push of
// a branch that lacks the tip of origin's default branch is refused, with
// what landed since the branch forked and how to bring it up to date by what
// landed. It fetches the default branch first, for a few seconds at most; a
// failed fetch lets the push through with a notice, since a stale base leaks
// nothing. The default branch itself, a delete, a dry run, another remote and
// a push it cannot read pass.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { guardOff } from "./opt-out.ts";
import { git, listWorktrees } from "./worktrees.ts";
import {
  enterSeg,
  FETCH_MS,
  freshDefault,
  gitCall,
  initDir,
  KEYWORDS,
  quote,
  scanSubst,
  segments,
  shellString,
  skipWrappers,
  stepDir,
  type Word,
} from "./main-checkout.ts";

export type Verdict =
  | { kind: "pass" }
  | { kind: "refuse"; message: string }
  | { kind: "notice"; message: string };

const PASS: Verdict = { kind: "pass" };
const REMOTE = "origin";

// One branch a push sends to origin: the commit it sends and the branch name
// it lands on.
type Send = { src: string; dst: string };

// Options of git push that take the next word as their value.
const VALUED = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"];
// Long options after which nothing this check reads is pushed. git takes
// any unambiguous prefix of one, such as --del.
const SKIP = [
  "--delete",
  "--all",
  "--branches",
  "--mirror",
  "--dry-run",
  "--help",
];
// Short ones, alone or bundled, as in -nf.
const SKIP_SHORT = /^-[a-zA-Z]*[dnh]/;
const skips = (a: string) =>
  (/^-[a-zA-Z]+$/.test(a) && SKIP_SHORT.test(a)) ||
  (/^--[a-z-]{3,}$/.test(a) && SKIP.some((o) => o.startsWith(a)));

// What one git push sends to origin, or null when it sends no branch this
// check can read.
function sends(args: Word[], dir: string): Send[] | null {
  const pos: Word[] = [];
  let tags = false;
  let repo: Word | undefined;
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as Word;
    const a = w.text;
    if (skips(a)) return null;
    if (a === "--tags" || a === "--follow-tags") {
      tags = tags || a === "--tags";
      continue;
    }
    if (a === "--repo") {
      repo = args[++i];
      continue;
    }
    if (a.startsWith("--repo=")) {
      repo = { ...w, text: a.slice(7) };
      continue;
    }
    if (VALUED.includes(a) || /^-[a-zA-Z]*o$/.test(a)) {
      i++;
      continue;
    }
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) continue;
    pos.push(w);
  }
  const current = git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = current.ok ? current.out : "";
  // A repository named after the options wins over --repo, as git reads it.
  let remote = pos.shift() ?? repo;
  if (remote?.expands) return null;
  const remoteName = remote?.text ??
    (git(dir, ["config", `branch.${branch}.pushRemote`]).out ||
      git(dir, ["config", "remote.pushDefault"]).out ||
      git(dir, ["config", `branch.${branch}.remote`]).out || REMOTE);
  if (remoteName !== REMOTE) return null; // another remote, or a URL
  remote = undefined;
  if (pos.length === 0) {
    if (tags || !branch) return null;
    const merge = git(dir, ["config", `branch.${branch}.merge`]).out;
    const mode = git(dir, ["config", "push.default"]).out || "simple";
    const dst = mode === "upstream" && merge.startsWith("refs/heads/")
      ? merge.slice(11)
      : branch;
    return [{ src: "HEAD", dst }];
  }
  const out: Send[] = [];
  for (const w of pos) {
    if (w.expands) return null;
    const spec = w.text.replace(/^\+/, "");
    if (spec.includes("*")) return null;
    const colon = spec.indexOf(":");
    const src = colon < 0 ? spec : spec.slice(0, colon);
    let dst = colon < 0 ? spec : spec.slice(colon + 1);
    if (!src) continue; // :branch deletes
    if (dst === "HEAD" || (colon < 0 && src === "HEAD")) dst = branch;
    if (dst === "@") dst = branch;
    if (dst.startsWith("refs/")) {
      if (!dst.startsWith("refs/heads/")) continue; // a tag or another ref
      dst = dst.slice(11);
    }
    if (!dst) continue;
    // A tag pushed by name lands as a tag.
    if (
      colon < 0 &&
      git(dir, ["show-ref", "--verify", "--quiet", `refs/tags/${src}`]).ok &&
      !git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${src}`]).ok
    ) continue;
    out.push({ src, dst });
  }
  return out;
}

// The commands inside each $( ) and backtick substitution of a word.
function innerSubsts(text: string): string[] {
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

// The pushes a command runs, with the folder each runs in.
function pushes(
  command: string,
  cwd: string,
  depth = 0,
): { dir: string; args: Word[]; created: boolean }[] {
  const segs = segments(command);
  if (!segs) return [];
  const out: { dir: string; args: Word[]; created: boolean }[] = [];
  const state = initDir(cwd);
  for (const [index, seg] of segs.entries()) {
    const prevSep = index > 0 ? segs[index - 1]?.sepAfter ?? "" : "";
    enterSeg(state, prevSep);
    if (depth < 4) {
      for (const w of seg.words) {
        if (!w.expands) continue;
        for (const c of innerSubsts(w.text)) {
          out.push(...pushes(c, state.dir, depth + 1));
        }
      }
    }
    let k = 0;
    while (KEYWORDS.includes(seg.words[k]?.text ?? "")) k++;
    const words = seg.words.slice(k);
    if (!words.length) continue;
    if (stepDir(state, words, prevSep, seg.sepAfter)) continue;
    const inner = shellString(words);
    if (inner !== null) {
      if (depth < 4) out.push(...pushes(inner, state.dir, depth + 1));
      continue;
    }
    const call = gitCall(words.slice(skipWrappers(words)), state.dir, ["push"]);
    if (!call || call.raw) continue;
    if (!state.known && call.dir === state.dir) continue;
    out.push({
      dir: call.dir,
      args: call.args,
      created: state.created.has(call.dir),
    });
  }
  return out;
}

const LIST = 15;

function existingDir(dir: string): string | null {
  let d = dir;
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return d;
}

export function decide(
  command: string,
  cwd: string,
  options: { fetchMs?: number } = {},
): Verdict {
  const deadline = Date.now() + (options.fetchMs ?? FETCH_MS);
  const fetched = new Map<string, { name: string; ref: string }>();
  let firstNotice: Verdict | null = null;
  for (const p of pushes(command, cwd)) {
    const dir = existsSync(p.dir)
      ? p.dir
      : p.created
      ? existingDir(p.dir)
      : null;
    if (!dir || guardOff(dir)) continue;
    const list = sends(p.args, dir);
    if (!list || list.length === 0) continue;
    const notChecked = (why: string): Verdict => ({
      kind: "notice",
      message:
        `hermetic: this push was not checked against ${REMOTE}'s default branch, because ${why}. It runs as written.`,
    });
    let d = fetched.get(dir);
    if (!d) {
      const f = freshDefault(dir, deadline);
      if (!f) {
        firstNotice ??= notChecked(`${REMOTE} could not be reached`);
        continue;
      }
      if (!f.fetched) {
        firstNotice ??= notChecked(`${REMOTE} could not be reached in time`);
        continue;
      }
      d = f;
      fetched.set(dir, d);
    }
    const main = d.name;
    const tracking = d.ref;
    const tip = git(dir, ["rev-parse", "--verify", "--quiet", tracking]).out;
    if (!tip) {
      firstNotice ??= notChecked(`${REMOTE} has no ${main}`);
      continue;
    }
    for (const s of list) {
      if (s.dst === main) continue;
      const sha =
        git(dir, ["rev-parse", "--verify", "--quiet", `${s.src}^{commit}`])
          .out;
      if (!sha) continue; // git refuses a source it cannot find
      if (git(dir, ["merge-base", "--is-ancestor", tip, sha]).ok) continue;
      const fork = git(dir, ["merge-base", tip, sha]).out;
      if (!fork) continue; // unrelated histories: nothing landed on this branch
      return {
        kind: "refuse",
        message: steer(dir, s, main, fork, tip, sha, deadline),
      };
    }
  }
  return firstNotice ?? PASS;
}

// Where to run the steps for a push of a branch other than the checked-out
// one: the worktree that has it, or a new one beside the others.
function workOn(
  dir: string,
  src: string,
  sha: string,
): { step: string; tempWt?: string } {
  const name = src.replace(/^refs\/heads\//, "");
  const trees = listWorktrees(dir);
  const mainWt = trees[0]?.path ?? "";
  const path = trees.find((w) => w.branch === name)?.path ?? "";
  const top = mainWt || dir;
  const isBranch =
    git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]).ok;
  if (!isBranch || path === mainWt) {
    const wt = join(top, ".worktrees", `push-${sha.slice(0, 12)}`);
    const why = !isBranch
      ? `${src} is not a branch`
      : `${name} is checked out in the main checkout`;
    return {
      step:
        `${why}. Run these steps in a worktree on it: git worktree add --detach ${
          quote(wt)
        } ${sha.slice(0, 12)}, then cd ${quote(wt)}.`,
      tempWt: wt,
    };
  }
  return path
    ? {
      step: `${name} is checked out in ${path}. Run these steps there: cd ${
        quote(path)
      }.`,
    }
    : {
      step:
        `${name} is not checked out. Run these steps in a worktree on it: git worktree add ${
          quote(join(top, ".worktrees", name))
        } ${name}, then cd ${quote(join(top, ".worktrees", name))}.`,
    };
}

function steer(
  dir: string,
  s: Send,
  main: string,
  fork: string,
  tip: string,
  sha: string,
  deadline: number,
): string {
  const base = `${REMOTE}/${main}`;
  const landed = git(dir, ["log", "--format=  %h %s", `${fork}..${tip}`]).out
    .split("\n").filter(Boolean);
  const shown = landed.slice(0, LIST);
  if (landed.length > LIST) shown.push(`  and ${landed.length - LIST} more`);
  const names = (to: string) =>
    new Set(
      git(dir, ["diff", "--name-only", fork, to]).out.split("\n").filter(
        Boolean,
      ),
    );
  const ours = names(sha);
  const both = [...names(tip)].filter((f) => ours.has(f));
  const current = git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).out;
  const here = s.src === "HEAD" || s.src === "@" ||
    s.src.replace(/^refs\/heads\//, "") === current;
  const w = here ? null : workOn(dir, s.src, sha);
  const first = w ? [`0. ${w.step}`] : [];
  const cleanup = w?.tempWt
    ? ` && cd ${quote(dir)} && git worktree remove ${quote(w.tempWt)}`
    : "";
  if (deadline > Date.now()) {
    spawnSync(
      "git",
      [
        "--no-optional-locks",
        "fetch",
        "--quiet",
        "--no-tags",
        REMOTE,
        `+refs/heads/${s.dst}:refs/remotes/${REMOTE}/${s.dst}`,
      ],
      {
        cwd: dir,
        timeout: Math.max(1, deadline - Date.now()),
        stdio: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
  }
  const remoteTip = git(dir, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/remotes/${REMOTE}/${s.dst}`,
  ]).out;
  return [
    `hermetic: refused. ${s.dst} lacks the tip of ${base}, where ${landed.length} commit${
      landed.length === 1 ? "" : "s"
    } landed since it forked:`,
    ...shown,
    `Read landed intents: git log --first-parent --format='%h %s%n%b' ${
      fork.slice(0, 12)
    }..${tip.slice(0, 12)}`,
    both.length
      ? `Files both sides changed: ${both.slice(0, LIST).join(", ")}${
        both.length > LIST ? ` and ${both.length - LIST} more` : ""
      }.`
      : "Disjoint: no shared file.",
    `Bring the branch up to date by what landed, then push again. What landed owns the form; the branch owns its behaviour.`,
    ...first,
    `1. Take a backup: git branch -f hermetic-backup/${s.dst} ${
      sha.slice(0, 12)
    }`,
    `2. Build an authority table (what landed owns vs what this branch owns), then git rebase ${base}, resolving each conflict in ${base}'s form, never reverting a landed change.`,
    `3. Search the branch's own diff, git diff ${base}...HEAD, for each name or form the landed commits retired, and move it to the new one.`,
    `4. Run the repo's checks again.`,
    `5. git push --force-with-lease=${s.dst}:${remoteTip} ${REMOTE} HEAD:${s.dst}`,
    `6. git branch -D hermetic-backup/${s.dst}${cleanup}`,
    `If stacked on another unmerged branch, rebase only this branch's commits with git rebase --onto ${base} <parent-branch>. If the branch's behaviour needs something the landed commits removed, git reset --hard to the backup and report what blocks it instead of pushing.`,
  ].join("\n");
}
