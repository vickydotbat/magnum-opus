// Schema v2 eval case discovery, strict parsing, and legacy Claude-key rejection.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseYaml, splitFrontmatter } from "./yaml.ts";

export const CAPABILITIES = [
  "read",
  "write",
  "shell",
  "skill",
  "subagent",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export type FileRef = { source: "file"; path: string };

export type RegexGrader = {
  name: string;
  file: string;
  type: "regex";
  target: "last_message" | FileRef;
  pattern: string;
  match: "contains" | "not_contains";
  flags: string;
  regex: RegExp;
  weight: number;
};

export type CapabilityUsedGrader = {
  name: string;
  file: string;
  type: "capability_used";
  capability: Capability;
  /** With capability skill: the skill that must start, not just any. */
  skill?: string;
  weight: number;
};

export type LlmGrader = {
  name: string;
  file: string;
  type: "llm";
  focus?: FileRef;
  rubric: string;
  weight: number;
};

export type Grader = RegexGrader | CapabilityUsedGrader | LlmGrader;

export type EvalCase = {
  name: string;
  group: string;
  dir: string;
  schemaVersion: "2";
  proves: string[];
  tags: string[];
  scaffoldScript?: string;
  // A folder in the run's workdir put first on the agent's PATH, for stubs.
  binDir?: string;
  // Two names the scaffold reads from EVAL_VARIANT: the first is the baseline
  // that a plain run uses, the second the arm --ablation variant compares.
  variants?: string[];
  maxTurns: number;
  timeoutSeconds: number;
  skill?: string;
  capabilities: Capability[];
  disallowedCapabilities: Capability[];
  promptBody: string;
  graders: Grader[];
};

const CAPABILITY_SET = new Set<string>(CAPABILITIES);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  file: string,
  legacyHints: Record<string, string> = {},
): void {
  for (const k of Object.keys(obj)) {
    if (allowed.has(k)) continue;
    if (Object.hasOwn(legacyHints, k)) {
      throw new Error(`${file}: ${legacyHints[k]}`);
    }
    throw new Error(`${file}: unknown key '${k}'`);
  }
}

function requireString(v: unknown, key: string, file: string): string {
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`${file}: '${key}' must be a non-empty string`);
  }
  return v;
}

function requirePosInt(v: unknown, key: string, file: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new Error(`${file}: '${key}' must be a positive integer`);
  }
  return v;
}

function parseWeight(v: unknown, file: string): number {
  if (v === undefined) return 1;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new Error(`${file}: 'weight' must be a positive number`);
  }
  return v;
}

function parseStringList(
  v: unknown,
  key: string,
  file: string,
): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    throw new Error(`${file}: '${key}' must be a list of strings`);
  }
  return v.map((item, idx) => {
    if (typeof item !== "string" || item.trim() === "") {
      throw new Error(`${file}: '${key}[${idx}]' must be a non-empty string`);
    }
    return item;
  });
}

function parseCapabilities(
  v: unknown,
  key: string,
  file: string,
  required: boolean,
): Capability[] {
  if (v === undefined) {
    if (required) throw new Error(`${file}: missing '${key}'`);
    return [];
  }
  const items = parseStringList(v, key, file);
  if (required && items.length === 0) {
    throw new Error(`${file}: '${key}' must not be empty`);
  }
  for (const cap of items) {
    if (!CAPABILITY_SET.has(cap)) {
      throw new Error(
        `${file}: unknown capability '${cap}' in '${key}' (expected ${
          CAPABILITIES.join(", ")
        })`,
      );
    }
  }
  return items as Capability[];
}

function checkSafeRelPath(relPath: string, key: string, file: string): string {
  if (relPath.trim() === "" || isAbsolute(relPath)) {
    throw new Error(`${file}: '${key}' must be a relative path`);
  }
  const base = resolve("/eval-root");
  const resolved = resolve(base, relPath);
  const rel = relative(base, resolved);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`${file}: '${key}' must stay inside the workspace`);
  }
  return relPath;
}

function parseFileRef(v: unknown, key: string, file: string): FileRef {
  if (!isPlainObject(v)) {
    throw new Error(`${file}: '${key}' must be '{ source: file, path: ... }'`);
  }
  rejectUnknownKeys(v, new Set(["source", "path"]), file);
  if (v.source !== "file") {
    throw new Error(`${file}: '${key}.source' must be 'file'`);
  }
  const path = checkSafeRelPath(
    requireString(v.path, `${key}.path`, file),
    `${key}.path`,
    file,
  );
  return { source: "file", path };
}

function parseCaseYaml(caseDir: string, evalsDir: string) {
  const path = join(caseDir, "case.yaml");
  const label = relative(evalsDir, path);
  const obj = parseYaml(readFileSync(path, "utf8"), label);
  rejectUnknownKeys(
    obj,
    new Set(["schema_version", "name", "proves", "tags", "context"]),
    label,
  );
  if (obj.schema_version !== "2") {
    throw new Error(
      `${label}: schema_version must be "2" (got ${
        JSON.stringify(obj.schema_version)
      })`,
    );
  }
  const name = requireString(obj.name, "name", label);
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`${label}: invalid case name '${name}'`);
  }
  const proves = parseStringList(obj.proves, "proves", label);
  const tags = parseStringList(obj.tags, "tags", label);

  let scaffoldScript: string | undefined;
  let binDir: string | undefined;
  let variants: string[] | undefined;
  if (obj.context !== undefined) {
    if (!isPlainObject(obj.context)) {
      throw new Error(`${label}: 'context' must be a mapping`);
    }
    rejectUnknownKeys(
      obj.context,
      new Set(["scaffold_script", "bin_dir", "variants"]),
      label,
    );
    if (obj.context.variants !== undefined) {
      variants = parseStringList(
        obj.context.variants,
        "context.variants",
        label,
      );
      if (
        variants.length !== 2 || variants[0] === variants[1] ||
        !variants.every((v) => /^[a-z][a-z0-9-]*$/.test(v))
      ) {
        throw new Error(
          `${label}: 'context.variants' must list two different names that start with a lowercase letter and hold only lowercase letters, digits and dashes`,
        );
      }
    }
    if (obj.context.bin_dir !== undefined) {
      binDir = checkSafeRelPath(
        requireString(obj.context.bin_dir, "context.bin_dir", label),
        "context.bin_dir",
        label,
      );
    }
    if (obj.context.scaffold_script !== undefined) {
      const s = checkSafeRelPath(
        requireString(
          obj.context.scaffold_script,
          "context.scaffold_script",
          label,
        ),
        "context.scaffold_script",
        label,
      );
      if (!existsSync(join(caseDir, s))) {
        throw new Error(`${label}: missing scaffold_script '${s}'`);
      }
      scaffoldScript = s;
    }
  }
  return { name, proves, tags, scaffoldScript, binDir, variants };
}

function parsePromptMd(caseDir: string, evalsDir: string) {
  const path = join(caseDir, "prompt.md");
  const label = relative(evalsDir, path);
  const { frontmatter, body } = splitFrontmatter(
    readFileSync(path, "utf8"),
    label,
  );
  const obj = parseYaml(frontmatter, label);
  rejectUnknownKeys(
    obj,
    new Set([
      "max_turns",
      "timeout_seconds",
      "skill",
      "capabilities",
      "disallowed_capabilities",
    ]),
    label,
    {
      allowed_tools:
        "legacy key 'allowed_tools' is rejected in schema v2; migrate to 'capabilities'",
      disallowed_tools:
        "legacy key 'disallowed_tools' is rejected in schema v2; migrate to 'disallowed_capabilities'",
    },
  );
  const maxTurns = requirePosInt(obj.max_turns, "max_turns", label);
  const timeoutSeconds = requirePosInt(
    obj.timeout_seconds,
    "timeout_seconds",
    label,
  );
  let skill: string | undefined;
  if (obj.skill !== undefined) {
    skill = requireString(obj.skill, "skill", label);
    if (!/^[a-z0-9-]+$/.test(skill)) {
      throw new Error(`${label}: invalid skill '${skill}'`);
    }
  }
  const capabilities = parseCapabilities(
    obj.capabilities,
    "capabilities",
    label,
    true,
  );
  const disallowedCapabilities = parseCapabilities(
    obj.disallowed_capabilities,
    "disallowed_capabilities",
    label,
    false,
  );
  const promptBody = body.trim();
  if (!promptBody) {
    throw new Error(`${label}: prompt body must not be empty`);
  }
  const slashPrefix = /^\/[a-z0-9-]+:[a-z0-9-]+(?=\s|$)/.exec(promptBody);
  if (slashPrefix) {
    throw new Error(
      `${label}: prompt body must not start with '${
        slashPrefix[0]
      }'; declare 'skill' in frontmatter instead`,
    );
  }
  return {
    maxTurns,
    timeoutSeconds,
    skill,
    capabilities,
    disallowedCapabilities,
    promptBody,
  };
}

function parseGrader(filePath: string, evalsDir: string): Grader {
  const label = relative(evalsDir, filePath);
  const name = filePath.split(sep).pop()!.replace(/\.md$/, "");
  const { frontmatter, body } = splitFrontmatter(
    readFileSync(filePath, "utf8"),
    label,
  );
  const obj = parseYaml(frontmatter, label);
  const type = requireString(obj.type, "type", label);
  if (type === "tool_used") {
    throw new Error(
      `${label}: legacy 'type: tool_used' is rejected in schema v2; migrate to 'type: capability_used'`,
    );
  }
  if (type === "regex") {
    rejectUnknownKeys(
      obj,
      new Set(["type", "target", "pattern", "match", "flags", "weight"]),
      label,
    );
    const target = obj.target === "last_message"
      ? "last_message"
      : parseFileRef(obj.target, "target", label);
    const pattern = requireString(obj.pattern, "pattern", label);
    const matchRaw = obj.match === undefined
      ? "contains"
      : requireString(obj.match, "match", label);
    if (matchRaw !== "contains" && matchRaw !== "not_contains") {
      throw new Error(`${label}: 'match' must be 'contains' or 'not_contains'`);
    }
    const flags = obj.flags === undefined
      ? ""
      : requireString(obj.flags, "flags", label);
    if (flags.includes("g") || flags.includes("y")) {
      throw new Error(
        `${label}: stateful regex flags ('g', 'y') are not allowed`,
      );
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, flags);
    } catch (e) {
      throw new Error(`${label}: invalid regex: ${(e as Error).message}`);
    }
    return {
      name,
      file: label,
      type: "regex",
      target,
      pattern,
      match: matchRaw,
      flags,
      regex,
      weight: parseWeight(obj.weight, label),
    };
  }
  if (type === "capability_used") {
    rejectUnknownKeys(
      obj,
      new Set(["type", "capability", "skill", "weight"]),
      label,
      {
        tool:
          "legacy key 'tool' is rejected in schema v2; migrate to 'capability'",
      },
    );
    const cap = requireString(obj.capability, "capability", label);
    if (!CAPABILITY_SET.has(cap)) {
      throw new Error(`${label}: unknown capability '${cap}'`);
    }
    let skill: string | undefined;
    if (obj.skill !== undefined) {
      skill = requireString(obj.skill, "skill", label);
      if (cap !== "skill") {
        throw new Error(`${label}: 'skill' needs 'capability: skill'`);
      }
      if (!/^[a-z0-9-]+$/.test(skill)) {
        throw new Error(`${label}: invalid skill '${skill}'`);
      }
    }
    return {
      name,
      file: label,
      type: "capability_used",
      capability: cap as Capability,
      ...(skill ? { skill } : {}),
      weight: parseWeight(obj.weight, label),
    };
  }
  if (type === "llm") {
    rejectUnknownKeys(obj, new Set(["type", "focus", "weight"]), label);
    const focus = obj.focus === undefined
      ? undefined
      : parseFileRef(obj.focus, "focus", label);
    const rubric = body.trim();
    if (!rubric) {
      throw new Error(`${label}: llm grader rubric body must not be empty`);
    }
    return {
      name,
      file: label,
      type: "llm",
      focus,
      rubric,
      weight: parseWeight(obj.weight, label),
    };
  }
  throw new Error(`${label}: unknown grader type '${type}'`);
}

export function discoverCases(pluginDir: string): string[] {
  const evalsDir = join(pluginDir, "evals");
  if (!existsSync(evalsDir)) return [];
  const out: string[] = [];
  for (
    const group of readdirSync(evalsDir).sort((a, b) => a.localeCompare(b))
  ) {
    if (group === "results") continue;
    const groupDir = join(evalsDir, group);
    if (!statSync(groupDir).isDirectory()) continue;
    for (
      const name of readdirSync(groupDir).sort((a, b) => a.localeCompare(b))
    ) {
      const caseDir = join(groupDir, name);
      if (!statSync(caseDir).isDirectory()) continue;
      out.push(caseDir);
    }
  }
  return out;
}

export function loadCase(caseDir: string, evalsDir: string): EvalCase {
  if (!existsSync(join(caseDir, "case.yaml"))) {
    throw new Error(`${relative(evalsDir, caseDir)}: missing case.yaml`);
  }
  if (!existsSync(join(caseDir, "prompt.md"))) {
    throw new Error(`${relative(evalsDir, caseDir)}: missing prompt.md`);
  }
  const meta = parseCaseYaml(caseDir, evalsDir);
  const prompt = parsePromptMd(caseDir, evalsDir);
  const gradersDir = join(caseDir, "graders");
  if (!existsSync(gradersDir)) {
    throw new Error(`${relative(evalsDir, caseDir)}: missing graders/`);
  }
  const graderFiles = readdirSync(gradersDir)
    .filter((f) => f.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));
  if (graderFiles.length === 0) {
    throw new Error(`${relative(evalsDir, caseDir)}: no grader .md files`);
  }
  const graders = graderFiles.map((f) =>
    parseGrader(join(gradersDir, f), evalsDir)
  );
  const group = relative(evalsDir, caseDir).split(sep)[0] ?? "";
  return {
    name: meta.name,
    group,
    dir: caseDir,
    schemaVersion: "2",
    proves: meta.proves,
    tags: meta.tags,
    scaffoldScript: meta.scaffoldScript,
    ...(meta.binDir !== undefined ? { binDir: meta.binDir } : {}),
    ...(meta.variants !== undefined ? { variants: meta.variants } : {}),
    maxTurns: prompt.maxTurns,
    timeoutSeconds: prompt.timeoutSeconds,
    skill: prompt.skill,
    capabilities: prompt.capabilities,
    disallowedCapabilities: prompt.disallowedCapabilities,
    promptBody: prompt.promptBody,
    graders,
  };
}
