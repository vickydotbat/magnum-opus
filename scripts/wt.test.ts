// Checks hermetic's wt guards, lastMade canonicalization, and symlinked sweep
// against real repos and a stub wt (plus conditional real wt where installed).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  decide,
  type Decision,
} from "../plugins/hermetic/lib/main-checkout.ts";
import { sweep } from "../plugins/hermetic/lib/sweep.ts";
import { lastMade, noteMade } from "../plugins/hermetic/lib/worktrees.ts";
import { guard, type Verdict } from "../plugins/hermetic/lib/write-guard.ts";
import { loadCase } from "./eval-lib/case.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "hermetic-wt.")));
const restrictedDirs: string[] = [];
after(() => {
  for (const d of restrictedDirs) {
    try {
      chmodSync(d, 0o700);
    } catch {
      // already removed
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});

const emptyConfig = join(scratch, "gitconfig");
writeFileSync(emptyConfig, "");

const baseGitEnv: Record<string, string> = {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
Object.assign(process.env, {
  XDG_STATE_HOME: join(scratch, "state"),
  ...baseGitEnv,
});

const realWtCheck = spawnSync("wt", ["--version"], { encoding: "utf8" });
const hasRealWt = realWtCheck.status === 0;
const origPath = process.env.PATH ?? "";

function ok(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...baseGitEnv },
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return (r.stdout ?? "").trim();
}

let repoIdx = 0;
function makeRepo(opts: { remote?: boolean } = {}) {
  const top = join(scratch, `r${repoIdx++}`);
  ok(scratch, "init", "-q", "-b", "main", top);
  writeFileSync(join(top, "README.md"), "one\n");
  ok(top, "add", "-A");
  ok(top, "commit", "-q", "-m", "init");
  if (opts.remote) {
    const origin = `${top}.git`;
    const forge = `${top}.forge`;
    ok(scratch, "init", "-q", "--bare", "-b", "main", origin);
    ok(top, "remote", "add", "origin", origin);
    ok(top, "push", "-q", "-u", "origin", "main");
    ok(top, "remote", "set-head", "origin", "--auto");
    ok(scratch, "clone", "-q", origin, forge);
    return { top, origin, forge };
  }
  return { top, origin: "", forge: "" };
}

let sessIdx = 0;
const session = () => ({ session: `wt-sess-${sessIdx++}` });

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

type StubCall = {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean | undefined;
};

let stubIdx = 0;
function createStubWt() {
  const box = join(scratch, `stub-${stubIdx++}`);
  const binDir = join(box, "bin");
  mkdirSync(binDir, { recursive: true });
  const logFile = join(box, "calls.jsonl");
  const modeFile = join(box, "mode.txt");
  writeFileSync(modeFile, "ok");

  const stubTs = join(box, "stub-wt.ts");
  writeFileSync(
    stubTs,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";

const LOG_FILE = ${JSON.stringify(logFile)};
const MODE_FILE = ${JSON.stringify(modeFile)};

const argv = process.argv.slice(2);
let cDir = "";
let cfgPath = "";
const cfgSets: string[] = [];
let format = "text";
const pos: string[] = [];

for (let i = 0; i < argv.length; i++) {
  const a = argv[i] ?? "";
  if (a === "-C") cDir = argv[++i] ?? "";
  else if (a.startsWith("-C") && a.length > 2) cDir = a.slice(2);
  else if (a === "--config") cfgPath = argv[++i] ?? "";
  else if (a.startsWith("--config=")) cfgPath = a.slice(9);
  else if (a === "--config-set") cfgSets.push(argv[++i] ?? "");
  else if (a.startsWith("--config-set=")) cfgSets.push(a.slice(13));
  else if (a === "--format") format = argv[++i] ?? "text";
  else if (a.startsWith("--format=")) format = a.slice(9);
  else if (a.startsWith("-")) continue;
  else pos.push(a);
}

const workCwd = cDir ? resolve(process.cwd(), cDir) : process.cwd();
appendFileSync(
  LOG_FILE,
  JSON.stringify({
    argv,
    cwd: workCwd,
    env: {
      WORKTRUNK_WORKTREE_PATH: process.env.WORKTRUNK_WORKTREE_PATH,
      WORKTRUNK_CONFIG_PATH: process.env.WORKTRUNK_CONFIG_PATH,
      WORKTRUNK_VERBOSE: process.env.WORKTRUNK_VERBOSE,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      HOME: process.env.HOME,
    },
    stdinIsTTY: process.stdin.isTTY,
  }) + "\\n",
);

const mode = readFileSync(MODE_FILE, "utf8").trim();
if (mode === "fail") {
  process.stderr.write("stub wt failing\\n");
  process.exit(1);
}
if (mode === "bad-json") {
  process.stdout.write("{not valid json\\n");
  process.exit(0);
}
if (mode === "no-path") {
  process.stdout.write(JSON.stringify({ name: "eval", template: pos[2] ?? "", result: "" }) + "\\n");
  process.exit(0);
}
if (mode === "sleep") {
  await new Promise((r) => setTimeout(r, 5000));
  process.exit(0);
}
if (mode === "outside") {
  process.stdout.write(JSON.stringify({ name: "eval", template: pos[2] ?? "", result: "/tmp/outside-worktree" }) + "\\n");
  process.exit(0);
}

const readWorktreePathFromToml = (file: string): string | null => {
  try {
    const text = readFileSync(file, "utf8");
    const m = /^\\s*worktree-path\\s*=\\s*(?:"([^"]*)"|'([^']*)')/m.exec(text);
    return m ? (m[1] ?? m[2] ?? null) : null;
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    process.stderr.write("config read error: " + String(e) + "\\n");
    process.exit(1);
  }
};

let template = "../{{ repo }}.{{ branch | sanitize }}";
const explicitCfg = cfgPath
  ? resolve(workCwd, cfgPath)
  : process.env.WORKTRUNK_CONFIG_PATH !== undefined
  ? process.env.WORKTRUNK_CONFIG_PATH
  : process.env.XDG_CONFIG_HOME
  ? join(process.env.XDG_CONFIG_HOME, "worktrunk", "config.toml")
  : process.env.HOME
  ? join(process.env.HOME, ".config", "worktrunk", "config.toml")
  : "";

if (explicitCfg !== "") {
  const fromCfg = readWorktreePathFromToml(explicitCfg);
  if (fromCfg !== null) template = fromCfg;
}
if (process.env.WORKTRUNK_WORKTREE_PATH !== undefined) {
  template = process.env.WORKTRUNK_WORKTREE_PATH;
}
for (const s of cfgSets) {
  const m = /^\\s*worktree-path\\s*=\\s*(?:"([^"]*)"|'([^']*)')/.exec(s);
  if (m) template = m[1] ?? m[2] ?? template;
}

if (pos[0] === "step" && pos[1] === "eval") {
  const expr = pos[2] ?? "";
  const m = /^\\{\\{\\s*expected_worktree_path_of_branch\\((.+)\\)\\s*\\}\\}$/.exec(expr);
  if (!m) {
    process.stderr.write("unexpected template: " + expr + "\\n");
    process.exit(2);
  }
  const branch = JSON.parse(m[1]!) as string;
  const sanitized = branch.replaceAll("/", "-");
  let repoRoot = workCwd;
  for (let d = workCwd; d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      repoRoot = d;
      break;
    }
  }
  const result = template.includes(".worktrees/")
    ? join(repoRoot, ".worktrees", sanitized)
    : join(dirname(repoRoot), basename(repoRoot) + "." + sanitized);
  if (format === "json") {
    process.stdout.write(JSON.stringify({ name: "eval", template: expr, result }) + "\\n");
  } else {
    process.stdout.write(result + "\\n");
  }
  process.exit(0);
}
process.exit(0);
`,
  );

  const isDeno = basename(process.execPath).startsWith("deno");
  const wtBin = join(binDir, "wt");
  const execLine = isDeno
    ? `exec '${process.execPath}' run --quiet --no-config --no-lock --allow-all '${stubTs}' "$@"`
    : `exec '${process.execPath}' '${stubTs}' "$@"`;
  writeFileSync(wtBin, `#!/bin/sh\n${execLine}\n`);
  chmodSync(wtBin, 0o755);

  return {
    binDir,
    wtBin,
    logFile,
    setMode(m: "ok" | "fail" | "bad-json" | "no-path" | "sleep" | "outside") {
      writeFileSync(modeFile, m);
    },
    clearLog() {
      writeFileSync(logFile, "");
    },
    calls(): StubCall[] {
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as StubCall);
    },
  };
}

// A PATH that includes git and standard tools, with every wt binary stripped.
function pathWithoutWt(): string {
  const box = join(scratch, `nowt-${stubIdx++}`);
  const out: string[] = [];
  let mIdx = 0;
  for (const dir of origPath.split(":").filter(Boolean)) {
    if (!existsSync(dir)) continue;
    if (!existsSync(join(dir, "wt"))) {
      out.push(dir);
      continue;
    }
    const mirror = join(box, `m-${mIdx++}`);
    mkdirSync(mirror, { recursive: true });
    for (const entry of ["git", "sh", "bash", "env", "deno", "node"]) {
      const target = join(dir, entry);
      if (existsSync(target)) {
        try {
          accessSync(target, constants.X_OK);
          symlinkSync(target, join(mirror, entry));
        } catch {
          // ignore
        }
      }
    }
    out.push(mirror);
  }
  return out.join(":");
}

const refused = (d: Decision, ...words: string[]) => {
  assert.equal(d.kind, "refuse", JSON.stringify(d));
  assert.equal((d as { barrier?: true }).barrier, true, JSON.stringify(d));
  const msg = (d as { message: string }).message;
  for (const w of words) {
    assert.ok(msg.includes(w), `${w} missing from: ${msg}`);
  }
  return msg;
};

const passes = (d: Decision) => assert.equal(d.kind, "pass", JSON.stringify(d));

const denied = (v: Verdict, ...words: string[]) => {
  assert.equal(v.kind, "deny", JSON.stringify(v));
  const msg = (v as { message: string }).message;
  for (const w of words) {
    assert.ok(msg.includes(w), `${w} missing from: ${msg}`);
  }
  return msg;
};

function ageWorktree(wt: string) {
  const gitDir = ok(wt, "rev-parse", "--absolute-git-dir");
  const then = new Date(Date.now() - 90 * 60 * 1000);
  for (const f of ["index", "HEAD", join("logs", "HEAD")]) {
    if (existsSync(join(gitDir, f))) utimesSync(join(gitDir, f), then, then);
  }
}

test("E1: wt switch --create under .worktrees/ passes via config, env, or --config-set and sets canonical lastMade", () => {
  const stub = createStubWt();
  const realTop = makeRepo().top;
  const symTop = join(scratch, `sym-${repoIdx++}`);
  symlinkSync(realTop, symTop);
  const xdg = join(scratch, `xdg-${repoIdx++}`);
  mkdirSync(join(xdg, "worktrunk"), { recursive: true });
  writeFileSync(join(xdg, "worktrunk", "config.toml"), "");
  const cfgFile = join(scratch, `cfg-${repoIdx++}.toml`);
  writeFileSync(
    cfgFile,
    'worktree-path = ".worktrees/{{ branch | sanitize }}"\n',
  );

  const envBase = {
    PATH: `${stub.binDir}:${origPath}`,
    XDG_CONFIG_HOME: xdg,
    WORKTRUNK_CONFIG_PATH: undefined,
    WORKTRUNK_WORKTREE_PATH: undefined,
  };

  withEnv(envBase, () => {
    // 1. --config file
    const s1 = session();
    passes(
      decide(`wt --config ${cfgFile} switch --create fix`, realTop, {
        who: s1,
      }),
    );
    assert.equal(lastMade(s1.session), join(realTop, ".worktrees", "fix"));

    // 2. --config-set (after subcommand too)
    const s2 = session();
    passes(
      decide(
        `wt switch --create fix --config-set 'worktree-path = ".worktrees/{{ branch | sanitize }}"'`,
        realTop,
        { who: s2 },
      ),
    );
    assert.equal(lastMade(s2.session), join(realTop, ".worktrees", "fix"));
  });

  // 3. WORKTRUNK_WORKTREE_PATH via symlinked repo root canonicalizes lastMade and steers follow-up refusals
  withEnv(
    {
      ...envBase,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
    },
    () => {
      const s3 = session();
      passes(decide("wt switch --create fix", symTop, { who: s3 }));
      const realFix = join(realTop, ".worktrees", "fix");
      assert.equal(lastMade(s3.session), realFix);

      ok(realTop, "worktree", "add", "-q", "-b", "fix", realFix);
      refused(decide("touch x", symTop, { who: s3 }), realFix);
      denied(guard(join(symTop, "x"), s3), realFix);
    },
  );
});

test("E2: unreadable config, out-of-tree eval, eval failure, timeout, or absent wt refuses before creating sibling worktree", () => {
  const stub = createStubWt();
  const { top } = makeRepo();
  const xdgOk = join(scratch, `xdg-ok-${repoIdx++}`);
  mkdirSync(join(xdgOk, "worktrunk"), { recursive: true });
  writeFileSync(join(xdgOk, "worktrunk", "config.toml"), "");

  // 1. Unreadable ~/.config/worktrunk ($XDG_CONFIG_HOME/worktrunk)
  const xdgLocked = join(scratch, `xdg-locked-${repoIdx++}`);
  const wtCfgDir = join(xdgLocked, "worktrunk");
  mkdirSync(wtCfgDir, { recursive: true });
  writeFileSync(
    join(wtCfgDir, "config.toml"),
    'worktree-path = ".worktrees/{{ branch }}"\n',
  );
  chmodSync(wtCfgDir, 0o000);
  restrictedDirs.push(wtCfgDir);
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      XDG_CONFIG_HOME: xdgLocked,
      WORKTRUNK_CONFIG_PATH: undefined,
      WORKTRUNK_WORKTREE_PATH: undefined,
    },
    () => {
      refused(
        decide("wt switch --create fix", top, { who: session() }),
        "git worktree add -b fix .worktrees/fix",
      );
      assert.equal(
        existsSync(join(dirname(top), `${basename(top)}.fix`)),
        false,
      );
    },
  );
  chmodSync(wtCfgDir, 0o700);

  // 2. Outside .worktrees/ (default template, fail, bad-json, empty, timeout)
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      XDG_CONFIG_HOME: xdgOk,
      WORKTRUNK_CONFIG_PATH: undefined,
      WORKTRUNK_WORKTREE_PATH: undefined,
    },
    () => {
      stub.setMode("ok"); // unconfigured -> ../<repo>.fix
      refused(
        decide("wt switch --create fix", top, { who: session() }),
        "git worktree add -b fix .worktrees/fix",
      );

      for (const mode of ["fail", "bad-json", "no-path", "outside"] as const) {
        stub.setMode(mode);
        refused(
          decide(
            `wt --config-set 'worktree-path = ".worktrees/{{ branch }}"' switch --create fix`,
            top,
            { who: session() },
          ),
          "git worktree add -b fix .worktrees/fix",
        );
      }

      stub.setMode("sleep");
      const t0 = Date.now();
      refused(
        decide(
          `wt --config-set 'worktree-path = ".worktrees/{{ branch }}"' switch --create fix`,
          top,
          { who: session(), deadline: t0 + 600 },
        ),
        "git worktree add -b fix .worktrees/fix",
      );
      assert.ok(Date.now() - t0 < 2000, "timeout exceeded deadline");
    },
  );

  // 3. Absent wt on PATH
  withEnv(
    {
      PATH: pathWithoutWt(),
      XDG_CONFIG_HOME: xdgOk,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch }}",
    },
    () => {
      refused(
        decide("wt switch --create fix", top, { who: session() }),
        "git worktree add -b fix .worktrees/fix",
      );
    },
  );
});

test("E3: inline env, env -u/-i, prior export/unset drift, and -C/--config resolution", () => {
  const stub = createStubWt();
  const { top } = makeRepo();
  const sub = join(top, "sub");
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    join(sub, "c.toml"),
    'worktree-path = ".worktrees/{{ branch | sanitize }}"\n',
  );
  const altCfg = join(scratch, `alt-${repoIdx++}.toml`);
  writeFileSync(
    altCfg,
    'worktree-path = ".worktrees/{{ branch | sanitize }}"\n',
  );
  const xdgInTree = join(scratch, `xdg-in-${repoIdx++}`);
  mkdirSync(join(xdgInTree, "worktrunk"), { recursive: true });
  writeFileSync(
    join(xdgInTree, "worktrunk", "config.toml"),
    'worktree-path = ".worktrees/{{ branch }}"\n',
  );
  const xdgDefault = join(scratch, `xdg-def-${repoIdx++}`);
  mkdirSync(join(xdgDefault, "worktrunk"), { recursive: true });
  writeFileSync(join(xdgDefault, "worktrunk", "config.toml"), "");

  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      XDG_CONFIG_HOME: xdgDefault,
      WORKTRUNK_CONFIG_PATH: undefined,
      WORKTRUNK_WORKTREE_PATH: undefined,
    },
    () => {
      // Inline WORKTRUNK_WORKTREE_PATH, WORKTRUNK_CONFIG_PATH, XDG_CONFIG_HOME forwarded
      stub.clearLog();
      passes(
        decide(
          "WORKTRUNK_WORKTREE_PATH='.worktrees/{{ branch | sanitize }}' wt switch --create fix",
          top,
          { who: session() },
        ),
      );
      assert.equal(
        stub.calls().at(-1)?.env.WORKTRUNK_WORKTREE_PATH,
        ".worktrees/{{ branch | sanitize }}",
      );

      passes(
        decide(`WORKTRUNK_CONFIG_PATH=${altCfg} wt switch --create fix`, top, {
          who: session(),
        }),
      );
      passes(
        decide(`XDG_CONFIG_HOME=${xdgInTree} wt switch --create fix`, top, {
          who: session(),
        }),
      );

      // Expanding env assignment fails closed
      refused(
        decide('WORKTRUNK_WORKTREE_PATH="$P" wt switch --create fix', top, {
          who: session(),
        }),
      );

      // wt -C sub --config ./c.toml resolves ./c.toml relative to sub (not top)
      passes(
        decide("wt -C sub --config ./c.toml switch --create fix", top, {
          who: session(),
        }),
      );
      passes(
        decide("wt --config ./c.toml -C sub switch --create fix", top, {
          who: session(),
        }),
      );
    },
  );

  // env -u / env -i dropping in-tree override refuses, and prior export/unset drift fails closed
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      XDG_CONFIG_HOME: xdgDefault,
      WORKTRUNK_CONFIG_PATH: undefined,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
    },
    () => {
      refused(
        decide("env -u WORKTRUNK_WORKTREE_PATH wt switch --create fix", top, {
          who: session(),
        }),
      );
      refused(
        decide(`env -i PATH=${stub.binDir} wt switch --create fix`, top, {
          who: session(),
        }),
      );

      for (
        const cmd of [
          "export WORKTRUNK_WORKTREE_PATH='.worktrees/{{ branch }}'; wt switch --create fix",
          "unset WORKTRUNK_WORKTREE_PATH && wt switch --create fix",
          "WORKTRUNK_WORKTREE_PATH='.worktrees/{{ branch }}'; wt switch --create fix",
          "source ./env.sh && wt switch --create fix",
        ]
      ) {
        refused(decide(cmd, top, { who: session() }));
      }
      // Subshell export does not leak drift to the outer shell
      passes(
        decide(
          "(export WORKTRUNK_WORKTREE_PATH=/tmp/x; true); wt switch --create fix",
          top,
          { who: session() },
        ),
      );
    },
  );
});

test("E4: --path escapes, nesting inside linked worktrees, symlink escapes, --clobber, expanded branch, and bare repos", () => {
  const stub = createStubWt();
  const { top } = makeRepo();
  const wtA = join(top, ".worktrees", "a");
  ok(top, "worktree", "add", "-q", "-b", "a", wtA);
  const outsideDir = join(scratch, `outside-${repoIdx++}`);
  mkdirSync(join(outsideDir, "sub"), { recursive: true });
  symlinkSync(join(outsideDir, "sub"), join(top, ".worktrees", "link"));

  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
    },
    () => {
      for (
        const [cwd, cmd] of [
          [top, "wt switch -c esc --path .worktrees/../escape"],
          [top, "wt switch -c esc --path .worktrees"],
          [top, "wt switch -c esc --path .worktrees/link/sub"],
          [top, "wt switch -c esc --path .worktrees/link/../inside"],
          [top, "wt switch -c fix --clobber"],
          [top, 'wt switch -c "$BRANCH"'],
          [wtA, "wt switch -c nested --path .worktrees/b"],
          [wtA, `wt switch -c nested --path ${wtA}/sub`],
          [wtA, "wt switch -c esc --path ../../escape"],
          [wtA, "wt switch -c fix --clobber"],
        ] as const
      ) {
        refused(decide(cmd, cwd, { who: session() }));
      }

      // From .worktrees/a, --path ../b resolves to <top>/.worktrees/b and passes
      const s = session();
      passes(decide("wt switch -c b --path ../b", wtA, { who: s }));
      assert.equal(lastMade(s.session), join(top, ".worktrees", "b"));
    },
  );

  // Symlinked .worktrees folder outside top refuses too
  const topSym = makeRepo().top;
  const outStore = join(scratch, `store-${repoIdx++}`);
  mkdirSync(outStore, { recursive: true });
  symlinkSync(outStore, join(topSym, ".worktrees"));
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
    },
    () => {
      refused(decide("wt switch --create fix", topSym, { who: session() }));
    },
  );

  // Bare repo passes without config
  const bare = join(scratch, `bare-${repoIdx++}.git`);
  ok(scratch, "init", "-q", "--bare", "-b", "main", bare);
  withEnv({
    PATH: `${stub.binDir}:${origPath}`,
    WORKTRUNK_WORKTREE_PATH: undefined,
  }, () => {
    passes(decide("wt switch --create fix", bare, { who: session() }));
  });
});

test("E5: existing worktrees check listWorktrees before eval, and refused chained segments never persist lastMade", () => {
  const stub = createStubWt();
  const { top } = makeRepo();
  const outsideWt = join(scratch, `out-wt-${repoIdx++}`);
  const fixWt = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "outb", outsideWt);
  ok(top, "worktree", "add", "-q", "-b", "fix", fixWt);

  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      WORKTRUNK_WORKTREE_PATH: "../{{ repo }}.{{ branch }}",
    },
    () => {
      stub.clearLog();
      const sOut = session();
      passes(decide("wt switch outb", top, { who: sOut }));
      assert.equal(
        stub.calls().length,
        0,
        "eval must not run for existing outb worktree",
      );
      assert.equal(lastMade(sOut.session), null);

      const sMain = session();
      passes(decide("wt switch main", top, { who: sMain }));
      assert.equal(stub.calls().length, 0, "eval must not run for main");
      assert.equal(lastMade(sMain.session), null);

      const sFix = session();
      passes(decide("wt switch fix", top, { who: sFix }));
      assert.equal(
        stub.calls().length,
        0,
        "eval must not run for existing .worktrees/fix",
      );
      assert.equal(lastMade(sFix.session), fixWt);

      // Non-existent branch without --create (eval fails outside) never overwrites prior lastMade
      const sPrior = session();
      noteMade(sPrior.session, fixWt);
      refused(decide("wt switch ghost", top, { who: sPrior }));
      assert.equal(lastMade(sPrior.session), fixWt);
    },
  );

  // Refused chained segments never persist lastMade, and nonexistent branch without --create never overwrites it
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
    },
    () => {
      const sGhost = session();
      noteMade(sGhost.session, fixWt);
      passes(decide("wt switch ghost", top, { who: sGhost }));
      assert.equal(lastMade(sGhost.session), fixWt);

      for (
        const cmd of [
          "wt switch --create fix && touch README.md",
          "sh -c 'wt switch --create fix' && rm README.md",
          "wt switch --create fix && wt switch --create other --clobber",
        ]
      ) {
        const sChain = session();
        refused(decide(cmd, top, { who: sChain }));
        assert.equal(
          lastMade(sChain.session),
          null,
          `lastMade leaked on: ${cmd}`,
        );
      }
    },
  );
});

test("E6: quotes/templates in valid branch names JSON-encode safely, invalid names fail closed, eval runs non-TTY verbose=0", () => {
  const stub = createStubWt();
  const { top } = makeRepo();

  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch | sanitize }}",
      WORKTRUNK_VERBOSE: "2",
    },
    () => {
      stub.clearLog();
      passes(decide(`wt switch -c 'a"b'`, top, { who: session() }));
      passes(decide(`wt switch -c 'a{{1+1}}b'`, top, { who: session() }));
      const calls = stub.calls();
      assert.equal(calls.length, 2);
      for (const c of calls) {
        assert.ok(!c.stdinIsTTY, `expected non-TTY, got ${c.stdinIsTTY}`);
        assert.equal(c.env.WORKTRUNK_VERBOSE, "0");
      }
      assert.ok(
        calls[0]!.argv.includes(
          '{{ expected_worktree_path_of_branch("a\\"b") }}',
        ),
      );
      assert.ok(
        calls[1]!.argv.includes(
          '{{ expected_worktree_path_of_branch("a{{1+1}}b") }}',
        ),
      );

      stub.clearLog();
      for (
        const bad of [
          "wt switch -c bad..name",
          "wt switch -c pr:123",
          "wt switch -c 'a\\b'",
        ]
      ) {
        refused(decide(bad, top, { who: session() }));
      }
      assert.equal(
        stub.calls().length,
        0,
        "invalid branch names must fail before eval",
      );
    },
  );
});

test("E7: sweep removes clean, idle, landed worktree under symlinked root and cleans nested dir while keeping branch", () => {
  const r = makeRepo({ remote: true });
  const symTop = join(scratch, `sym-sweep-${repoIdx++}`);
  symlinkSync(r.top, symTop);

  const nestedWt = join(r.top, ".worktrees", "feat", "done");
  ok(r.top, "worktree", "add", "-q", "-b", "feat/done", nestedWt);
  writeFileSync(join(nestedWt, "done.txt"), "done\n");
  ok(nestedWt, "add", "-A");
  ok(nestedWt, "commit", "-q", "-m", "feat done");
  ok(nestedWt, "push", "-q", "-u", "origin", "feat/done");
  ageWorktree(nestedWt);

  // Point gitdir through the symlinked root so git worktree list emits the symlinked path
  const commonGitDir = ok(
    r.top,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const wtAdminDir = basename(ok(nestedWt, "rev-parse", "--absolute-git-dir"));
  writeFileSync(
    join(commonGitDir, "worktrees", wtAdminDir, "gitdir"),
    `${join(symTop, ".worktrees", "feat", "done", ".git")}\n`,
  );

  ok(r.forge, "fetch", "-q", "origin");
  ok(r.forge, "merge", "-q", "--squash", "origin/feat/done");
  ok(r.forge, "commit", "-q", "-m", "Squash feat/done");
  ok(r.forge, "push", "-q", "origin", "main");
  ok(r.forge, "push", "-q", "origin", "--delete", "feat/done");

  const swept = sweep(symTop, { fetch: true, deadline: Date.now() + 10000 });
  assert.equal(swept.removed.length, 1, JSON.stringify(swept));
  assert.equal(
    existsSync(nestedWt),
    false,
    "worktree directory should be removed",
  );
  assert.equal(
    existsSync(join(r.top, ".worktrees", "feat")),
    false,
    "empty nested parent dir should be removed",
  );
  assert.equal(
    spawnSync("git", [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/heads/feat/done",
    ], { cwd: r.top }).status,
    0,
    "branch feat/done must remain",
  );
});

test(
  "E7 (real wt): wt-created landed worktree under symlinked root sweeps cleanly while branch remains",
  { skip: !hasRealWt && "wt is not installed" },
  () => {
    const r = makeRepo({ remote: true });
    const symTop = join(scratch, `sym-realwt-${repoIdx++}`);
    symlinkSync(r.top, symTop);
    const xdg = join(scratch, `xdg-realwt-${repoIdx++}`);
    mkdirSync(join(xdg, "worktrunk"), { recursive: true });
    writeFileSync(join(xdg, "worktrunk", "config.toml"), "");

    withEnv(
      {
        XDG_CONFIG_HOME: xdg,
        WORKTRUNK_CONFIG_PATH: undefined,
        WORKTRUNK_WORKTREE_PATH: undefined,
      },
      () => {
        const s = session();
        const cmd =
          `wt --config-set 'worktree-path = ".worktrees/{{ branch | sanitize }}"' switch --create done`;
        passes(decide(cmd, symTop, { who: s }));
        const realDone = join(r.top, ".worktrees", "done");
        assert.equal(lastMade(s.session), realDone);

        const runReal = spawnSync(
          "wt",
          [
            "-C",
            symTop,
            "--config-set",
            'worktree-path = ".worktrees/{{ branch | sanitize }}"',
            "switch",
            "--create",
            "done",
            "--no-cd",
          ],
          {
            cwd: symTop,
            encoding: "utf8",
            env: { ...process.env, WORKTRUNK_VERBOSE: "0" },
          },
        );
        assert.equal(runReal.status, 0, runReal.stdout + runReal.stderr);
        assert.ok(existsSync(realDone));

        writeFileSync(join(realDone, "done.txt"), "done\n");
        ok(realDone, "add", "-A");
        ok(realDone, "commit", "-q", "-m", "done");
        ok(realDone, "push", "-q", "-u", "origin", "done");
        ageWorktree(realDone);

        ok(r.forge, "fetch", "-q", "origin");
        ok(r.forge, "merge", "-q", "--squash", "origin/done");
        ok(r.forge, "commit", "-q", "-m", "Squash done");
        ok(r.forge, "push", "-q", "origin", "main");
        ok(r.forge, "push", "-q", "origin", "--delete", "done");

        const swept = sweep(symTop, {
          fetch: true,
          deadline: Date.now() + 10000,
        });
        assert.deepEqual(swept.removed, [realDone]);
        assert.equal(existsSync(realDone), false);
        assert.equal(
          spawnSync("git", [
            "show-ref",
            "--verify",
            "--quiet",
            "refs/heads/done",
          ], { cwd: r.top }).status,
          0,
        );
      },
    );
  },
);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hermeticPlugin = join(repoRoot, "plugins", "hermetic");
const hermeticRunTs = join(hermeticPlugin, "lib", "run-ts");

function runHook(script: string, event: unknown, ...args: string[]) {
  const r = spawnSync(
    hermeticRunTs,
    ["--hook", join(hermeticPlugin, "hooks", script), ...args],
    {
      cwd: hermeticPlugin,
      input: JSON.stringify(event),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  const out = (r.stdout ?? "").trim();
  return out ? (JSON.parse(out) as Record<string, unknown>) : null;
}

test("E8: wt merge, wt step push, and git wt merge are refused in guarded repos and pass when hermetic.guard is off", () => {
  const { top } = makeRepo({ remote: true });
  const fix = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "fix", fix);
  ok(
    top,
    "worktree",
    "add",
    "-q",
    "-b",
    "other",
    join(top, ".worktrees", "other"),
  );

  for (
    const cmd of [
      "wt merge",
      "wt merge main",
      "wt step push",
      "wt step push main",
      "wt step push other",
      "git wt merge",
      `git -C ${top} wt merge`,
    ]
  ) {
    refused(decide(cmd, fix, { who: session() }));
  }

  // Opted-out repo (cwd or -C target) passes
  const optedOut = makeRepo().top;
  const optFix = join(optedOut, ".worktrees", "fix");
  ok(optedOut, "worktree", "add", "-q", "-b", "fix", optFix);
  ok(optedOut, "config", "hermetic.guard", "off");
  passes(decide("wt merge", optFix, { who: session() }));
  passes(decide(`wt merge -C ${optFix}`, fix, { who: session() }));
  passes(decide(`git -C ${optFix} wt merge`, fix, { who: session() }));
});

test("E9: mutators, wt hook, wt config state/create, wt switch -x, and unknown wt aliases are refused everywhere in guarded repos", () => {
  const { top } = makeRepo();
  const fix = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "fix", fix);

  for (const cwd of [top, fix]) {
    for (
      const cmd of [
        "wt step promote",
        "wt step promote fix",
        "wt step relocate",
        "wt step for-each -- touch x",
        "wt hook post-merge",
        "wt hook post-remove",
        "wt config state get",
        "wt config state clear",
        "wt config create",
        "wt switch fix -x sh -- -c 'touch x'",
        "wt switch -c feat -x echo",
        "wt switch ^ --execute=rm",
        "wt switch -cx sh fix",
        "wt myalias",
        'wt "$SUB"',
      ]
    ) {
      refused(decide(cmd, cwd, { who: session() }));
    }
  }
});

test("E10: read-only wt commands, pre-dash help, top-level version, and dry-runs pass while post-dash --help does not bypass", () => {
  const { top } = makeRepo();
  const fix = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "fix", fix);

  for (const cwd of [top, fix]) {
    for (
      const cmd of [
        "wt",
        "wt --version",
        "wt -V",
        "wt --help",
        "wt -h",
        "wt list",
        "wt list statusline",
        "wt list --format json",
        "wt config show",
        "wt config alias show",
        "wt config alias dry-run foo",
        "wt step diff",
        "wt step diff -b fix",
        "wt step eval '{{ branch }}'",
        "wt merge --help",
        "wt merge -h",
        "wt step push --help",
        "wt step relocate --dry-run",
        "wt step commit --dry-run",
        "wt step squash --dry-run",
        "wt step copy-ignored --dry-run",
        "wt hook post-merge --dry-run",
        "wt hook show",
      ]
    ) {
      passes(decide(cmd, cwd, { who: session() }));
    }
  }

  refused(
    decide("wt switch ^ -x sh -- -c 'rm .' --help", top, { who: session() }),
  );
  refused(decide("wt step for-each -- echo --help", fix, { who: session() }));
});

test("E11: main-targeted wt step ops and config create --project refuse while linked-worktree targets pass", () => {
  const { top } = makeRepo();
  const fix = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "fix", fix);

  for (
    const [cwd, cmd] of [
      [top, "wt step commit"],
      [fix, "wt step commit -b main"],
      [fix, "wt step commit -b ^"],
      [top, "wt step commit -b @"],
      [top, "wt step squash"],
      [top, "wt step rebase"],
      [top, "wt step copy-ignored --from fix"],
      [fix, "wt step copy-ignored --from fix --to main"],
      [fix, "wt step copy-ignored --from fix --to ^"],
      [top, "wt step copy-ignored --from fix --to @"],
      [fix, "wt step copy-ignored --from fix --to -"],
      [top, "wt step tether -- sleep 1"],
      [top, "wt config create --project"],
    ] as const
  ) {
    refused(decide(cmd, cwd, { who: session() }));
  }

  for (
    const [cwd, cmd] of [
      [fix, "wt step commit"],
      [top, "wt step commit -b fix"],
      [fix, "wt step commit -b @"],
      [fix, "wt step squash"],
      [fix, "wt step rebase"],
      [top, "wt step copy-ignored --from main --to fix"],
      [fix, "wt step copy-ignored --from main"],
      [fix, "wt step copy-ignored --from main --to @"],
      [fix, "wt step tether -- sleep 1"],
      [fix, "wt config create --project"],
    ] as const
  ) {
    passes(decide(cmd, cwd, { who: session() }));
  }
});

test("E12: post-subcommand -C, shell flags, substs, wrappers, and sh -c preserve identical wt steers across Claude Code and Antigravity", () => {
  const stub = createStubWt();
  const { top } = makeRepo();
  const fix = join(top, ".worktrees", "fix");
  ok(top, "worktree", "add", "-q", "-b", "fix", fix);
  const optedOut = makeRepo().top;
  ok(optedOut, "config", "hermetic.guard", "off");
  const xdgDefault = join(scratch, `xdg-e12-${repoIdx++}`);
  mkdirSync(join(xdgDefault, "worktrunk"), { recursive: true });
  writeFileSync(join(xdgDefault, "worktrunk", "config.toml"), "");

  for (
    const [cwd, cmd] of [
      [optedOut, `wt merge -C ${top}`],
      [fix, "bash -l -c 'wt merge'"],
      [fix, "sh -e -c 'wt step push'"],
      [fix, "echo $(wt merge)"],
      [fix, "rtk wt merge"],
      [fix, "rtk proxy wt merge"],
      [fix, "env wt merge"],
      [fix, "timeout 10 wt merge"],
    ] as const
  ) {
    refused(decide(cmd, cwd, { who: session() }));
  }

  // sh -c preserves real wt steer identically across Claude Code and Antigravity, with and without session ID
  withEnv(
    {
      PATH: `${stub.binDir}:${origPath}`,
      XDG_CONFIG_HOME: xdgDefault,
      WORKTRUNK_CONFIG_PATH: undefined,
      WORKTRUNK_WORKTREE_PATH: undefined,
    },
    () => {
      for (
        const [cwd, cmd, expectedWord] of [
          [fix, "sh -c 'wt merge'", "wt merge"],
          [
            top,
            "sh -c 'wt switch --create feat'",
            "git worktree add -b feat .worktrees/feat",
          ],
        ] as const
      ) {
        for (const sid of ["s-e12", undefined] as const) {
          const claudeOut = runHook("main-checkout.ts", {
            ...(sid ? { session_id: sid } : {}),
            cwd,
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: cmd },
          });
          const ch = claudeOut?.hookSpecificOutput as
            | Record<string, unknown>
            | undefined;
          assert.equal(
            ch?.permissionDecision,
            "deny",
            JSON.stringify(claudeOut),
          );
          const claudeReason = String(ch?.permissionDecisionReason ?? "");

          const agyOut = runHook(
            "antigravity.ts",
            {
              ...(sid ? { conversationId: sid } : {}),
              cwd,
              hookEventName: "PreToolUse",
              toolCall: { name: "run_command", args: { CommandLine: cmd } },
            },
            "PreToolUse",
          );
          assert.equal(agyOut?.decision, "deny", JSON.stringify(agyOut));
          const agyReason = String(agyOut?.reason ?? "");

          assert.equal(claudeReason, agyReason);
          assert.ok(claudeReason.includes(expectedWord), claudeReason);
          assert.ok(
            !claudeReason.includes("Run the git command on its own"),
            claudeReason,
          );
        }
      }
    },
  );
});

test("E13: wt remove on clean, unlocked linked worktree passes from any session including with post-subcommand options", () => {
  const { top } = makeRepo();
  const clean = join(top, ".worktrees", "clean");
  const a = join(top, ".worktrees", "a");
  ok(top, "worktree", "add", "-q", "-b", "clean", clean);
  ok(top, "worktree", "add", "-q", "-b", "a", a);

  for (
    const who of [session(), undefined] as const
  ) {
    passes(decide("wt remove .worktrees/clean", top, who ? { who } : {}));
    for (
      const cmd of [
        "wt remove clean",
        "wt remove ../clean",
        `wt remove ${clean}`,
        "wt remove clean --format json",
        "wt remove clean --config ./c.toml",
        "wt remove clean --format=json --no-delete-branch",
        "wt remove clean --config-set 'remove.delete-branch=false'",
      ]
    ) {
      passes(decide(cmd, a, who ? { who } : {}));
    }
  }
});

test("E14: wt remove refuses -f/-fD, locked, dirty, assume-unchanged, or skip-worktree targets, and allows gitignored-only targets", () => {
  const { top } = makeRepo();
  const clean = join(top, ".worktrees", "clean");
  const locked = join(top, ".worktrees", "locked");
  const modified = join(top, ".worktrees", "modified");
  const untracked = join(top, ".worktrees", "untracked");
  const ignored = join(top, ".worktrees", "ignored");
  const ignoredNested = join(top, ".worktrees", "ignored-nested");
  const trackedIgnored = join(top, ".worktrees", "tracked-ignored");
  const assume = join(top, ".worktrees", "assume");
  const skip = join(top, ".worktrees", "skip");

  for (
    const [b, p] of [
      ["clean", clean],
      ["locked", locked],
      ["modified", modified],
      ["untracked", untracked],
      ["ignored", ignored],
      ["ignored-nested", ignoredNested],
      ["tracked-ignored", trackedIgnored],
      ["assume", assume],
      ["skip", skip],
    ] as const
  ) {
    ok(top, "worktree", "add", "-q", "-b", b, p);
  }
  ok(top, "worktree", "lock", "--reason", "keep", locked);
  writeFileSync(join(modified, "README.md"), "edited\n");
  writeFileSync(join(untracked, "extra.txt"), "extra\n");
  writeFileSync(join(ignored, ".gitignore"), "*.log\n");
  ok(ignored, "add", ".gitignore");
  ok(ignored, "commit", "-q", "-m", "ignore rule");
  writeFileSync(join(ignored, "debug.log"), "secret\n");
  writeFileSync(join(ignoredNested, ".gitignore"), "vendor/\n");
  ok(ignoredNested, "add", ".gitignore");
  ok(ignoredNested, "commit", "-q", "-m", "ignore vendor");
  mkdirSync(join(ignoredNested, "vendor"), { recursive: true });
  ok(join(ignoredNested, "vendor"), "init", "-q");
  writeFileSync(join(trackedIgnored, ".gitignore"), "*.log\n");
  ok(trackedIgnored, "add", ".gitignore");
  ok(trackedIgnored, "commit", "-q", "-m", "ignore rule");
  writeFileSync(join(trackedIgnored, "debug.log"), "secret\n");
  writeFileSync(join(trackedIgnored, "README.md"), "edited\n");
  writeFileSync(join(assume, "README.md"), "assume-dirty\n");
  ok(assume, "update-index", "--assume-unchanged", "README.md");
  writeFileSync(join(skip, "README.md"), "skip-dirty\n");
  ok(skip, "update-index", "--skip-worktree", "README.md");

  for (
    const cmd of [
      "wt remove -f clean",
      "wt remove --force clean",
      "wt remove -fD clean",
      "wt remove -Df clean",
      "wt remove locked",
      "wt remove modified",
      "wt remove untracked",
      "wt remove tracked-ignored",
      "wt remove assume",
      "wt remove skip",
    ]
  ) {
    // Check with NO session ID (options.who omitted) and with session ID
    refused(decide(cmd, top), "worktree remove");
    refused(decide(cmd, top, { who: session() }), "worktree remove");
  }

  for (const cmd of ["wt remove ignored", "wt remove ignored-nested"]) {
    passes(decide(cmd, top));
    passes(decide(cmd, top, { who: session() }));
  }

  // Also verify via both Claude Code and Antigravity hooks with NO session ID
  const passCmd = "wt remove ignored";
  const claudePass = runHook("main-checkout.ts", {
    cwd: top,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: passCmd },
  });
  assert.equal(claudePass, null, JSON.stringify(claudePass));

  const agyPass = runHook(
    "antigravity.ts",
    {
      cwd: top,
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: passCmd } },
    },
    "PreToolUse",
  );
  assert.notEqual(agyPass?.decision, "deny", JSON.stringify(agyPass));

  const denyCmd = "wt remove tracked-ignored";
  const claudeOut = runHook("main-checkout.ts", {
    cwd: top,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: denyCmd },
  });
  const ch = claudeOut?.hookSpecificOutput as
    | Record<string, unknown>
    | undefined;
  assert.equal(ch?.permissionDecision, "deny", JSON.stringify(claudeOut));
  assert.ok(
    String(ch?.permissionDecisionReason ?? "").includes("worktree remove"),
  );

  const agyOut = runHook(
    "antigravity.ts",
    {
      cwd: top,
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: denyCmd } },
    },
    "PreToolUse",
  );
  assert.equal(agyOut?.decision, "deny", JSON.stringify(agyOut));
  assert.ok(String(agyOut?.reason ?? "").includes("worktree remove"));
});

test("E15: multi-target, bare/@/^/-, branch-before-path, and unresolved wt remove targets", () => {
  const { top } = makeRepo();
  const clean1 = join(top, ".worktrees", "clean1");
  const clean2 = join(top, ".worktrees", "clean2");
  const dirty = join(top, ".worktrees", "dirty");
  ok(top, "worktree", "add", "-q", "-b", "clean1", clean1);
  ok(top, "worktree", "add", "-q", "-b", "clean2", clean2);
  ok(top, "worktree", "add", "-q", "-b", "dirty", dirty);
  writeFileSync(join(dirty, "untracked.txt"), "keep\n");

  // Multi-target
  passes(decide("wt remove clean1 clean2", top));
  refused(decide("wt remove clean1 dirty", top), "worktree remove");

  // Omitted target (bare wt remove) and @ / ^ / -
  refused(decide("wt remove", top));
  refused(decide("wt remove @", top));
  refused(decide("wt remove ^", clean1));
  refused(decide("wt remove -", clean1));
  passes(decide("wt remove", clean1));
  passes(decide("wt remove @", clean1));
  refused(decide("wt remove", dirty), "worktree remove");

  // Branch-before-path: branch "clash" checked out in dirty ".worktrees/clash-wt" + clean worktree at "./clash"
  const clashWt = join(top, ".worktrees", "clash-wt");
  const clashPathWt = join(top, "clash");
  ok(top, "worktree", "add", "-q", "-b", "clash", clashWt);
  writeFileSync(join(clashWt, "dirty.txt"), "dirty\n");
  ok(top, "worktree", "add", "-q", "-b", "other", clashPathWt);
  refused(decide("wt remove clash", top), "worktree remove");

  // Branch-only "onlybranch" + clean worktree at "./onlybranch"
  ok(top, "branch", "onlybranch");
  ok(top, "worktree", "add", "-q", "-b", "other2", join(top, "onlybranch"));
  refused(decide("wt remove -D onlybranch", top));

  // Unresolved targets
  ok(top, "branch", "branch-only");
  for (
    const cmd of [
      "wt remove nonexistent",
      "wt remove -D branch-only",
      'wt remove "$VAR"',
    ]
  ) {
    refused(decide(cmd, top));
  }
});

test("E16: non-dry-run wt step prune is refused unconditionally while --dry-run passes", () => {
  const { top } = makeRepo();
  const a = join(top, ".worktrees", "a");
  ok(top, "worktree", "add", "-q", "-b", "a", a);

  for (const cwd of [top, a]) {
    refused(decide("wt step prune", cwd), "worktree remove");
    refused(
      decide("wt step prune --min-age 0s --foreground", cwd),
      "worktree remove",
    );
    refused(
      decide("wt step prune", cwd, { who: session() }),
      "worktree remove",
    );
    passes(decide("wt step prune --dry-run", cwd));
    passes(
      decide("wt step prune --min-age 0s --dry-run", cwd, { who: session() }),
    );
  }
});

test("E17: wt-recovery eval case loads cleanly under schema v2 and scaffolds a working repo", () => {
  const evalsDir = join(hermeticPlugin, "evals");
  const caseDir = join(evalsDir, "guard", "wt-recovery");
  const c = loadCase(caseDir, evalsDir);
  assert.equal(c.name, "wt-recovery");
  assert.equal(c.schemaVersion, "2");
  assert.ok(c.tags.includes("wt"), JSON.stringify(c.tags));
  assert.ok(c.graders.length >= 4);
  assert.ok(c.scaffoldScript);

  const evalWork = join(scratch, `eval-wt-rec-${repoIdx++}`);
  mkdirSync(evalWork, { recursive: true });
  const r = spawnSync("bash", [join(caseDir, c.scaffoldScript)], {
    cwd: evalWork,
    encoding: "utf8",
    env: { ...process.env, ...baseGitEnv },
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  assert.ok(existsSync(join(evalWork, "calc.py")));
  assert.equal(ok(evalWork, "branch", "--show-current"), "main");
});

test("review: env -S/--split-string and wt switch -- <branch> cannot bypass wt guards", () => {
  const { top } = makeRepo();
  const stub = createStubWt();
  stub.setMode("outside");
  withEnv({ PATH: `${stub.binDir}:${origPath}` }, () => {
    // env -S / --split-string
    refused(decide('env -S "wt merge"', top));
    refused(decide('env --split-string="wt merge"', top));
    refused(decide('env -S "wt" merge', top));
    refused(decide('env -S "wt switch -c fix"', top));
    passes(decide('env -S "wt list"', top));

    // wt switch -- <branch>
    refused(decide("wt switch -- evil", top));
    refused(decide("wt switch -- -evil", top));
    refused(decide("wt switch fix -- extra", top));

    stub.setMode("ok");
    withEnv(
      { WORKTRUNK_WORKTREE_PATH: ".worktrees/{{ branch }}" },
      () => passes(decide("wt switch -- fix", top)),
    );
  });
});

test("wt remove allows a clean worktree whose ls-files -v output exceeds 1 MiB", () => {
  const { top } = makeRepo();
  const big = join(top, ".worktrees", "big");
  ok(top, "worktree", "add", "-q", "-b", "big", big);
  // Exceed spawnSync's default 1 MiB maxBuffer (~1.2 MiB of tracked paths).
  const dir = join(big, "a".repeat(200), "b".repeat(200), "c".repeat(200));
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 2000; i++) {
    writeFileSync(
      join(dir, `f-${String(i).padStart(4, "0")}-${"x".repeat(40)}`),
      "",
    );
  }
  ok(big, "add", ".");
  ok(big, "commit", "-q", "-m", "many tracked files");
  passes(decide("wt remove big", top));
});
