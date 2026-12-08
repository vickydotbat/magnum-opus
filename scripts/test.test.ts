// Checks scripts/test: a passing suite prints a short summary, a failing one
// prints the failing test's name and error, and the plan-page tests ignore
// the host's git config.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(root, "scripts", "test");
const box = mkdtempSync(join(tmpdir(), "mo-test-runner."));
after(() => rmSync(box, { recursive: true, force: true }));

// A scripts/test that ignores its arguments would run this file again.
const nested = process.env.MO_TEST_RUNNER_NESTED === "1";

function runTests(
  runtime: string,
  files: string[],
  env: Record<string, string> = {},
) {
  // node --test hands NODE_TEST_CONTEXT to its children, which turns a
  // nested node --test into a reporter for this one.
  const { NODE_TEST_CONTEXT: _, ...parent } = process.env;
  const r = spawnSync(runner, files, {
    encoding: "utf8",
    timeout: 240_000,
    env: {
      ...parent,
      MO_RUNTIME: runtime,
      MO_TEST_RUNNER_NESTED: "1",
      ...env,
    },
  });
  return {
    code: r.status,
    stdout: r.stdout ?? "",
    out: (r.stdout ?? "") + (r.stderr ?? ""),
  };
}

const passFile = join(box, "quiet.test.ts");
writeFileSync(
  passFile,
  `import { test } from "node:test";
for (const n of ["quiet-one", "quiet-two", "quiet-three"]) test(n, () => {});
`,
);
const failFile = join(box, "loud.test.ts");
writeFileSync(
  failFile,
  `import assert from "node:assert/strict";
import { test } from "node:test";
test("quiet-one", () => {});
test("loud-failure", () => assert.equal(1, 2, "LOUD-ERROR-MESSAGE"));
`,
);

const has = (cmd: string) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const runtimes = ["node", "deno"].filter(has);

for (const runtime of runtimes) {
  test(`Slice 3: on ${runtime}, a passing suite prints a compact summary and a 1-failure suite prints the failing test's name and error`, () => {
    assert.equal(nested, false, "scripts/test ran this file again");
    const pass = runTests(runtime, [passFile]);
    assert.equal(pass.code, 0, pass.out);
    assert.doesNotMatch(pass.stdout, /quiet-one|quiet-two/, pass.stdout);
    assert.match(pass.stdout, /\b3\b[^\n]*pass|pass[^\n]*\b3\b/, pass.stdout);
    assert.ok(
      pass.stdout.trim().split("\n").length <= 6,
      `passing output is ${
        pass.stdout.trim().split("\n").length
      } lines:\n${pass.stdout}`,
    );

    const fail = runTests(runtime, [failFile]);
    assert.notEqual(fail.code, 0, fail.out);
    assert.match(fail.stdout, /loud-failure/, fail.out);
    assert.match(fail.stdout, /LOUD-ERROR-MESSAGE/, fail.out);
  });
}

test("Fix: under LC_ALL=C a passing suite still prints only the summary", {
  skip: !runtimes.includes("node"),
}, () => {
  assert.equal(nested, false, "scripts/test ran this file again");
  const pass = runTests("node", [passFile], { LC_ALL: "C", LANG: "C" });
  assert.equal(pass.code, 0, pass.out);
  assert.doesNotMatch(pass.stdout, /quiet-one|quiet-two/, pass.stdout);
  assert.match(pass.stdout, /pass[^\n]*\b3\b/, pass.stdout);
});

test("Slice 3: plan-page tests pass with a broken global git config and GIT_CONFIG_PARAMETERS set", () => {
  assert.equal(nested, false, "scripts/test ran this file again");
  const broken = join(box, "broken.gitconfig");
  writeFileSync(broken, "[user\n\tname = \n");
  const r = runTests(
    process.env.MO_RUNTIME || runtimes[0] || "node",
    [join(root, "scripts", "plan-page.test.ts")],
    {
      GIT_CONFIG_GLOBAL: broken,
      GIT_CONFIG_PARAMETERS: "'commit.gpgsign'='true' 'gpg.program'='false'",
    },
  );
  assert.equal(r.code, 0, r.out);
});

test("Fix: scripts/temp-root.ts prints hermetic's temp root: a session's TMPDIR gives its parent, a relative one gives /tmp, any other stays", () => {
  const session = join(box, "s2");
  mkdirSync(session);
  writeFileSync(join(session, ".hermetic-scratch"), "");
  const read = (tmp: string) =>
    spawnSync(
      join(root, "plugins", "magnum-opus", "lib", "run-ts"),
      [join(root, "scripts", "temp-root.ts")],
      {
        encoding: "utf8",
        cwd: box,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          TMPDIR: tmp,
        },
      },
    ).stdout;
  assert.equal(read(session), box);
  assert.equal(read(box), box);
  assert.equal(read("s2"), "/tmp");
});

test("Fix: a TMPDIR that is a hermetic session's folder gives the tests its parent", () => {
  const session = join(box, "session");
  mkdirSync(session);
  writeFileSync(join(session, ".hermetic-scratch"), "");
  const probe = join(box, "tmp-probe.test.ts");
  writeFileSync(
    probe,
    `import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
test("tmp", () => assert.equal(tmpdir(), process.env.EXPECT_TMP));
`,
  );
  const r = runTests(runtimes[0] ?? "node", [probe], {
    TMPDIR: session,
    EXPECT_TMP: box,
  });
  assert.equal(r.code, 0, r.out);
});
