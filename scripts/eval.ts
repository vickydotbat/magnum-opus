// Runs a plugin's eval suite:
// scripts/eval [--plugin <name>] [claude plugin eval options].
// The plugin is magnum-opus unless --plugin names another under plugins/.
// claude plugin eval builds its run folder under TMPDIR, and on Linux it also
// denies writes to /tmp, /var/tmp, /dev/shm and /run/shm, so a run under one of
// them can write nowhere. The sandbox also needs a short path for its sockets.
// So the run goes in a fresh folder under a short base outside those roots.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deniedRoots = ["/tmp", "/var/tmp", "/dev/shm", "/run/shm"];

// A folder that does not resolve counts as denied, so it is never used.
function denied(dir: string): boolean {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return true;
  }
  return deniedRoots.some((d) => real === d || real.startsWith(d + "/"));
}

// shortcut: a 51-character run folder broke the sandbox and a 29-character one
// worked, so the base is capped at 25 characters, a run folder of 40. Measure the
// real limit if a run ever fails below it. The cap measures the path as given.
function pickBase(): string | undefined {
  for (const raw of [process.env.TMPDIR, process.env.XDG_RUNTIME_DIR]) {
    const b = raw?.endsWith("/") ? raw.slice(0, -1) : raw;
    if (b && b.length <= 25 && !denied(b)) return b;
  }
  return undefined;
}

// The run seals what it leaves with mode 000, so open it before removing it.
function unseal(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  chmodSync(path, st.mode | 0o700);
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) unseal(join(path, name));
  }
}

const base = pickBase();
if (!base) {
  console.error(
    "scripts/eval: no temp folder of 25 characters or fewer outside /tmp, /var/tmp, /dev/shm and /run/shm.",
  );
  console.error(
    "Set TMPDIR to a short folder outside them, then run it again.",
  );
  process.exit(2);
}
const args = process.argv.slice(2);
let plugin = "magnum-opus";
const named = args.flatMap((a, i) => /^--plugin(=|$)/.test(a) ? [i] : []);
if (named.length > 1) {
  console.error("scripts/eval: give --plugin once.");
  process.exit(2);
}
const at = named[0];
if (at !== undefined) {
  const a = args[at]!;
  plugin = a.startsWith("--plugin=") ? a.slice(9) : args[at + 1] ?? "";
  args.splice(at, a.startsWith("--plugin=") ? 1 : 2);
}
const target = join(root, "plugins", plugin);
if (!/^[a-z0-9-]+$/.test(plugin) || !existsSync(join(target, "evals"))) {
  console.error(`scripts/eval: no plugin with evals is named '${plugin}'.`);
  process.exit(2);
}
const tmp = mkdtempSync(join(base, "mo-eval."));
const keep = args.includes("--keep-temp");
if (keep) console.error(`Keeping the run folders in ${tmp}`);

function cleanup(): void {
  if (keep) return;
  try {
    unseal(tmp);
  } catch {
    // rmSync below reports nothing either way, as rm -rf did.
  }
  rmSync(tmp, { recursive: true, force: true });
}

const child = spawn(
  "claude",
  ["plugin", "eval", target, ...args],
  { stdio: "inherit", env: { ...process.env, TMPDIR: tmp } },
);
for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => child.kill(sig));
}
child.on("error", (e) => {
  console.error(`scripts/eval: could not start claude: ${e.message}`);
  cleanup();
  process.exit(127);
});
child.on("exit", (code, signal) => {
  cleanup();
  process.exit(code ?? 128 + (signal ? constants.signals[signal] : 0));
});
