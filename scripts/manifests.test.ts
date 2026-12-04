// Checks scripts/manifests.ts against the repo and plugins built for the test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const script = join(root, "scripts", "manifests.ts");

function run(args: string[]) {
  const r = spawnSync(runTs, [script, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

function makePlugins(files: Record<string, string>) {
  const box = mkdtempSync(join(tmpdir(), "mo-manifests."));
  const plugins = join(box, "plugins");
  mkdirSync(plugins, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const file = join(plugins, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body, "utf8");
  }
  return {
    box,
    plugins,
    readJson: (rel: string) =>
      JSON.parse(readFileSync(join(plugins, rel), "utf8")) as Record<
        string,
        unknown
      >,
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  };
}

const shared = (description = "Old description") =>
  JSON.stringify(
    {
      name: "demo",
      description,
      author: { name: "vickydotbat" },
      license: "MIT",
    },
    null,
    2,
  ) + "\n";

test("the repo's own manifests are in sync", () => {
  const r = run(["--check"]);
  assert.equal(r.code, 0, r.out);
});

test("changing description in manifest.json syncs both harness manifests and keeps own fields", () => {
  const f = makePlugins({
    "demo/manifest.json": shared("New description"),
    "demo/.claude-plugin/plugin.json": shared("Old description"),
    "demo/.antigravity-plugin/plugin.json": JSON.stringify(
      {
        name: "demo",
        description: "Old description",
        author: { name: "vickydotbat" },
        license: "MIT",
        logo: "assets/logo.svg",
      },
      null,
      2,
    ) + "\n",
  });
  try {
    const r = run([f.plugins]);
    assert.equal(r.code, 0, r.out);
    assert.equal(
      f.readJson("demo/.claude-plugin/plugin.json").description,
      "New description",
    );
    const agy = f.readJson("demo/.antigravity-plugin/plugin.json");
    assert.equal(agy.description, "New description");
    assert.equal(agy.logo, "assets/logo.svg");
    assert.equal(run(["--check", f.plugins]).code, 0);
  } finally {
    f.cleanup();
  }
});

test("editing description in one manifest only fails --check and names the shared file", () => {
  const f = makePlugins({
    "demo/manifest.json": shared("Shared description"),
    "demo/.claude-plugin/plugin.json": shared("Shared description"),
    "demo/.antigravity-plugin/plugin.json": shared("Hand-edited description"),
  });
  try {
    const r = run(["--check", f.plugins]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /\.antigravity-plugin\/plugin\.json/);
    assert.match(r.out, /description/);
    assert.match(r.out, /demo\/manifest\.json/);
    // --check must not modify files on disk.
    assert.equal(
      f.readJson("demo/.antigravity-plugin/plugin.json").description,
      "Hand-edited description",
    );
  } finally {
    f.cleanup();
  }
});

test("an empty third harness manifest gains all shared fields on sync", () => {
  const f = makePlugins({
    "demo/manifest.json": shared("Shared description"),
    "demo/.claude-plugin/plugin.json": shared("Shared description"),
    "demo/.antigravity-plugin/plugin.json": "{}\n",
    "demo/.third-plugin/plugin.json": "{}\n",
    "demo/.fourth-plugin/plugin.json": "",
  });
  try {
    const r = run([f.plugins]);
    assert.equal(r.code, 0, r.out);
    for (
      const rel of [
        "demo/.third-plugin/plugin.json",
        "demo/.fourth-plugin/plugin.json",
      ]
    ) {
      assert.deepEqual(f.readJson(rel), {
        name: "demo",
        description: "Shared description",
        author: { name: "vickydotbat" },
        license: "MIT",
      });
    }
  } finally {
    f.cleanup();
  }
});

test("a plugin with harness manifests but no manifest.json fails", () => {
  const f = makePlugins({
    "demo/.claude-plugin/plugin.json": shared(),
  });
  try {
    const r = run(["--check", f.plugins]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /manifest\.json/);
  } finally {
    f.cleanup();
  }
});

test("a plugin with manifest.json but no .antigravity-plugin/plugin.json fails", () => {
  const f = makePlugins({
    "demo/manifest.json": shared(),
    "demo/.claude-plugin/plugin.json": shared(),
  });
  try {
    const r = run(["--check", f.plugins]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /\.antigravity-plugin\/plugin\.json/);
  } finally {
    f.cleanup();
  }
});
