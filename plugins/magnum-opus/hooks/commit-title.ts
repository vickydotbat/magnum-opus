// The commit-title rule, decided once (ADR-0002). On a plan branch, the branch
// whose first commit past the default branch is a Plan commit, a title takes
// one of five forms. Every other branch keeps its own style.
//   commit-title.ts check <message file>   exits 1 with a steer on a bad title
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

function gitIn(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
) {
  const run = (args: string[]) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return (...args: string[]) => run(args);
}

export const forms = [
  "Plan: <purpose>",
  "Slice <n> of <total>: <what a user can watch work>",
  "Red <n> of <total>: <the failing tests>",
  "Pivot: <what changed in the plan>",
  "Fix: <what broke>",
];

// git writes these titles itself, so they pass on any branch.
const gitOwn =
  /^(Merge |(fixup|squash|amend)! |Revert "|Reapply "|Squashed commit of the following:)/;

// The title is the first line that is neither blank nor a comment.
export function titleOf(message: string): string {
  for (const line of message.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    return line.trimEnd();
  }
  return "";
}

export function titleOk(title: string): boolean {
  if (gitOwn.test(title)) return true;
  if (/^(Plan|Pivot|Fix): \S/.test(title)) return true;
  const m = /^(?:Slice|Red) ([1-9]\d*) of ([1-9]\d*): \S/.exec(title);
  return m !== null && Number(m[1]) <= Number(m[2]);
}

function resolveBase(
  g: (...a: string[]) => string | null,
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

// The branch's own first commit past the default branch, read from the
// remote's HEAD or local default branch. First parents only, so a merged-in
// branch's older commits never stand in for it.
export function onPlanBranch(cwd = process.cwd()): boolean {
  const r = gitIn(cwd);
  const g = (...a: string[]) => {
    const res = r(...a);
    return res.status === 0 ? res.out.trim() : null;
  };
  const base = resolveBase(g);
  if (!base) return false;
  const first = g("rev-list", "--first-parent", "--reverse", base + "..HEAD")
    ?.split("\n")[0];
  if (!first) return false;
  return g("log", "-1", "--format=%s", first)?.startsWith("Plan: ") ?? false;
}

export function steer(title: string): string {
  return `commit-title: "${title}" is not a title this plan branch takes. Use one of:\n` +
    forms.map((f) => "  " + f).join("\n");
}

function check(file: string): number {
  const title = titleOf(readFileSync(file, "utf8"));
  if (titleOk(title) || !onPlanBranch()) return 0;
  console.error(steer(title));
  return 1;
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "check" && arg) process.exit(check(arg));
  console.error("usage: commit-title.ts check <message file>");
  process.exit(2);
}
