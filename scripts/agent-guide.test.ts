// The goals live in the agent guide, since every coding agent loads AGENTS.md
// on its own and none has to be told to open another file.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
