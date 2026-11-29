// Checks scripts/eval with a stand-in claude, so it runs in seconds and costs nothing.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evalScript = join(root, "scripts", "eval");
const deniedRoots = ["/tmp", "/var/tmp", "/dev/shm", "/run/shm"];

const fake = mkdtempSync(join(tmpdir(), "mo-fake."));
after(() => rmSync(fake, { recursive: true, force: true }));
writeFileSync(
  join(fake, "claude"),
  `#!/bin/sh
printf 'TMPDIR=%s\\nARGS=%s\\nRUNTIME=%s\\n' "$TMPDIR" "$*" "\${MO_RUNTIME_USED:-}"
touch "$TMPDIR/written"
if [ -n "\${FAKE_SEAL:-}" ]; then mkdir -p "$TMPDIR/sealed/inner"; chmod 000 "$TMPDIR/sealed"; fi
if [ -n "\${FAKE_SLEEP:-}" ]; then exec sleep "$FAKE_SLEEP"; fi
exit "\${FAKE_EXIT:-0}"
`,
);
chmodSync(join(fake, "claude"), 0o755);

function isDenied(dir: string): boolean {
  const real = realpathSync(dir);
  return deniedRoots.some((d) => real === d || real.startsWith(d + "/"));
}

// A short writable base outside the denied roots, for the cases that need one.
function findOk(): string | undefined {
  for (const b of [process.env.XDG_RUNTIME_DIR, process.env.HOME, root]) {
    if (!b || !existsSync(b)) continue;
    try {
      accessSync(b, constants.W_OK);
    } catch {
      continue;
    }
    if (isDenied(b) || b.length > 25) continue;
    return b.replace(/\/$/, "");
  }
  return undefined;
}
const ok = findOk();
const noOk = ok === undefined
  ? "no short writable folder outside /tmp to test a run with"
  : false;
// CI must run these tests, never skip them for want of a base folder.
test(
  "CI has a base folder for the run tests",
  { skip: !process.env.CI },
  () => {
    assert.ok(!noOk, "no short, writable base outside /tmp for the eval tests");
  },
);

type Env = Record<string, string | undefined>;
function env(over: Env): NodeJS.ProcessEnv {
  const e: Env = {
    ...process.env,
    PATH: `${fake}:${process.env.PATH}`,
    ...over,
  };
  // Deno's spawn adds the parent's variables back to any left out, so an unset
  // variable is passed as empty, which scripts/eval reads the same way.
  for (const k of Object.keys(e)) if (e[k] === undefined) e[k] = "";
  return e as NodeJS.ProcessEnv;
}
function run(over: Env, args = ["--runs", "1"]) {
  const r = spawnSync(evalScript, args, { env: env(over), encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}
const tmpOf = (out: string) => /^TMPDIR=(.*)$/m.exec(out)?.[1] ?? "";
const isRun = (t: string) => ok !== undefined && t.startsWith(`${ok}/mo-eval.`);

test("each denied root is refused as a base, with a steer", () => {
  for (const d of ["/tmp", "/var/tmp", "/dev/shm"]) {
    if (!existsSync(d)) continue;
    const r = run({ TMPDIR: d, XDG_RUNTIME_DIR: d });
    assert.notEqual(r.code, 0, `TMPDIR=${d} ran: ${r.out}`);
    assert.match(r.out, /Set TMPDIR/, `TMPDIR=${d} gave no steer`);
  }
});

test("no TMPDIR and no XDG_RUNTIME_DIR counts as /tmp", () => {
  const r = run({ TMPDIR: undefined, XDG_RUNTIME_DIR: undefined });
  assert.notEqual(r.code, 0, r.out);
});

test("a TMPDIR under a denied root moves the run, and the folder goes", {
  skip: noOk,
}, () => {
  const r = run({ TMPDIR: "/tmp", XDG_RUNTIME_DIR: ok });
  const t = tmpOf(r.out);
  assert.ok(isRun(t), `the run did not move to XDG_RUNTIME_DIR: ${t}`);
  assert.match(
    r.out,
    new RegExp(`^ARGS=plugin eval ${root}/plugins/magnum-opus --runs 1$`, "m"),
  );
  assert.ok(!existsSync(t), `the run folder outlived the run: ${t}`);
  const want = process.env.MO_RUNTIME;
  if (want) {
    assert.match(
      r.out,
      new RegExp(`^RUNTIME=${want}$`, "m"),
      "MO_RUNTIME ran another runtime",
    );
  }
});

test("a TMPDIR too long for the sandbox's sockets moves the run", {
  skip: noOk,
}, () => {
  const long = join(ok!, `mo-long-${"x".repeat(40)}`);
  mkdirSync(long, { recursive: true });
  try {
    assert.ok(
      isRun(tmpOf(run({ TMPDIR: long, XDG_RUNTIME_DIR: ok }).out)),
      "a long TMPDIR was used",
    );
  } finally {
    rmSync(long, { recursive: true, force: true });
  }
});

test(
  "a TMPDIR outside the denied roots is used as it is",
  { skip: noOk },
  () => {
    assert.ok(isRun(tmpOf(run({ TMPDIR: ok, XDG_RUNTIME_DIR: "/tmp" }).out)));
  },
);

test("--keep-temp keeps the run folder", { skip: noOk }, () => {
  const t = tmpOf(run({ TMPDIR: ok }, ["--keep-temp"]).out);
  try {
    assert.ok(
      existsSync(join(t, "written")),
      "--keep-temp did not keep the run folder",
    );
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("claude's exit code comes back, and the run folder still goes", {
  skip: noOk,
}, () => {
  const r = run({ TMPDIR: ok, FAKE_EXIT: "3" });
  assert.equal(r.code, 3);
  assert.ok(!existsSync(tmpOf(r.out)), "the run folder outlived a failed run");
});

test("a folder the run sealed with mode 000 is removed", { skip: noOk }, () => {
  const t = tmpOf(run({ TMPDIR: ok, FAKE_SEAL: "1" }).out);
  const left = existsSync(t);
  if (left) spawnSync("sh", ["-c", 'chmod -R u+rwx "$0"; rm -rf "$0"', t]);
  assert.ok(!left, "a sealed run folder outlived the run");
});

test(
  "SIGTERM stops the run and removes its folder",
  { skip: noOk },
  async () => {
    const child = spawn(evalScript, [], {
      env: env({ TMPDIR: ok, FAKE_SLEEP: "30" }),
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const exited = new Promise((r) => child.on("exit", r));
    for (let i = 0; i < 100 && !tmpOf(out); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const t = tmpOf(out);
    if (!t) child.kill("SIGKILL");
    assert.ok(t, `the run never started: ${out}`);
    child.kill("SIGTERM");
    await exited;
    assert.ok(!existsSync(t), `the run folder outlived SIGTERM: ${t}`);
  },
);

test("--plugin runs that plugin's suite", { skip: noOk }, () => {
  const r = run({ TMPDIR: ok }, ["--plugin", "hermetic", "--runs", "1"]);
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.out,
    new RegExp(`^ARGS=plugin eval ${root}/plugins/hermetic --runs 1$`, "m"),
  );
});

test("--plugin=<name> works too, and a second --plugin is refused", {
  skip: noOk,
}, () => {
  const r = run({ TMPDIR: ok }, ["--plugin=hermetic", "--runs", "1"]);
  assert.equal(r.code, 0, r.out);
  assert.match(
    r.out,
    new RegExp(`^ARGS=plugin eval ${root}/plugins/hermetic --runs 1$`, "m"),
  );
  const twice = run({ TMPDIR: ok }, ["--plugin", "hermetic", "--plugin=x"]);
  assert.equal(twice.code, 2, twice.out);
});

test("--plugin refuses a name with no suite under plugins/", {
  skip: noOk,
}, () => {
  for (const name of ["nope", "../magnum-opus", ""]) {
    const r = run({ TMPDIR: ok }, ["--plugin", name]);
    assert.equal(r.code, 2, `${name}: ${r.out}`);
    assert.match(r.out, /no plugin with evals/);
  }
});
