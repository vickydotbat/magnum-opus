// A to-do list on local memory, shared by every worktree of a clone.
//   lib/run-ts lib/todo.ts add <text>
//   lib/run-ts lib/todo.ts list
//   lib/run-ts lib/todo.ts done <number>
// Each item keeps its number for good, so a number from one list still names
// the same item after someone else adds or finishes one. Finished items stay in
// the memory, marked done, and list leaves them out. Run memory.ts setup first.
import process from "node:process";
import { type Git, gitIn, read, update } from "./memory.ts";

const FILE = "todo";
type Item = { n: number; done: boolean; text: string };

function parse(text: string): Item[] {
  return text.split("\n").flatMap((l) => {
    const m = /^(open|done) (\d+) (.*)$/.exec(l);
    return m
      ? [{ done: m[1] === "done", n: Number(m[2]), text: m[3] ?? "" }]
      : [];
  });
}

const format = (items: Item[]) =>
  items.map((i) => (i.done ? "done " : "open ") + i.n + " " + i.text + "\n")
    .join("");

export function add(git: Git, text: string): number {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("a to-do needs some text");
  let n = 0;
  update(git, FILE, (old) => {
    const items = parse(old);
    n = Math.max(0, ...items.map((i) => i.n)) + 1;
    return format([...items, { n, done: false, text: clean }]);
  });
  return n;
}

export function list(git: Git): Item[] {
  return parse(read(git, FILE)).filter((i) => !i.done);
}

export function done(git: Git, n: number): void {
  update(git, FILE, (old) => {
    const items = parse(old);
    const item = items.find((i) => i.n === n && !i.done);
    if (!item) throw new Error("no open to-do numbered " + n);
    item.done = true;
    return format(items);
  });
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const git = gitIn(process.cwd());
  if (cmd === "add" && rest.length) {
    console.log("added " + add(git, rest.join(" ")));
    return 0;
  }
  if (cmd === "list" && !rest.length) {
    for (const i of list(git)) console.log(i.n + " " + i.text);
    return 0;
  }
  if (cmd === "done" && rest.length === 1 && /^\d+$/.test(rest[0] ?? "")) {
    done(git, Number(rest[0]));
    return 0;
  }
  console.error("usage: todo.ts add <text> | list | done <number>");
  return 2;
}

if (import.meta.main ?? process.argv[1]?.endsWith("todo.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error("todo: " + (e as Error).message);
    process.exitCode = 1;
  }
}
