// The work behind scripts/hooks.test.sh.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const want =
  /^"\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/run-ts" --hook "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/[\w.-]+\.ts"( |$)/;

function commands(node: unknown, out: string[]): string[] {
  if (Array.isArray(node)) { for (const n of node) commands(n, out); }
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "command" && typeof v === "string") out.push(v);
      else commands(v, out);
    }
  }
  return out;
}

const dir = process.argv[2];
if (!dir) {
  console.error("usage: hooks-check.ts <plugins folder>");
  process.exit(2);
}
let bad = 0;
let seen = 0;
for (const plugin of readdirSync(dir)) {
  const f = join(dir, plugin, "hooks", "hooks.json");
  if (!existsSync(f)) continue;
  for (const c of commands(JSON.parse(readFileSync(f, "utf8")), [])) {
    seen++;
    if (!want.test(c)) {
      console.log(
        `FAIL: ${plugin}/hooks/hooks.json: a hook runs without bin/run-ts --hook (ADR-0002): ${c}`,
      );
      bad = 1;
    }
  }
}
if (!bad) console.log(`ok: hook commands (${seen})`);
process.exit(bad);
