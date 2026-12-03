// Syncs each plugin's shared manifest fields from plugins/<plugin>/manifest.json
// into every <harness>-plugin/plugin.json inside that plugin folder, leaving
// each harness manifest's own fields untouched (ADR-0003).
//   lib/run-ts scripts/manifests.ts [--check] [plugins folder]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessDir = /^\.?[^/]+-plugin$/;

type JsonObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readJsonObject(file: string, allowEmpty = false): JsonObject {
  const raw = readFileSync(file, "utf8");
  if (allowEmpty && raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${file}: invalid JSON: ${(e as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${file}: expected a JSON object`);
  }
  return parsed;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as JsonObject;
    const bo = b as JsonObject;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    return ak.length === bk.length &&
      ak.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
  }
  return false;
}

// Writes shared fields first in their source order, then preserves the target's
// own fields in their existing order.
export function mergeManifest(
  shared: JsonObject,
  existing: JsonObject,
): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(shared)) out[k] = v;
  for (const [k, v] of Object.entries(existing)) {
    if (!Object.hasOwn(shared, k)) out[k] = v;
  }
  return out;
}

export function diffFields(shared: JsonObject, existing: JsonObject): string[] {
  return Object.keys(shared).filter((k) =>
    !Object.hasOwn(existing, k) || !deepEqual(shared[k], existing[k])
  );
}

export function harnessManifests(pluginDir: string): string[] {
  const out: string[] = [];
  for (
    const entry of readdirSync(pluginDir, { withFileTypes: true }).sort((
      a,
      b,
    ) => a.name.localeCompare(b.name))
  ) {
    if (!entry.isDirectory() || !harnessDir.test(entry.name)) continue;
    const manifest = join(pluginDir, entry.name, "plugin.json");
    if (existsSync(manifest)) out.push(manifest);
  }
  return out;
}

export type SyncResult = {
  checked: number;
  updated: string[];
  errors: string[];
};

export function syncPlugins(
  pluginsDir: string,
  options: { check?: boolean; baseDir?: string } = {},
): SyncResult {
  const check = options.check ?? false;
  const baseDir = options.baseDir ?? dirname(pluginsDir);
  const rel = (p: string) => relative(baseDir, p) || p;
  const result: SyncResult = { checked: 0, updated: [], errors: [] };

  const entries = readdirSync(pluginsDir, { withFileTypes: true }).sort((
    a,
    b,
  ) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pluginDir = join(pluginsDir, entry.name);
    const sharedFile = join(pluginDir, "manifest.json");
    const targets = harnessManifests(pluginDir);

    if (!existsSync(sharedFile)) {
      if (targets.length > 0) {
        result.errors.push(
          `${rel(pluginDir)}: has harness manifests but no ${rel(sharedFile)}`,
        );
      }
      continue;
    }
    if (targets.length === 0) {
      result.errors.push(
        `${rel(sharedFile)}: no <harness>-plugin/plugin.json found in ${
          rel(pluginDir)
        }`,
      );
      continue;
    }
    for (const harness of [".claude-plugin", ".antigravity-plugin"]) {
      if (!existsSync(join(pluginDir, harness, "plugin.json"))) {
        result.errors.push(
          `${rel(sharedFile)}: missing ${harness}/plugin.json in ${
            rel(pluginDir)
          }`,
        );
      }
    }

    const shared = readJsonObject(sharedFile);
    for (const target of targets) {
      result.checked++;
      const currentRaw = readFileSync(target, "utf8");
      const existing = readJsonObject(target, true);
      const next = `${
        JSON.stringify(mergeManifest(shared, existing), null, 2)
      }\n`;
      if (currentRaw === next) continue;
      if (check) {
        const fields = diffFields(shared, existing);
        const detail = fields.length > 0 ? fields.join(", ") : "formatting";
        result.errors.push(
          `${rel(target)}: out of sync with ${
            rel(sharedFile)
          } (${detail}); edit ${rel(sharedFile)} and run scripts/check.`,
        );
      } else {
        writeFileSync(target, next, "utf8");
        result.updated.push(rel(target));
      }
    }
  }

  return result;
}

function main(argv: string[]): number {
  let check = false;
  let dir = join(root, "plugins");
  let sawDir = false;
  for (const arg of argv) {
    if (arg === "--check") {
      check = true;
    } else if (arg.startsWith("-")) {
      console.error(`usage: manifests.ts [--check] [plugins folder]`);
      return 2;
    } else if (!sawDir) {
      dir = resolve(arg);
      sawDir = true;
    } else {
      console.error(`usage: manifests.ts [--check] [plugins folder]`);
      return 2;
    }
  }
  const r = syncPlugins(dir, { check, baseDir: sawDir ? dirname(dir) : root });
  for (const e of r.errors) console.error(`FAIL: ${e}`);
  if (r.errors.length > 0) return 1;
  if (r.updated.length > 0) {
    console.log(`synced manifests (${r.updated.join(", ")})`);
  } else {
    console.log(`ok: manifests (${r.checked})`);
  }
  return 0;
}

if (import.meta.main ?? process.argv[1]?.endsWith("manifests.ts")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`FAIL: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
