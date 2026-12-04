// Checks scripts/hooks.test.sh against plugins built for the test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const good =
  '"${CLAUDE_PLUGIN_ROOT}/lib/run-ts" --hook "${CLAUDE_PLUGIN_ROOT}/hooks/guard.ts"';
const goodRel = '"./lib/run-ts" --hook "./hooks/guard.ts"';
const hooks = (command: string) => ({
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
  },
});
const agyGood = {
  p: {
    PreToolUse: [{
      matcher: "*",
      hooks: [{ type: "command", command: goodRel }],
    }],
  },
};

// Builds a plugins folder from file contents, runs the check on it.
function check(files: Record<string, unknown>, scripts = ["p/hooks/guard.ts"]) {
  const dir = mkdtempSync(join(tmpdir(), "mo-hooks."));
  try {
    for (const [path, body] of Object.entries(files)) {
      const f = join(dir, path);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify(body));
    }
    for (const s of scripts) {
      mkdirSync(dirname(join(dir, s)), { recursive: true });
      writeFileSync(join(dir, s), "");
    }
    const r = spawnSync(join(root, "scripts", "hooks.test.sh"), [dir], {
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the repo's own hooks pass", () => {
  const r = spawnSync(join(root, "scripts", "hooks.test.sh"), [], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a hook through lib/run-ts --hook passes, with arguments too", () => {
  assert.equal(
    check({ "p/hooks/hooks.json": hooks(good), "p/hooks.json": agyGood }).code,
    0,
  );
  assert.equal(
    check({
      "p/hooks/hooks.json": hooks(`${good} --strict`),
      "p/hooks.json": agyGood,
    }).code,
    0,
  );
});

test("a hook that skips the launcher fails, and names ADR-0002", () => {
  for (
    const bad of [
      'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.ts"',
      '"${CLAUDE_PLUGIN_ROOT}/lib/run-ts" "${CLAUDE_PLUGIN_ROOT}/hooks/guard.ts"',
      '"${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"',
      `${good}; rm -rf x`,
      `${good} ; rm -rf x`,
      `${good} && rm -rf x`,
      `${good} $(rm -rf x)`,
    ]
  ) {
    const r = check({ "p/hooks/hooks.json": hooks(bad) });
    assert.equal(r.code, 1, `passed: ${bad}`);
    assert.match(r.out, /ADR-0002/);
  }
});

test("a hook naming a script the plugin lacks fails", () => {
  assert.equal(check({ "p/hooks/hooks.json": hooks(good) }, []).code, 1);
});

test("a plugin.json hooks path outside the plugin fails", () => {
  const r = check({
    "p/.claude-plugin/plugin.json": { name: "p", hooks: "../x.json" },
    "x.json": hooks(good),
  });
  assert.equal(r.code, 1, r.out);
});

test("hooks declared in plugin.json are checked, inline or by path", () => {
  const bad = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.ts"';
  assert.equal(
    check({ "p/.claude-plugin/plugin.json": { name: "p", ...hooks(bad) } })
      .code,
    1,
    "inline",
  );
  assert.equal(
    check({
      "p/.claude-plugin/plugin.json": { name: "p", hooks: "./extra/h.json" },
      "p/extra/h.json": hooks(bad),
    }).code,
    1,
    "by path",
  );
  assert.equal(
    check({ "p/.claude-plugin/plugin.json": { name: "p", ...hooks(good) } })
      .code,
    0,
    "inline, good",
  );
});

test("Antigravity's hooks.json at the plugin root runs through ./lib/run-ts --hook, from the plugin folder", () => {
  const agyHooks = (command: string) => ({
    p: {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }],
      SessionStart: [{ type: "command", command }],
    },
  });
  const rel = '"./lib/run-ts" --hook "./hooks/guard.ts"';
  assert.equal(check({ "p/hooks.json": agyHooks(rel) }).code, 0);
  assert.equal(
    check({ "p/hooks.json": agyHooks(`${rel} PreToolUse`) }).code,
    0,
  );
  for (
    const bad of [
      good,
      'node "./hooks/guard.ts"',
      '"./lib/run-ts" --hook "./hooks/missing.ts"',
      `${rel}; rm -rf x`,
      '"/lib/run-ts" --hook "/hooks/guard.ts"',
    ]
  ) {
    const r = check({ "p/hooks.json": agyHooks(bad) });
    assert.equal(r.code, 1, `passed: ${bad}`);
    assert.match(r.out, /ADR-0002/);
  }
});

test("hooks/hooks.json without root hooks.json fails", () => {
  const r = check({ "p/hooks/hooks.json": hooks(good) });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /hooks\.json/);
});

test("root hooks.json with wrong event shape fails", () => {
  const rel = '"./lib/run-ts" --hook "./hooks/guard.ts"';
  for (
    const bad of [
      // Claude-style top-level "hooks" wrapper
      {
        hooks: {
          PreToolUse: [{
            matcher: "*",
            hooks: [{ type: "command", command: rel }],
          }],
        },
      },
      // Grouped SessionStart (must be flat)
      {
        p: {
          SessionStart: [{
            matcher: "*",
            hooks: [{ type: "command", command: rel }],
          }],
        },
      },
      // Flat PreToolUse (must be grouped with matcher + hooks)
      { p: { PreToolUse: [{ type: "command", command: rel }] } },
      // Missing command string in handler
      { p: { SessionStart: [{ type: "command" }] } },
    ]
  ) {
    const r = check({ "p/hooks.json": bad });
    assert.equal(r.code, 1, `passed: ${JSON.stringify(bad)}`);
  }
});
