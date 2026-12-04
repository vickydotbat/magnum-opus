// The work behind scripts/hooks.test.sh: every hook command a plugin declares,
// in hooks/hooks.json or in plugin.json's "hooks" (inline, or a path to a
// file), runs through lib/run-ts --hook, as ADR-0002 says. Antigravity's
// hooks.json at the plugin root runs its commands from the plugin folder with
// no CLAUDE_PLUGIN_ROOT, so there the paths are relative.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";

const want =
  /^"\$\{CLAUDE_PLUGIN_ROOT\}\/lib\/run-ts" --hook "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/([\w.-]+\.ts)"(?: [\w.=\/-]+)*$/;

const wantRelative =
  /^"\.\/lib\/run-ts" --hook "\.\/hooks\/([\w.-]+\.ts)"(?: [\w.=\/-]+)*$/;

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
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const FLAT_EVENTS = new Set([
  "SessionStart",
  "PreInvocation",
  "PostInvocation",
  "Stop",
]);
const GROUPED_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

function isHandler(v: unknown): boolean {
  return isObj(v) && typeof v.command === "string" &&
    (v.type === undefined || v.type === "command");
}

function validateRootHooks(doc: unknown): string | null {
  if (!isObj(doc)) return "expected a JSON object";
  const entries = Object.entries(doc);
  if (entries.length === 0) return "expected at least one named hook";
  for (const [name, spec] of entries) {
    if (name === "hooks") {
      return 'top-level key "hooks" is Claude format; Antigravity hooks.json uses named hook keys';
    }
    if (!isObj(spec)) return `hook "${name}" must be an object`;
    for (const [event, value] of Object.entries(spec)) {
      if (event === "enabled") {
        if (typeof value !== "boolean") {
          return `hook "${name}".enabled must be a boolean`;
        }
        continue;
      }
      if (FLAT_EVENTS.has(event)) {
        if (!Array.isArray(value) || !value.every(isHandler)) {
          return `hook "${name}".${event} must be an array of handler objects with command`;
        }
      } else if (GROUPED_EVENTS.has(event)) {
        if (
          !Array.isArray(value) ||
          !value.every(
            (g) =>
              isObj(g) && typeof g.matcher === "string" &&
              Array.isArray(g.hooks) && g.hooks.every(isHandler),
          )
        ) {
          return `hook "${name}".${event} must be an array of { matcher, hooks } groups`;
        }
      } else {
        return `hook "${name}" has unknown event "${event}"`;
      }
    }
  }
  return null;
}

// Each place a plugin can declare hooks, with what it declares there.
function hookSources(plugin: string): [string, unknown, RegExp][] {
  const out: [string, unknown, RegExp][] = [];
  const root = join(plugin, "hooks.json");
  if (existsSync(root)) out.push(["hooks.json", readJson(root), wantRelative]);
  const file = join(plugin, "hooks", "hooks.json");
  if (existsSync(file)) out.push(["hooks/hooks.json", readJson(file), want]);
  const manifest = join(plugin, ".claude-plugin", "plugin.json");
  if (existsSync(manifest)) {
    const hooks = (readJson(manifest) as { hooks?: unknown }).hooks;
    for (const h of Array.isArray(hooks) ? hooks : [hooks]) {
      if (typeof h === "string") {
        // An install copies only the plugin's folder, so a path out of it breaks.
        const f = resolve(plugin, h);
        if (relative(plugin, f).startsWith("..")) {
          out.push([h, { command: `<${h} is outside the plugin>` }, want]);
        } else out.push([h, readJson(f), want]);
      } else if (h !== undefined) {
        out.push([".claude-plugin/plugin.json", h, want]);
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
  const pluginDir = join(dir, name);
  if (
    existsSync(join(pluginDir, "hooks", "hooks.json")) &&
    !existsSync(join(pluginDir, "hooks.json"))
  ) {
    console.log(
      `FAIL: ${name}/hooks/hooks.json: missing Antigravity root hooks.json in ${name}`,
    );
    bad = 1;
  }
  for (const [where, hooks, form] of hookSources(pluginDir)) {
    if (where === "hooks.json") {
      const err = validateRootHooks(hooks);
      if (err) {
        console.log(`FAIL: ${name}/hooks.json: ${err}`);
        bad = 1;
      }
    }
    for (const c of commands(hooks, [])) {
      seen++;
      const m = form.exec(c);
      const script = m && join(dir, name, "hooks", m[1] ?? "");
      if (!m || !existsSync(script ?? "")) {
        console.log(
          `FAIL: ${name}/${where}: a hook runs without lib/run-ts --hook, or names a script the plugin lacks (ADR-0002): ${c}`,
        );
        bad = 1;
      }
    }
  }
}
if (!bad) console.log(`ok: hook commands (${seen})`);
process.exit(bad);
