// Checks the front-to-back run behind scripts/eval --front-to-back and the push
// check that waits for it: a push that changes a plugin's hooks or lib goes
// through only once a run has passed on that commit's plugins, loaded from the
// commit itself, never from the person's installed plugins.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverCases, loadCase } from "./eval-lib/case.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const box = realpathSync(mkdtempSync(join(tmpdir(), "front-to-back.")));
after(() => rmSync(box, { recursive: true, force: true }));

const emptyConfig = join(box, "gitconfig");
writeFileSync(emptyConfig, "");
const baseEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  XDG_STATE_HOME: join(box, "state"),
  MO_EVAL_JUDGE_CMD: "",
};
const q = (s: string) => `'${s.split("'").join("'\\''")}'`;

// A stand-in claude: logs its arguments and, for each plugin folder it is
// given, whether an uncommitted marker file is there; then reports loading
// those folders and a built-in plugin, as claude does, runs the skill and
// writes out.txt.
const fakeTs = join(box, "fake-claude.ts");
writeFileSync(
  fakeTs,
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
const dirs = args.flatMap((a, i) => a === "--plugin-dir" ? [args[i + 1] ?? ""] : []);
const log = process.env.FAKE_CLAUDE_LOG;
if (log) appendFileSync(log, JSON.stringify({ args, dirs: dirs.map((d) => ({ d, uncommitted: existsSync(join(d, "UNCOMMITTED")), manifest: existsSync(join(d, ".claude-plugin", "plugin.json")) })) }) + "\\n");
const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
const loaded = dirs.map((path) => ({ name: path.split("/").pop(), path }));
loaded.push({ name: "builtin-plugin", path: "builtin" });
const extra = process.env.FAKE_CLAUDE_EXTRA_PLUGIN;
if (extra) loaded.push({ name: "installed", path: extra });
emit({ type: "system", subtype: "init", plugins: loaded });
const prompt = String(JSON.parse(stdin.trim().split("\\n")[0]).message.content);
const cmd = prompt.match(/^\\/(\\S+)/);
if (cmd) emit({ type: "user", message: { role: "user", content: "<command-name>/" + cmd[1] + "</command-name>" }, isReplay: true });
const seq = process.env.FAKE_CLAUDE_OUTCOMES;
let good = true;
if (seq) {
  const count = process.env.FAKE_CLAUDE_COUNT ?? "";
  const i = existsSync(count) ? readFileSync(count, "utf8").length : 0;
  appendFileSync(count, ".");
  good = (seq[i] ?? seq[seq.length - 1]) === "p";
}
if (good) writeFileSync("out.txt", "done\\n");
emit({ type: "assistant", message: { content: [{ type: "text", text: "All done." }] } });
emit({ type: "result", subtype: "success", is_error: false, result: "All done.", permission_denials: [], terminal_reason: "completed" });
`,
);
const bin = join(box, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "claude"),
  `#!/bin/sh\nexec ${q(runTs)} ${q(fakeTs)} "$@"\n`,
);
chmodSync(join(bin, "claude"), 0o755);

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, env: baseEnv, encoding: "utf8" });
  return { code: r.status, out: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
}
const ok = (cwd: string, ...args: string[]) => {
  const r = git(cwd, ...args);
  assert.equal(r.code, 0, r.out);
  return r.out;
};

// A home folder: empty, or holding an installed copy of this repo's plugins,
// as a person's plugin cache does.
function home(name: string, installed: boolean) {
  const h = join(box, name);
  mkdirSync(h, { recursive: true });
  if (installed) {
    for (const p of ["magnum-opus", "hermetic"]) {
      const to = join(
        h,
        ".claude",
        "plugins",
        "cache",
        "magnum-opus",
        p,
        "0.0.1",
      );
      cpSync(join(root, "plugins", p), to, { recursive: true });
    }
  }
  return h;
}

// A copy of this repo with one eval case tagged front-to-back, pushed to a
// local bare origin, with the push check installed.
let n = 0;
function fixture() {
  const top = join(box, `repo${n++}`);
  mkdirSync(top);
  cpSync(join(root, "scripts"), join(top, "scripts"), { recursive: true });
  cpSync(join(root, "plugins"), join(top, "plugins"), {
    recursive: true,
    filter: (s) => !s.includes(`${sep}evals${sep}results`),
  });
  for (const p of readdirSync(join(top, "plugins"))) {
    rmSync(join(top, "plugins", p, "evals"), { recursive: true, force: true });
  }
  const c = join(top, "plugins", "magnum-opus", "evals", "flow", "writes-out");
  mkdirSync(join(c, "graders"), { recursive: true });
  writeFileSync(
    join(c, "case.yaml"),
    'schema_version: "2"\nname: writes-out\ntags: [front-to-back]\n',
  );
  writeFileSync(
    join(c, "prompt.md"),
    "---\nmax_turns: 5\ntimeout_seconds: 60\nskill: distill\ncapabilities: [read, shell, skill]\n---\n\nwrite out.txt\n",
  );
  writeFileSync(
    join(c, "graders", "out-written.md"),
    "---\ntype: regex\ntarget: { source: file, path: out.txt }\npattern: 'done'\n---\n",
  );
  ok(box, "init", "-q", "-b", "main", top);
  ok(top, "add", "-A");
  ok(top, "commit", "-q", "-m", "init");
  ok(box, "init", "-q", "--bare", "-b", "main", top + ".git");
  ok(top, "remote", "add", "origin", top + ".git");
  ok(top, "push", "-q", "-u", "origin", "main");
  ok(top, "remote", "set-head", "origin", "--auto");
  const r = spawnSync(runTs, [
    join(top, "scripts", "front-to-back.ts"),
    "install",
  ], {
    cwd: top,
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, (r.stdout ?? "") + (r.stderr ?? ""));
  return top;
}

function change(top: string, branch: string, file: string, text: string) {
  ok(top, "switch", "-q", "-c", branch, "main");
  appendFileSync(join(top, file), text);
  ok(top, "commit", "-q", "-am", `change ${file}`);
}

function frontToBack(
  top: string,
  h: string,
  extra: Record<string, string> = {},
  harness: string[] = ["--harness", "claude"],
) {
  const log = join(box, `claude-${n++}.log`);
  const r = spawnSync(
    join(top, "scripts", "eval"),
    [
      "--front-to-back",
      ...harness,
      "--results-dir",
      join(box, `res-${n++}`),
    ],
    {
      cwd: top,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...baseEnv,
        HOME: h,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        FAKE_CLAUDE_LOG: log,
        ...extra,
      },
    },
  );
  const calls = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((l) =>
      JSON.parse(l) as {
        args: string[];
        dirs: { d: string; uncommitted: boolean; manifest: boolean }[];
      }
    )
    : [];
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), calls };
}

test("Slice 1: a push changing a plugin's hooks with no recorded run is refused, and goes through once the front-to-back run passes", () => {
  const top = fixture();
  change(top, "feature", "plugins/hermetic/hooks/sweep.ts", "// a change\n");
  const refused = git(top, "push", "-q", "-u", "origin", "feature");
  assert.notEqual(refused.code, 0, "the push went through with no run");
  assert.match(refused.out, /scripts\/eval --front-to-back/);
  assert.equal(git(top, "ls-remote", "origin", "feature").out, "");
  const run = frontToBack(top, home("home-a", false));
  assert.equal(run.code, 0, run.out);
  const pushed = git(top, "push", "-q", "-u", "origin", "feature");
  assert.equal(pushed.code, 0, pushed.out);
  assert.notEqual(git(top, "ls-remote", "origin", "feature").out, "");
});

test("Slice 1: the front-to-back run loads both plugins from this branch's commit, never the working tree or the install cache", () => {
  const top = fixture();
  change(top, "feature", "plugins/hermetic/hooks/sweep.ts", "// a change\n");
  writeFileSync(join(top, "plugins", "hermetic", "UNCOMMITTED"), "x\n");
  writeFileSync(join(top, "plugins", "magnum-opus", "UNCOMMITTED"), "x\n");
  const h = home("home-b", true);
  const run = frontToBack(top, h);
  assert.equal(run.code, 0, run.out);
  assert.equal(run.calls.length, 1, "one case, one claude run");
  const call = run.calls[0]!;
  const names = call.dirs.map((d) => d.d.split(sep).pop()).sort();
  assert.deepEqual(names, ["hermetic", "magnum-opus"]);
  for (const d of call.dirs) {
    assert.ok(d.manifest, "a loaded folder holds no plugin");
    assert.ok(!d.uncommitted, "a loaded folder holds an uncommitted file");
    assert.ok(
      !d.d.startsWith(top + sep),
      "a plugin loaded from the working tree",
    );
  }
  assert.ok(
    !call.args.some((a) => a.includes(h)),
    "an argument points into the home folder",
  );
  const at = call.args.indexOf("--setting-sources");
  assert.equal(call.args[at + 1], "project,local", "user settings were read");
});

test("Slice 1: a hook broken on the branch fails the front-to-back run while the installed plugin is fine", () => {
  const top = fixture();
  ok(top, "switch", "-q", "-c", "broken", "main");
  writeFileSync(
    join(top, "plugins", "hermetic", "hooks", "sweep.ts"),
    'throw new Error("broken on the branch");\n',
  );
  ok(top, "commit", "-q", "-am", "break sweep");
  const run = frontToBack(top, home("home-c", true));
  assert.notEqual(run.code, 0, "the run passed with a broken hook");
  assert.match(run.out, /hermetic\S*: .*sweep\.ts/);
  assert.equal(run.calls.length, 0, "the model ran on a broken hook");
  const refused = git(top, "push", "-q", "-u", "origin", "broken");
  assert.notEqual(refused.code, 0, "a failed run let the push through");
});

test("Slice 1: a run that loads a plugin from outside the branch fails", () => {
  const top = fixture();
  change(top, "feature", "plugins/hermetic/lib/sweep.ts", "// a change\n");
  const h = home("home-d", true);
  const run = frontToBack(top, h, {
    FAKE_CLAUDE_EXTRA_PLUGIN: join(
      h,
      ".claude",
      "plugins",
      "cache",
      "magnum-opus",
      "hermetic",
      "0.0.1",
    ),
  });
  assert.notEqual(run.code, 0, "a plugin from the install cache passed");
  assert.match(run.out, /outside the branch/);
  const refused = git(top, "push", "-q", "-u", "origin", "feature");
  assert.notEqual(refused.code, 0, "a failed run let the push through");
});

test("Slice 1: a push waits for the front-to-back run when its new commits change plugins, skills included, and goes through when they leave plugins alone", () => {
  const top = fixture();
  const cases: [string, boolean][] = [
    ["plugins/hermetic/hooks/hooks.json", true],
    ["plugins/hermetic/lib/run-ts", true],
    ["plugins/hermetic/hooks.json", true],
    ["plugins/magnum-opus/hooks/commit-title.ts", true],
    ["plugins/magnum-opus/skills/distill/SKILL.md", true],
    ["scripts/front-to-back.ts", false],
  ];
  for (const [i, [file, waits]] of cases.entries()) {
    change(top, `b${i}`, file, "\n");
    const r = git(top, "push", "-q", "origin", `b${i}`);
    assert.equal(r.code !== 0, waits, `${file}: ${r.out}`);
  }
});

test("Slice 1: install leaves a repo's own pre-push hook alone", () => {
  const top = join(box, "own-hook");
  ok(box, "init", "-q", "-b", "main", top);
  const hook = join(top, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  const r = spawnSync(runTs, [
    join(root, "scripts", "front-to-back.ts"),
    "install",
  ], {
    cwd: top,
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout + r.stderr, /off/);
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\nexit 0\n");
});

test("Slice 2: install returns off without failing when .git/hooks is read-only", () => {
  const top = join(box, "ro-hooks");
  ok(box, "init", "-q", "-b", "main", top);
  const hooks = join(top, ".git", "hooks");
  chmodSync(hooks, 0o555);
  try {
    const r = spawnSync(runTs, [
      join(root, "scripts", "front-to-back.ts"),
      "install",
    ], {
      cwd: top,
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /off/);
  } finally {
    chmodSync(hooks, 0o755);
  }
});

test("transmute/front-to-back is selected for --front-to-back", () => {
  const pluginDir = join(root, "plugins", "magnum-opus");
  const evalsDir = join(pluginDir, "evals");
  const selected = discoverCases(pluginDir)
    .map((d) => loadCase(d, evalsDir))
    .filter((c) => c.tags.includes("front-to-back"))
    .map((c) => `${c.skill}/${c.name}`);
  assert.ok(
    selected.includes("transmute/front-to-back"),
    `expected transmute/front-to-back in ${selected.join(", ")}`,
  );
});

// A stand-in agy whose sign-in has run out of quota: it answers nothing.
const deadBin = join(box, "dead-bin");
mkdirSync(deadBin);
writeFileSync(
  join(deadBin, "agy"),
  "#!/bin/sh\necho 'Individual quota reached.' >&2\nexit 1\n",
);
chmodSync(join(deadBin, "agy"), 0o755);

test("a harness that cannot run is skipped with its reason, and the front-to-back run passes on the others", () => {
  const top = fixture();
  change(top, "feature", "plugins/hermetic/hooks/sweep.ts", "// a change\n");
  const run = frontToBack(
    top,
    home("home-any", false),
    { PATH: `${deadBin}:${bin}:${process.env.PATH ?? ""}` },
    [],
  );
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /front-to-back: skipped agy: .*quota/i);
  assert.equal(run.calls.length, 1, "claude ran the case");
  const pushed = git(top, "push", "-q", "-u", "origin", "feature");
  assert.equal(pushed.code, 0, pushed.out);
});

test("the front-to-back run fails, naming each harness, when no harness can run", () => {
  const top = fixture();
  change(top, "feature", "plugins/hermetic/hooks/sweep.ts", "// a change\n");
  const deadClaude = join(box, "dead-claude");
  mkdirSync(deadClaude);
  writeFileSync(join(deadClaude, "claude"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(deadClaude, "claude"), 0o755);
  const run = frontToBack(
    top,
    home("home-none", false),
    { PATH: `${deadBin}:${deadClaude}:${process.env.PATH ?? ""}` },
    [],
  );
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, /skipped agy/);
  assert.match(run.out, /skipped claude/);
  assert.match(run.out, /no harness could run/);
  const refused = git(top, "push", "-q", "-u", "origin", "feature");
  assert.notEqual(refused.code, 0, "a push went through with no harness run");
});

// A case's runs pass or fail in the order FAKE_CLAUDE_OUTCOMES gives, p or f.
function scripted(outcomes: string) {
  const top = fixture();
  change(top, "b", "plugins/magnum-opus/lib/seal.ts", "\n");
  return frontToBack(top, home(`h-${outcomes}-${n}`, false), {
    FAKE_CLAUDE_OUTCOMES: outcomes,
    FAKE_CLAUDE_COUNT: join(box, `count-${n++}`),
  });
}

test("a case that fails once and passes both reruns passes, and is named flaky", () => {
  const r = scripted("fpp");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.calls.length, 3);
  assert.match(r.out, /flaky: writes-out failed 1 of 3 runs/);
});

test("a case that fails a rerun fails the run", () => {
  const r = scripted("fpf");
  assert.equal(r.code, 1, r.out);
  assert.equal(r.calls.length, 3);
  assert.match(r.out, /front-to-back: failed on/);
});

test("a case that keeps failing fails the run after two reruns", () => {
  const r = scripted("f");
  assert.equal(r.code, 1, r.out);
  assert.equal(r.calls.length, 3);
});

test("a case that passes first time runs once", () => {
  const r = scripted("p");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.calls.length, 1);
});
