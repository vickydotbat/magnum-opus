import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("Fix: eval case names are unique across groups, so --case runs one case", () => {
  const names = new Map<string, string>();
  for (const plugin of readdirSync(join(root, "plugins"))) {
    const evals = join(root, "plugins", plugin, "evals");
    if (!existsSync(evals)) continue;
    for (const group of readdirSync(evals)) {
      const dir = join(evals, group);
      if (!statSync(dir).isDirectory()) continue;
      for (const c of readdirSync(dir)) {
        const yaml = join(dir, c, "case.yaml");
        if (!existsSync(yaml)) continue;
        const name = /^name: (\S+)$/m.exec(readFileSync(yaml, "utf8"))?.[1] ??
          c;
        const where = `${plugin}/${group}/${c}`;
        assert.equal(
          names.get(name),
          undefined,
          `'${name}' names both ${names.get(name)} and ${where}`,
        );
        names.set(name, where);
      }
    }
  }
});
