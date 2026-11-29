// Every plugin's lib/run-ts is a byte-identical copy of the main plugin's,
// since an install copies only a plugin's own folder.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { launcherDrift } from "./launchers.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "launchers."));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("every plugin's launcher matches the main plugin's", () => {
  assert.deepEqual(launcherDrift(join(root, "plugins")), []);
});

test("an edited copy fails and names both files", () => {
  const plugins = join(scratch, "plugins");
  for (const p of ["magnum-opus", "hermetic"]) {
    mkdirSync(join(plugins, p, "lib"), { recursive: true });
    cpSync(
      join(root, "plugins", "magnum-opus", "lib", "run-ts"),
      join(plugins, p, "lib", "run-ts"),
    );
  }
  writeFileSync(join(plugins, "hermetic", "lib", "run-ts"), "#!/bin/sh\n");
  const drift = launcherDrift(plugins);
  assert.equal(drift.length, 1);
  assert.match(drift[0] ?? "", /hermetic\/lib\/run-ts/);
  assert.match(drift[0] ?? "", /magnum-opus\/lib\/run-ts/);
});
