// The agent guide's form: the goals live in it, since every coding agent loads
// AGENTS.md on its own and none has to be told to open another file, and no
// Markdown file names its backing on a "Proven by:" line.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import process from "node:process";

const root = process.env.MO_ROOT ??
  resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the goals are a section of AGENTS.md, not a file of their own", () => {
  assert.match(readFileSync(join(root, "AGENTS.md"), "utf8"), /^## Goals$/m);
  assert.equal(existsSync(join(root, "GOALS.md")), false);
});

test("no Markdown file holds a Proven by line", () => {
  const files = spawnSync("git", ["ls-files", "*.md"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\n").filter(Boolean);
  const found = files.flatMap((f) =>
    readFileSync(join(root, f), "utf8").split("\n").flatMap((l, i) =>
      /^\s*Proven by:/i.test(l) ? [f + ":" + (i + 1)] : []
    )
  );
  assert.deepEqual(found, []);
});
