// The work behind scripts/hooks.test.sh: every hook command a plugin declares,
// in hooks/hooks.json or in plugin.json's "hooks" (inline, or a path to a
// file), runs through lib/run-ts --hook, as ADR-0002 says.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const want =
  /^"\$\{CLAUDE_PLUGIN_ROOT\}\/lib\/run-ts" --hook "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/[\w.-]+\.ts"(?: [\w.=\/-]+)*$/;

function commands(node: unknown, out: string[]): string[] {
  if (Array.isArray(node)) {
    for (const n of node) commands(n, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "command" && typeof v === "string") out.push(v);
      else commands(v, out);
    }
  }
  return out;
}

const readJson = (f: string): unknown => JSON.parse(readFileSync(f, "utf8"));

// Each place a plugin can declare hooks, with what it declares there.
function hookSources(plugin: string): [string, unknown][] {
  const out: [string, unknown][] = [];
  const file = join(plugin, "hooks", "hooks.json");
  if (existsSync(file)) out.push(["hooks/hooks.json", readJson(file)]);
  const manifest = join(plugin, ".claude-plugin", "plugin.json");
  if (existsSync(manifest)) {
    const hooks = (readJson(manifest) as { hooks?: unknown }).hooks;
    for (const h of Array.isArray(hooks) ? hooks : [hooks]) {
      if (typeof h === "string") {
        out.push([h, readJson(resolve(plugin, h))]);
      } else if (h !== undefined) {
        out.push([".claude-plugin/plugin.json", h]);
      }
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
for (const name of readdirSync(dir)) {
  for (const [where, hooks] of hookSources(join(dir, name))) {
    for (const c of commands(hooks, [])) {
      seen++;
      if (!want.test(c)) {
        console.log(
          `FAIL: ${name}/${where}: a hook runs without lib/run-ts --hook (ADR-0002): ${c}`,
        );
        bad = 1;
      }
    }
  }
}
if (!bad) console.log(`ok: hook commands (${seen})`);
process.exit(bad);
