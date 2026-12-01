// Runs `agy plugin validate --json` on each Antigravity plugin when `agy` is
// installed, failing on every error and every warning except Claude-only files
// and the marketplace `no version:` warning (ADR-0003).
//   lib/run-ts scripts/antigravity-validate.ts [plugins folder]
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type Finding = {
  severity: string;
  file?: string;
  message: string;
};

// pluginDir, when given, lets Claude Code's hooks/hooks.json go unloaded by
// Antigravity as long as the plugin has Antigravity's own hooks.json at its
// root, so each agent still gets its hooks.
export function isAllowedFinding(f: Finding, pluginDir?: string): boolean {
  if (f.severity === "note") return true;
  if (f.severity !== "warning") return false;
  const file = f.file ?? "";
  if (file === ".claude-plugin" || file.startsWith(".claude-plugin/")) {
    return true;
  }
  if (
    file === "hooks/hooks.json" && pluginDir !== undefined &&
    existsSync(join(pluginDir, "hooks.json"))
  ) return true;
  const isManifest = file === "plugin.json" || file.endsWith("/plugin.json");
  if (isManifest && f.message.startsWith("no version:")) return true;
  return false;
}

function hasAntigravityManifest(pluginDir: string): boolean {
  return existsSync(join(pluginDir, ".antigravity-plugin", "plugin.json")) ||
    existsSync(join(pluginDir, ".gemini-plugin", "plugin.json")) ||
    existsSync(join(pluginDir, "plugin.json"));
}

export function antigravityPlugins(pluginsDir: string): string[] {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(pluginsDir, e.name))
    .filter(hasAntigravityManifest)
    .sort();
}

export type ValidationOutcome = {
  skipped: boolean;
  checked: number;
  errors: string[];
};

export function validateAntigravity(
  pluginsDir: string,
  options: { baseDir?: string; env?: NodeJS.ProcessEnv } = {},
): ValidationOutcome {
  const baseDir = options.baseDir ?? dirname(pluginsDir);
  const rel = (p: string) => relative(baseDir, p) || p;
  const plugins = antigravityPlugins(pluginsDir);
  if (plugins.length === 0) {
    return {
      skipped: false,
      checked: 0,
      errors: [`no Antigravity plugin manifest found under ${rel(pluginsDir)}`],
    };
  }

  const errors: string[] = [];
  let checked = 0;

  for (const pluginDir of plugins) {
    const r = spawnSync("agy", ["plugin", "validate", pluginDir, "--json"], {
      encoding: "utf8",
      env: options.env ?? process.env,
    });
    if (r.error) {
      if ((r.error as NodeJS.ErrnoException).code === "ENOENT") {
        return { skipped: true, checked: 0, errors: [] };
      }
      errors.push(`${rel(pluginDir)}: could not run agy: ${r.error.message}`);
      continue;
    }

    checked++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      const detail = (r.stderr || r.stdout).trim() || `exit ${r.status}`;
      errors.push(
        `${
          rel(pluginDir)
        }: agy plugin validate returned invalid JSON: ${detail}`,
      );
      continue;
    }

    if (
      typeof parsed !== "object" || parsed === null ||
      !Array.isArray((parsed as { findings?: unknown }).findings)
    ) {
      errors.push(
        `${rel(pluginDir)}: agy plugin validate returned no findings array`,
      );
      continue;
    }

    const findings = (parsed as { findings: Finding[] }).findings;
    const bad = findings.filter((f) => !isAllowedFinding(f, pluginDir));
    for (const f of bad) {
      const where = f.file ? `${f.file}: ` : "";
      errors.push(`${rel(pluginDir)}: [${f.severity}] ${where}${f.message}`);
    }
    if (bad.length === 0 && r.status !== 0) {
      const detail = r.stderr.trim() || `exit ${r.status}`;
      errors.push(`${rel(pluginDir)}: agy plugin validate failed: ${detail}`);
    }
  }

  return { skipped: false, checked, errors };
}

function main(argv: string[]): number {
  if (argv.length > 1 || argv[0]?.startsWith("-")) {
    console.error("usage: antigravity-validate.ts [plugins folder]");
    return 2;
  }
  const dir = argv[0] ? resolve(argv[0]) : join(root, "plugins");
  const outcome = validateAntigravity(dir, {
    baseDir: argv[0] ? dirname(dir) : root,
  });
  if (outcome.skipped) {
    console.error(
      "scripts/antigravity-validate: no agy, so the Antigravity plugin validation was skipped.",
    );
    return 0;
  }
  for (const e of outcome.errors) console.error(`FAIL: ${e}`);
  if (outcome.errors.length > 0) return 1;
  console.log(`ok: antigravity plugin validation (${outcome.checked})`);
  return 0;
}

if (import.meta.main ?? process.argv[1]?.endsWith("antigravity-validate.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`FAIL: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
