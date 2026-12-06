// Shows a branch's plan as one page: the plan, its pivots folded in, and a
// graph of the slices, done or not.
//   lib/run-ts lib/plan-page.ts <base> <branch> [--chat]
// The plan is the branch's Plan: commit, each Pivot: commit changes it, and a
// "Slice <n> of <total>:" commit marks slice n done. The slice being built shows
// its latest status under it: a "Red <n> of <total>:" commit, a "Fix:" commit,
// or a "Pivot:" whose body holds a "Blocker:" line. With a display it writes
// the page to the temp folder, opens it and prints "page: <path>". With no
// display, over SSH, with --chat, or when the page will not open, it prints
// the same plan as Markdown for the chat instead.
// MO_OPEN names the command that opens the page, for tests and odd desktops.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

export type Commit = { subject: string; body: string };
export type Plan = {
  title: string;
  sections: { name: string; lines: string[] }[];
  slices: { n: number; text: string; done: boolean; status?: string[] }[];
  pivots: Commit[];
};

export function readCommits(base: string, branch: string): Commit[] {
  const r = spawnSync(
    "git",
    ["log", "--reverse", "--format=%s%x1f%b%x1e", base + ".." + branch],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(r.stderr.trim() || "git log failed");
  return r.stdout.split("\x1e").map((c) => c.replace(/^\n/, "")).filter((c) =>
    c.trim()
  ).map((c) => {
    const [subject = "", body = ""] = c.split("\x1f");
    return { subject: subject.trim(), body: body.trimEnd() };
  });
}

export function foldPlan(commits: Commit[]): Plan {
  const plan = commits.find((c) => c.subject.startsWith("Plan: "));
  if (!plan) throw new Error("no Plan: commit on this branch");
  const sections: Plan["sections"] = [];
  let cur: Plan["sections"][number] | undefined;
  for (const line of plan.body.split("\n")) {
    const head = /^([A-Z][^:]*):\s*(.*)$/.exec(line);
    if (head && !/^\s/.test(line)) {
      cur = { name: head[1] ?? "", lines: head[2] ? [head[2]] : [] };
      sections.push(cur);
    } else if (cur && line.trim()) {
      const cont = /^\s+/.test(line) && cur.lines.length;
      if (cont) cur.lines[cur.lines.length - 1] += " " + line.trim();
      else cur.lines.push(line.trim());
    }
  }
  const done = new Set<number>();
  for (const c of commits) {
    const m = /^Slice (\d+) of \d+:/.exec(c.subject);
    if (m) done.add(Number(m[1]));
  }
  const sliceSection = sections.find((s) => s.name.startsWith("Slices"));
  const slices: Plan["slices"] = (sliceSection?.lines ?? []).flatMap((l) => {
    const m = /^(\d+)\.\s+(.*)$/.exec(l);
    return m
      ? [{ n: Number(m[1]), text: m[2] ?? "", done: done.has(Number(m[1])) }]
      : [];
  });
  const blocked = (c: Commit) =>
    c.subject.startsWith("Pivot: ") && /^Blocker:/m.test(c.body);
  // Only commits after the last Slice commit, or after the Plan, speak for the
  // slice being built; an older one belongs to a slice already done.
  let from = commits.indexOf(plan) + 1;
  commits.forEach((c, i) => {
    if (/^Slice \d+ of \d+:/.test(c.subject)) from = Math.max(from, i + 1);
  });
  // A Red counts only for the slice it names, and a Fix only once that
  // slice's Red is in, so a fix to the last slice never lands on the next.
  const active = slices.find((s) => !s.done);
  const redFor = (c: Commit) =>
    Number(/^Red (\d+) of \d+:/.exec(c.subject)?.[1]) === active?.n;
  let redSeen = false;
  const latest = commits.slice(from).filter((c) => {
    if (redFor(c)) return (redSeen = true);
    return (redSeen && c.subject.startsWith("Fix: ")) || blocked(c);
  }).at(-1);
  if (latest && active) {
    active.status = [
      latest.subject,
      ...(blocked(latest)
        ? latest.body.split("\n").filter((l) =>
          /^(Blocker|Checked|State|Next):/.test(l)
        ).map((l) => l.trimEnd())
        : []),
    ];
  }
  return {
    title: plan.subject.slice("Plan: ".length),
    sections,
    slices,
    // A blocker changes no plan, so it shows as the slice's status instead.
    pivots: commits.filter((c) =>
      c.subject.startsWith("Pivot: ") && !blocked(c)
    ),
  };
}

export function markdown(p: Plan): string {
  const out = ["# " + p.title, ""];
  // Changes come first, so a choice a pivot settled never reads as open.
  if (p.pivots.length) {
    out.push("**Changed since the plan, oldest first**");
    for (const v of p.pivots) {
      out.push(
        "- " + v.subject.slice("Pivot: ".length) +
          (v.body ? ": " + v.body.replace(/\s+/g, " ") : ""),
      );
    }
    out.push("", "**As first planned**", "");
  }
  for (const s of p.sections) {
    out.push("**" + s.name + "**");
    if (s.name.startsWith("Slices")) {
      for (const sl of p.slices) {
        out.push(sl.n + ". " + (sl.done ? "[done] " : "") + sl.text);
        for (const l of sl.status ?? []) out.push("   - " + l);
      }
    } else for (const l of s.lines) out.push(l.startsWith("- ") ? l : "- " + l);
    out.push("");
  }
  return out.join("\n");
}

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );

export function graph(p: Plan): string {
  const w = 150, h = 56, gap = 30;
  const width = Math.max(1, p.slices.length) * (w + gap);
  const nodes = p.slices.map((s, i) => {
    const x = i * (w + gap) + 4;
    const arrow = i
      ? '<line x1="' + (x - gap) + '" y1="' + (h / 2 + 4) + '" x2="' + (x - 4) +
        '" y2="' + (h / 2 + 4) + '" class="edge" marker-end="url(#a)"/>'
      : "";
    return arrow + '<rect x="' + x + '" y="4" width="' + w + '" height="' + h +
      '" rx="8" class="slice' + (s.done ? " done" : "") + '"/><text x="' +
      (x + 10) +
      '" y="' + (h / 2 + 9) +
      '" font-size="14">Slice ' + s.n + (s.done ? ": done" : "") + "</text>";
  }).join("");
  return '<svg role="img" aria-label="slices" width="' + width + '" height="' +
    (h + 8) +
    '"><defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0L10,5L0,10z" class="head"/></marker></defs>' +
    nodes + "</svg>";
}

// The page follows the system's light or dark theme: system colours by default, and darker fills when dark is asked for.
const style = '<meta name="color-scheme" content="light dark"><style>' +
  ":root{color-scheme:light dark;--done:#cfe8cf;--done-text:#2a6b2a}" +
  "@media (prefers-color-scheme: dark){:root{--done:#1f4a1f;--done-text:#8fd18f}}" +
  "body{font:16px/1.4 system-ui,sans-serif;max-width:60em;margin:2em auto;padding:0 1em}" +
  "li.done{color:var(--done-text)}li.done::after{content:' (done)'}" +
  "svg text{fill:currentColor}.slice{fill:Canvas;stroke:GrayText}.slice.done{fill:var(--done)}" +
  ".edge{stroke:GrayText}.head{fill:GrayText}</style>";

export function html(p: Plan): string {
  const body = p.sections.map((s) => {
    const items = s.name.startsWith("Slices")
      ? p.slices.map((sl) =>
        "<li" + (sl.done ? ' class="done"' : "") + ">" + esc(sl.text) +
        (sl.status
          ? '<ul class="status">' +
            sl.status.map((l) => "<li>" + esc(l) + "</li>").join("") + "</ul>"
          : "") +
        "</li>"
      ).join("")
      : s.lines.map((l) => "<li>" + esc(l.replace(/^- /, "")) + "</li>").join(
        "",
      );
    const tag = s.name.startsWith("Slices") ? "ol" : "ul";
    return "<h2>" + esc(s.name) + "</h2><" + tag + ">" + items + "</" + tag +
      ">";
  }).join("");
  const pivots = p.pivots.length
    ? "<h2>Changed since the plan, oldest first</h2><ul>" +
      p.pivots.map((v) =>
        "<li><b>" + esc(v.subject.slice(7)) + "</b>" +
        (v.body ? " " + esc(v.body) : "") + "</li>"
      ).join("") +
      "</ul>"
    : "";
  return '<!doctype html><meta charset="utf-8"><title>' + esc(p.title) +
    "</title>" + style + "<h1>" +
    esc(p.title) + "</h1>" + graph(p) + pivots +
    (pivots ? "<h2>As first planned</h2>" : "") + body;
}

export function hasDisplay(
  env: Record<string, string | undefined>,
  os = platform(),
): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  if (os === "darwin" || os === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function opener(): string[] {
  if (process.env.MO_OPEN) return [process.env.MO_OPEN];
  if (platform() === "darwin") return ["open"];
  if (platform() === "win32") return ["cmd", "/c", "start", ""];
  return ["xdg-open"];
}

function main(argv: string[]): number {
  const args = argv.filter((a) => a !== "--chat");
  const [base, branch] = args;
  if (!base || !branch) {
    console.error("usage: plan-page.ts <base> <branch> [--chat]");
    return 2;
  }
  const plan = foldPlan(readCommits(base, branch));
  if (!argv.includes("--chat") && hasDisplay(process.env)) {
    // A fresh folder, so a planted file in a shared temp folder is never followed.
    const file = join(mkdtempSync(join(tmpdir(), "plan-")), "plan.html");
    writeFileSync(file, html(plan), { flag: "wx" });
    const [cmd = "xdg-open", ...rest] = opener();
    const rawTimeout = Number(process.env.MO_OPEN_TIMEOUT_MS);
    const timeout =
      Number.isInteger(rawTimeout) && rawTimeout > 0 && rawTimeout <= 0x7fffffff
        ? rawTimeout
        : 5000;
    // An opener that stays in the foreground must not hang the handover.
    const r = spawnSync(cmd, [...rest, file], {
      stdio: "ignore",
      timeout,
    });
    if (r.status === 0) {
      console.log("page: " + file);
      return 0;
    }
    console.error("plan-page: " + cmd + " did not open the page");
    console.log(markdown(plan));
    console.log("page: " + file);
    return 0;
  }
  console.log(markdown(plan));
  return 0;
}

if (import.meta.main ?? process.argv[1]?.endsWith("plan-page.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error("plan-page: " + (e as Error).message);
    process.exitCode = 1;
  }
}
