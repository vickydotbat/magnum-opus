// Portable plugin eval runner orchestrating scaffold setup, harness execution,
// skill-activation checks, grading, and temp cleanup.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { HarnessAdapter } from "./adapter.ts";
import { agyAdapter } from "./agy-adapter.ts";
import { discoverCases, type EvalCase, loadCase } from "./case.ts";
import { gradeCaseRun, type GraderResult } from "./graders.ts";
import { ProcessTracker, spawnManaged } from "./process.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type CliOptions = {
  plugin: string;
  cases: string[];
  tags: string[];
  harness: string;
  model?: string;
  runs: number;
  keepTemp: boolean;
  help: boolean;
};

function takeArgValue(
  argv: string[],
  idx: number,
  flag: string,
): { value: string; nextIdx: number } {
  const cur = argv[idx]!;
  const prefix = `${flag}=`;
  if (cur.startsWith(prefix)) {
    return { value: cur.slice(prefix.length), nextIdx: idx };
  }
  const next = argv[idx + 1];
  if (next === undefined) {
    throw new Error(`missing value for ${flag}`);
  }
  return { value: next, nextIdx: idx + 1 };
}

export function parseCliArgs(argv: string[]): CliOptions {
  let plugin: string | undefined;
  const cases: string[] = [];
  const tags: string[] = [];
  let harness = "agy";
  let model: string | undefined;
  let runs = 1;
  let keepTemp = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    } else if (arg === "--plugin" || arg.startsWith("--plugin=")) {
      if (plugin !== undefined) {
        throw new Error("give --plugin once");
      }
      const res = takeArgValue(argv, i, "--plugin");
      plugin = res.value;
      i = res.nextIdx;
    } else if (arg === "--case" || arg.startsWith("--case=")) {
      const res = takeArgValue(argv, i, "--case");
      cases.push(res.value);
      i = res.nextIdx;
    } else if (arg === "--tag" || arg.startsWith("--tag=")) {
      const res = takeArgValue(argv, i, "--tag");
      tags.push(res.value);
      i = res.nextIdx;
    } else if (arg === "--harness" || arg.startsWith("--harness=")) {
      const res = takeArgValue(argv, i, "--harness");
      harness = res.value;
      i = res.nextIdx;
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      const res = takeArgValue(argv, i, "--model");
      model = res.value;
      i = res.nextIdx;
    } else if (arg === "--runs" || arg.startsWith("--runs=")) {
      const res = takeArgValue(argv, i, "--runs");
      const n = Number(res.value);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(
          `--runs must be a positive integer, got '${res.value}'`,
        );
      }
      runs = n;
      i = res.nextIdx;
    } else {
      throw new Error(`unknown option '${arg}'`);
    }
  }

  return {
    plugin: plugin ?? "magnum-opus",
    cases,
    tags,
    harness,
    model,
    runs,
    keepTemp,
    help,
  };
}

function getAdapter(name: string): HarnessAdapter {
  if (name === "agy") return agyAdapter;
  throw new Error(`unknown harness '${name}' (supported: agy)`);
}

function printUsage(): void {
  console.log(
    "usage: scripts/eval [--plugin <name>] [--case <name>] [--tag <tag>] [--harness agy] [--model <slug>] [--runs <n>] [--keep-temp]",
  );
}

type RunReport = {
  passed: boolean;
  failure?: string;
  graders: GraderResult[];
};

async function runSingleCase(
  evalCase: EvalCase,
  pluginDir: string,
  pluginName: string,
  adapter: HarnessAdapter,
  options: CliOptions,
  tracker: ProcessTracker,
): Promise<RunReport> {
  const workdir = tracker.createTempDir("mo-eval.");
  if (options.keepTemp) {
    console.error(`Keeping the run folder in ${workdir}`);
  }
  try {
    if (evalCase.scaffoldScript) {
      const scaffoldPath = join(evalCase.dir, evalCase.scaffoldScript);
      const sc = await spawnManaged("bash", [scaffoldPath], {
        cwd: workdir,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        timeoutMs: 60_000,
        tracker,
      });
      if (sc.exitCode !== 0 || sc.timedOut) {
        const msg = sc.timedOut
          ? "scaffold timed out"
          : `scaffold failed (${sc.exitCode}): ${
            (sc.stderr || sc.stdout).trim()
          }`;
        return { passed: false, failure: msg, graders: [] };
      }
    }

    adapter.prepareWorkspace({
      workdir,
      pluginDir,
      pluginName,
      evalCase,
      pluginMode: "working-tree",
      model: options.model,
      tracker,
    });

    const result = await adapter.runCase({
      workdir,
      pluginDir,
      pluginName,
      evalCase,
      pluginMode: "working-tree",
      model: options.model,
      tracker,
    });

    if (result.timedOut) {
      return {
        passed: false,
        failure: `timed out after ${evalCase.timeoutSeconds}s`,
        graders: [],
      };
    }

    const graders = gradeCaseRun(evalCase, workdir, adapter, result);

    if (
      evalCase.skill &&
      !adapter.wasSkillActivated(result, pluginName, evalCase.skill)
    ) {
      return {
        passed: false,
        failure:
          `skill '${evalCase.skill}' was not activated by ${adapter.name}`,
        graders,
      };
    }

    if (result.exitCode !== 0 || result.status === "ERROR") {
      const detail = result.error ??
        (result.stderr.trim() || `exit ${result.exitCode}`);
      return {
        passed: false,
        failure: `${adapter.name} failed: ${detail}`,
        graders,
      };
    }

    const passed = graders.every((g) => g.passed);
    return { passed, graders };
  } finally {
    tracker.releaseTempDir(workdir);
  }
}

export async function runCli(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
    return 2;
  }

  if (options.help) {
    printUsage();
    return 0;
  }

  let adapter: HarnessAdapter;
  try {
    adapter = getAdapter(options.harness);
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
    return 2;
  }

  const pluginsBase = process.env.MO_EVAL_PLUGINS_DIR || join(root, "plugins");
  const pluginDir = join(pluginsBase, options.plugin);
  if (
    !/^[a-z0-9-]+$/.test(options.plugin) ||
    !existsSync(join(pluginDir, "evals"))
  ) {
    console.error(
      `scripts/eval: no plugin with evals is named '${options.plugin}'.`,
    );
    return 2;
  }

  const evalsDir = join(pluginDir, "evals");
  let allCases: EvalCase[];
  try {
    allCases = discoverCases(pluginDir).map((dir) => loadCase(dir, evalsDir));
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
    return 2;
  }

  const caseFilter = new Set(options.cases);
  const tagFilter = new Set(options.tags);
  const matched = allCases.filter((c) => {
    if (
      caseFilter.size > 0 &&
      !caseFilter.has(c.name) &&
      !caseFilter.has(`${c.group}/${c.name}`)
    ) {
      return false;
    }
    if (tagFilter.size > 0 && !c.tags.some((t) => tagFilter.has(t))) {
      return false;
    }
    return true;
  });

  if (matched.length === 0) {
    console.error("scripts/eval: no eval cases matched.");
    return 2;
  }

  const tracker = new ProcessTracker(options.keepTemp);
  tracker.installSignals();

  let allPassed = true;
  for (const evalCase of matched) {
    for (let r = 1; r <= options.runs; r++) {
      console.log(`[${evalCase.name}] run ${r}/${options.runs}`);
      const report = await runSingleCase(
        evalCase,
        pluginDir,
        options.plugin,
        adapter,
        options,
        tracker,
      );
      if (report.failure) {
        console.log(`  FAIL run - ${report.failure}`);
      }
      for (const g of report.graders) {
        const tag = g.skipped ? "SKIP" : g.passed ? "PASS" : "FAIL";
        console.log(`  ${tag} ${g.name} (${g.type}) - ${g.reason}`);
      }
      if (!report.passed) allPassed = false;
    }
  }

  return allPassed ? 0 : 1;
}
