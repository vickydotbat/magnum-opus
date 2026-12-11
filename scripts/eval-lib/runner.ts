// Portable plugin eval runner orchestrating scaffold setup, harness execution,
// skill-activation checks, grading, and temp cleanup.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { HarnessAdapter, PluginMode } from "./adapter.ts";
import { agyAdapter } from "./agy-adapter.ts";
import { claudeAdapter } from "./claude-adapter.ts";
import { discoverCases, type EvalCase, loadCase } from "./case.ts";
import { gradeCaseRun, type GraderResult } from "./graders.ts";
import {
  createCommandJudgeAdapter,
  createHarnessJudgeAdapter,
  type JudgeAdapter,
  preflightJudge,
  Semaphore,
} from "./judge.ts";
import { isolatedGitEnv, ProcessTracker, spawnManaged } from "./process.ts";
import { exportPlugins, smokeHooks, writeRecord } from "./front-to-back.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type CliOptions = {
  plugin: string;
  cases: string[];
  tags: string[];
  harness: string;
  model?: string;
  runs: number;
  judge?: "harness" | "cmd";
  judgeModel?: string;
  judgeCmd?: string;
  judgeConcurrency: number;
  // How many cases run at once. The front-to-back run defaults it to 3.
  concurrency: number;
  ablation: "plugin" | "variant" | "none";
  resultsDir?: string;
  keepTemp: boolean;
  help: boolean;
  // Runs the front-to-back cases of every plugin on HEAD's own plugins.
  frontToBack: boolean;
  // Every plugin folder a run loads, and the folder they sit in, set by the
  // front-to-back run.
  pluginDirs?: string[];
  pluginsBase?: string;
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
  let judge: "harness" | "cmd" | undefined;
  let judgeModel: string | undefined;
  let judgeCmd: string | undefined;
  let judgeConcurrency = 3;
  let concurrency = 1;
  let ablation: "plugin" | "variant" | "none" = "none";
  let resultsDir: string | undefined;
  let keepTemp = false;
  let help = false;
  let frontToBack = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    } else if (arg === "--front-to-back") {
      frontToBack = true;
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
    } else if (arg === "--judge" || arg.startsWith("--judge=")) {
      const res = takeArgValue(argv, i, "--judge");
      if (res.value !== "harness" && res.value !== "cmd") {
        throw new Error(`--judge must be harness or cmd, got '${res.value}'`);
      }
      judge = res.value;
      i = res.nextIdx;
    } else if (arg === "--judge-model" || arg.startsWith("--judge-model=")) {
      const res = takeArgValue(argv, i, "--judge-model");
      judgeModel = res.value;
      i = res.nextIdx;
    } else if (arg === "--judge-cmd" || arg.startsWith("--judge-cmd=")) {
      const res = takeArgValue(argv, i, "--judge-cmd");
      judgeCmd = res.value;
      i = res.nextIdx;
    } else if (
      arg === "--judge-concurrency" || arg.startsWith("--judge-concurrency=")
    ) {
      const res = takeArgValue(argv, i, "--judge-concurrency");
      const n = Number(res.value);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(
          `--judge-concurrency must be a positive integer, got '${res.value}'`,
        );
      }
      judgeConcurrency = n;
      i = res.nextIdx;
    } else if (arg === "--concurrency" || arg.startsWith("--concurrency=")) {
      const res = takeArgValue(argv, i, "--concurrency");
      const n = Number(res.value);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(
          `--concurrency must be a positive integer, got '${res.value}'`,
        );
      }
      concurrency = n;
      i = res.nextIdx;
    } else if (arg === "--ablation" || arg.startsWith("--ablation=")) {
      const res = takeArgValue(argv, i, "--ablation");
      if (
        res.value !== "plugin" && res.value !== "variant" &&
        res.value !== "none"
      ) {
        throw new Error(
          `--ablation must be plugin, variant or none, got '${res.value}'`,
        );
      }
      ablation = res.value;
      i = res.nextIdx;
    } else if (arg === "--results-dir" || arg.startsWith("--results-dir=")) {
      const res = takeArgValue(argv, i, "--results-dir");
      resultsDir = res.value;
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
    judge,
    judgeModel,
    judgeCmd,
    judgeConcurrency,
    concurrency,
    ablation,
    resultsDir,
    keepTemp,
    help,
    frontToBack,
  };
}

function resolveJudge(
  options: CliOptions,
  adapter: HarnessAdapter,
): JudgeAdapter {
  if (options.judge === "harness" && options.judgeCmd !== undefined) {
    throw new Error("cannot combine --judge harness with --judge-cmd");
  }
  if (options.judge === "harness") {
    return createHarnessJudgeAdapter(
      adapter,
      options.judgeModel || adapter.defaultJudgeModel,
    );
  }
  if (options.judgeCmd !== undefined) {
    if (options.judgeCmd.trim() === "") {
      throw new Error("--judge-cmd must not be empty");
    }
    return createCommandJudgeAdapter(options.judgeCmd);
  }
  if (options.judge === "cmd") {
    const envCmd = process.env.MO_EVAL_JUDGE_CMD ?? "";
    if (envCmd.trim() === "") {
      throw new Error("--judge cmd requires MO_EVAL_JUDGE_CMD to be set");
    }
    return createCommandJudgeAdapter(envCmd);
  }
  const envCmd = process.env.MO_EVAL_JUDGE_CMD ?? "";
  if (envCmd.trim() !== "") {
    return createCommandJudgeAdapter(envCmd);
  }
  return createHarnessJudgeAdapter(
    adapter,
    options.judgeModel || adapter.defaultJudgeModel,
  );
}

function getAdapter(name: string): HarnessAdapter {
  if (name === "agy") return agyAdapter;
  if (name === "claude") return claudeAdapter;
  throw new Error(`unknown harness '${name}' (supported: agy, claude)`);
}

function printUsage(): void {
  console.log(
    "usage: scripts/eval [--plugin <name>] [--case <name>] [--tag <tag>] [--harness agy|claude] [--model <slug>] [--runs <n>] [--judge harness|cmd] [--judge-model <slug>] [--judge-cmd <cmd>] [--judge-concurrency <n>] [--concurrency <n>] [--ablation plugin|variant|none] [--results-dir <dir>] [--keep-temp] [--front-to-back]",
  );
}

type RunReport = {
  run: number;
  passed: boolean;
  score: number;
  durationMs: number;
  toolCalls: number;
  failure?: string;
  infraFailure?: boolean;
  startupFailure?: boolean;
  logFile?: string;
  streamTail?: string;
  graders: GraderResult[];
};

// Bytes of a failure kept on a printed line; the aggregate keeps it whole.
const PRINTED_FAILURE_BYTES = 512;
const REPLACEMENT_CHAR = String.fromCodePoint(0xfffd);

export function capBytes(text: string, max = PRINTED_FAILURE_BYTES): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  let kept = new TextDecoder().decode(bytes.subarray(0, max));
  if (kept.endsWith(REPLACEMENT_CHAR)) kept = kept.slice(0, -1);
  return `${kept} [${bytes.length - max} more bytes in aggregate-result.json]`;
}

export function tailBytes(text: string, max = PRINTED_FAILURE_BYTES): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  const kept = new TextDecoder().decode(bytes.subarray(bytes.length - max))
    .replace(/^\uFFFD+/, "");
  return `... [${bytes.length - max} earlier bytes] ${kept}`;
}

function saveFailureStream(
  outDir: string,
  slug: string,
  stdout: string,
  stderr: string,
  includeTail = true,
): { logFile?: string; streamTail?: string } {
  if (stdout === "" && stderr === "") return {};
  const logsDir = join(outDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const logFile = join(logsDir, `${slug}.log`);
  const parts: string[] = [];
  if (stdout !== "") parts.push(`=== stdout ===\n${stdout}`);
  if (stderr !== "") parts.push(`=== stderr ===\n${stderr}`);
  writeFileSync(logFile, parts.join("\n") + "\n");

  if (!includeTail) return { logFile };
  const tailParts: string[] = [];
  if (stderr.trim() !== "") {
    tailParts.push(`  stderr tail: ${tailBytes(stderr.trim())}`);
  }
  if (stdout.trim() !== "") {
    tailParts.push(`  stdout tail: ${tailBytes(stdout.trim())}`);
  }
  return {
    logFile,
    ...(tailParts.length > 0 ? { streamTail: tailParts.join("\n") } : {}),
  };
}

function sanitizeSlug(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") ||
    "run";
}

function computeRunScore(
  failure: string | undefined,
  graders: GraderResult[],
): number {
  if (failure) return 0;
  const total = graders.reduce((sum, g) => sum + g.weight, 0);
  if (total === 0) return graders.every((g) => g.passed) ? 1 : 0;
  const earned = graders.reduce(
    (sum, g) => sum + (g.passed ? g.weight : 0),
    0,
  );
  return earned / total;
}

async function runSingleCase(
  evalCase: EvalCase,
  runIndex: number,
  pluginDir: string,
  pluginName: string,
  pluginMode: PluginMode,
  adapter: HarnessAdapter,
  judge: JudgeAdapter,
  semaphore: Semaphore,
  options: CliOptions,
  tracker: ProcessTracker,
  outDir: string,
  armLabel: string,
  variant?: string,
): Promise<RunReport> {
  const startMs = Date.now();
  const workdir = tracker.createTempDir("mo-eval.");
  const logSlug = sanitizeSlug(
    `${evalCase.group}-${evalCase.name}${
      armLabel ? `-${armLabel}` : ""
    }-run-${runIndex}`,
  );
  if (options.keepTemp) {
    console.error(`Keeping the run folder in ${workdir}`);
  }
  try {
    if (evalCase.scaffoldScript) {
      const scaffoldPath = join(evalCase.dir, evalCase.scaffoldScript);
      const sc = await spawnManaged("bash", [scaffoldPath], {
        cwd: workdir,
        env: isolatedGitEnv(variant ? { EVAL_VARIANT: variant } : {}),
        timeoutMs: 60_000,
        tracker,
      });
      if (sc.exitCode !== 0 || sc.timedOut) {
        const msg = sc.timedOut
          ? "scaffold timed out"
          : `scaffold failed (${sc.exitCode}): ${
            (sc.stderr || sc.stdout).trim()
          }`;
        return {
          run: runIndex,
          passed: false,
          score: 0,
          durationMs: Date.now() - startMs,
          toolCalls: 0,
          failure: msg,
          infraFailure: true,
          graders: [],
        };
      }
    }

    adapter.prepareWorkspace({
      workdir,
      pluginDir,
      pluginName,
      evalCase,
      pluginMode,
      model: options.model,
      pluginDirs: options.pluginDirs,
      tracker,
    });

    let result;
    try {
      result = await adapter.runCase({
        workdir,
        pluginDir,
        pluginName,
        evalCase,
        pluginMode,
        model: options.model,
        pluginDirs: options.pluginDirs,
        tracker,
      });
    } catch (e) {
      return {
        run: runIndex,
        passed: false,
        score: 0,
        durationMs: Date.now() - startMs,
        toolCalls: 0,
        failure: `${adapter.name} failed to start: ${(e as Error).message}`,
        infraFailure: true,
        startupFailure: true,
        graders: [],
      };
    }

    if (result.timedOut) {
      const saved = saveFailureStream(
        outDir,
        logSlug,
        result.stdout,
        result.stderr,
      );
      return {
        run: runIndex,
        passed: false,
        score: 0,
        durationMs: Date.now() - startMs,
        toolCalls: result.executedTools.length,
        failure: `timed out after ${evalCase.timeoutSeconds}s`,
        infraFailure: true,
        ...saved,
        graders: [],
      };
    }

    if (result.exitCode !== 0 || result.status === "ERROR") {
      const detail = result.error ??
        (result.stderr.trim() || `exit ${result.exitCode}`);
      // A non-zero exit before any reply or tool call means the harness
      // never started work, so later cases would fail the same way.
      const startupFailure = result.exitCode !== 0 &&
        result.lastMessage.trim() === "" &&
        result.executedTools.length === 0;
      const saved = saveFailureStream(
        outDir,
        logSlug,
        result.stdout,
        result.stderr,
        result.stderr.trim() === "",
      );
      return {
        run: runIndex,
        passed: false,
        score: 0,
        durationMs: Date.now() - startMs,
        toolCalls: result.executedTools.length,
        failure: `${adapter.name} failed: ${detail}`,
        infraFailure: true,
        ...(startupFailure ? { startupFailure } : {}),
        ...saved,
        graders: [],
      };
    }

    if (pluginMode === "disabled") {
      if (
        evalCase.skill &&
        adapter.wasSkillActivated(result, pluginName, evalCase.skill)
      ) {
        const saved = saveFailureStream(
          outDir,
          logSlug,
          result.stdout,
          result.stderr,
        );
        return {
          run: runIndex,
          passed: false,
          score: 0,
          durationMs: Date.now() - startMs,
          toolCalls: result.executedTools.length,
          failure:
            `baseline leaked skill '${evalCase.skill}' — global plugin was not disabled`,
          infraFailure: true,
          ...saved,
          graders: [],
        };
      }
    } else if (
      evalCase.skill &&
      !adapter.wasSkillActivated(result, pluginName, evalCase.skill)
    ) {
      const saved = saveFailureStream(
        outDir,
        logSlug,
        result.stdout,
        result.stderr,
        false,
      );
      return {
        run: runIndex,
        passed: false,
        score: 0,
        durationMs: Date.now() - startMs,
        toolCalls: result.executedTools.length,
        failure:
          `skill '${evalCase.skill}' was not activated by ${adapter.name}`,
        ...saved,
        graders: [],
      };
    }

    const graders = await gradeCaseRun(
      evalCase,
      workdir,
      adapter,
      result,
      judge,
      semaphore,
      tracker,
      pluginName,
    );

    const passed = graders.every((g) => g.passed);
    const executedCount = result.executedTools.filter((t) => !t.denied).length;
    const deniedAllowed = adapter.deniedAllowedTools?.(result, evalCase) ??
      result.executedTools.filter((t) => t.denied).map((t) => t.name);
    const isNegativeOnly = evalCase.graders.length > 0 &&
      evalCase.graders.every((g) =>
        g.type === "regex" && g.match === "not_contains"
      );

    let blockFailure: string | undefined;
    let infraFailure = false;
    if (deniedAllowed.length > 0 && executedCount === 0) {
      blockFailure =
        `blocked: ${deniedAllowed.length} tool call(s) denied and 0 executed`;
      infraFailure = true;
    } else if (deniedAllowed.length > 0) {
      blockFailure = `blocked: ${adapter.name} denied allowed tool(s): ${
        deniedAllowed.join(", ")
      }`;
      infraFailure = true;
    } else if (isNegativeOnly && passed) {
      blockFailure =
        "negative case has no action-proof grader (add capability_used, contains, or llm grader)";
    }

    if (blockFailure) {
      const saved = saveFailureStream(
        outDir,
        logSlug,
        result.stdout,
        result.stderr,
      );
      return {
        run: runIndex,
        passed: false,
        score: 0,
        durationMs: Date.now() - startMs,
        toolCalls: executedCount,
        failure: blockFailure,
        ...(infraFailure ? { infraFailure } : {}),
        ...saved,
        graders,
      };
    }

    const score = computeRunScore(undefined, graders);
    const saved = passed
      ? {}
      : saveFailureStream(outDir, logSlug, result.stdout, result.stderr);
    return {
      run: runIndex,
      passed,
      score,
      durationMs: Date.now() - startMs,
      toolCalls: result.executedTools.length,
      ...saved,
      graders,
    };
  } finally {
    tracker.releaseTempDir(workdir);
  }
}

// The exact one-sided 95% (Clopper-Pearson) upper bound on the failure rate,
// given failed failures in runs runs: the highest rate under which seeing so
// few failures still has at least a 5% chance.
export function failureRateUpperBound(failed: number, runs: number): number {
  if (runs <= 0 || failed >= runs) return 1;
  const atMost = (p: number): number => {
    let term = Math.pow(1 - p, runs);
    let sum = term;
    for (let i = 1; i <= failed; i++) {
      term *= ((runs - i + 1) / i) * (p / (1 - p));
      sum += term;
    }
    return sum;
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (atMost(mid) > 0.05) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function outcomeCounts(runs: RunReport[]) {
  const inconclusive = runs.filter((r) => r.infraFailure).length;
  const passed = runs.filter((r) => r.passed).length;
  const failed = runs.length - passed - inconclusive;
  const conclusive = passed + failed;
  return {
    passed,
    failed,
    inconclusive,
    failure_rate_upper_95: conclusive > 0
      ? failureRateUpperBound(failed, conclusive)
      : null,
  };
}

function formatOutcomes(name: string, label: string, runs: RunReport[]) {
  const o = outcomeCounts(runs);
  const bound = o.failure_rate_upper_95 === null
    ? "no conclusive run"
    : `at most ${
      Math.round(o.failure_rate_upper_95 * 100)
    }% of runs fail (95% confidence)`;
  return `[${name}] ${label}${runs.length} runs: ${o.passed} passed, ${o.failed} failed, ${o.inconclusive} inconclusive; ${bound}`;
}

function summarizeArm(runs: RunReport[]) {
  const passedCount = runs.filter((r) => r.passed).length;
  const passRate = runs.length > 0 ? passedCount / runs.length : 0;
  const meanScore = runs.length > 0
    ? runs.reduce((s, r) => s + r.score, 0) / runs.length
    : 0;
  const conclusive = runs.filter((r) => !r.infraFailure);
  const missedRate: number | null = conclusive.length > 0
    ? 1 - conclusive.reduce((s, r) => s + r.score, 0) / conclusive.length
    : null;
  const meanDurationMs = runs.length > 0
    ? runs.reduce((s, r) => s + r.durationMs, 0) / runs.length
    : 0;
  const meanToolCalls = runs.length > 0
    ? runs.reduce((s, r) => s + r.toolCalls, 0) / runs.length
    : 0;
  return {
    passedCount,
    passed: runs.length > 0 && passedCount === runs.length,
    pass_rate: passRate,
    outcomes: outcomeCounts(runs),
    mean_score: meanScore,
    missed_rate: missedRate,
    mean_duration_ms: meanDurationMs,
    mean_tool_calls: meanToolCalls,
    runs: runs.map((r) => ({
      run: r.run,
      passed: r.passed,
      score: r.score,
      duration_ms: r.durationMs,
      tool_calls: r.toolCalls,
      ...(r.failure ? { failure: r.failure } : {}),
      ...(r.logFile ? { log_file: r.logFile } : {}),
      graders: r.graders,
    })),
  };
}

function printRunDetails(report: RunReport): void {
  if (report.failure) {
    console.log(`  FAIL run - ${capBytes(report.failure)}`);
  }
  for (const g of report.graders) {
    const tag = g.skipped ? "SKIP" : g.passed ? "PASS" : "FAIL";
    console.log(`  ${tag} ${g.name} (${g.type}) - ${g.reason}`);
  }
  if (report.logFile) {
    console.log(`  log: ${report.logFile}`);
  }
  if (report.streamTail) {
    console.log(report.streamTail);
  }
}

export function formatSigned(n: number, decimals: number): string {
  const rounded = Number(n.toFixed(decimals));
  const normalized = rounded === 0 ? 0 : rounded;
  return `${normalized >= 0 ? "+" : ""}${normalized.toFixed(decimals)}`;
}

function formatDelta(delta: number): string {
  return formatSigned(delta, 2);
}

function formatMissed(rate: number | null): string {
  return rate === null ? "n/a" : `${Math.round(rate * 100)}%`;
}

function makeTimestampDir(baseDir: string, timestamp: string): string {
  const safeBase = timestamp.replace(/[:.]/g, "-");
  let candidate = join(baseDir, safeBase);
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = join(baseDir, `${safeBase}-${suffix++}`);
  }
  mkdirSync(candidate, { recursive: true });
  return candidate;
}

// The front-to-back run: every plugin's cases tagged front-to-back, run on
// HEAD's own plugins, exported from the commit and loaded together, after each
// hook they declare has run once. A pass is recorded for HEAD's plugins tree,
// which lets a push of that tree through the push check.
// Why the last runCli could not run a case at all: its harness failed to
// start, or its judge could not answer. Empty when it ran.
let unavailable = "";
// The cases the last runCli saw fail outright: a failed run, with no run that
// could not finish. The front-to-back run reruns only these.
let failedCases: string[] = [];
// A case that failed its first run passes front-to-back only when both
// reruns pass, so a real regression, which fails every time, still blocks.
const RERUNS = 2;

const HARNESSES = ["agy", "claude"];
// How many front-to-back cases run at once when --concurrency is not given.
const FRONT_TO_BACK_CONCURRENCY = 3;

// Runs work on each item, at most limit at once, and waits for them all.
export async function eachAtMost<T>(
  items: T[],
  limit: number,
  work: (item: T, i: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      await work(items[i]!, i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane),
  );
}

// Console lines written while fn runs, held and printed together when it
// ends, so cases that run at once do not interleave their lines.
const held = new AsyncLocalStorage<string[]>();
let holding = 0;
let rawLog = console.log;
export async function buffered<T>(fn: () => Promise<T>): Promise<T> {
  if (holding++ === 0) {
    rawLog = console.log;
    console.log = (...args: unknown[]) => {
      const lines = held.getStore();
      if (lines) lines.push(args.map(String).join(" "));
      else rawLog(...args);
    };
  }
  const lines: string[] = [];
  try {
    return await held.run(lines, fn);
  } finally {
    for (const l of lines) rawLog(l);
    if (--holding === 0) console.log = rawLog;
  }
}

async function runFrontToBack(argv: string[]): Promise<number> {
  if (argv.some((a) => /^--(plugin|case|tag|ablation)(=|$)/.test(a))) {
    console.error(
      "scripts/eval: --front-to-back picks its own plugins and cases; leave out --plugin, --case, --tag and --ablation.",
    );
    return 2;
  }
  const exported = exportPlugins(root);
  if (!exported) {
    console.error("scripts/eval: HEAD has no plugins folder to run.");
    return 2;
  }
  try {
    const names = readdirSync(exported.dir).sort();
    const failures = smokeHooks(exported.dir);
    for (const f of failures) console.log(`FAIL hook ${f}`);
    if (failures.length > 0) {
      console.log(
        `front-to-back: failed on ${
          exported.commit.slice(0, 12)
        }: a hook does not run.`,
      );
      return 1;
    }
    const pluginDirs = names.map((p) => join(exported.dir, p));
    const rest = argv.filter((a) => a !== "--front-to-back");
    const named = rest.some((a) => /^--harness(=|$)/.test(a));
    // With no --harness, every harness runs the cases. One that cannot run
    // is skipped with its reason; every one that runs must pass.
    const harnesses = named ? [parseCliArgs(rest).harness] : HARNESSES;
    let ran = 0;
    let anyCase = false;
    const flaky: string[] = [];
    let code = 0;
    for (const harness of harnesses) {
      let skipped = "";
      for (const plugin of names) {
        const dir = join(exported.dir, plugin);
        if (!existsSync(join(dir, "evals"))) continue;
        const tagged = discoverCases(dir).map((d) =>
          loadCase(d, join(dir, "evals"))
        ).filter((c) => c.tags.includes("front-to-back"));
        if (tagged.length === 0) continue;
        anyCase = true;
        const own = parseCliArgs(rest);
        if (!rest.some((a) => /^--concurrency(=|$)/.test(a))) {
          own.concurrency = FRONT_TO_BACK_CONCURRENCY;
        }
        unavailable = "";
        const c = await runCli([], {
          ...own,
          harness,
          plugin,
          tags: ["front-to-back"],
          pluginDirs,
          pluginsBase: exported.dir,
          resultsDir: own.resultsDir ??
            join(root, "plugins", plugin, "evals", "results"),
        });
        if (unavailable) {
          skipped = unavailable || "it could not run";
          break;
        }
        if (c === 0) continue;
        const failed = failedCases;
        if (failed.length === 0) {
          code = c;
          continue;
        }
        console.log(
          `front-to-back: rerunning ${
            failed.join(", ")
          } ${RERUNS} times on ${harness}; each must pass both`,
        );
        unavailable = "";
        const again = await runCli([], {
          ...own,
          harness,
          plugin,
          cases: failed,
          tags: ["front-to-back"],
          runs: RERUNS,
          pluginDirs,
          pluginsBase: exported.dir,
          resultsDir: own.resultsDir ??
            join(root, "plugins", plugin, "evals", "results"),
        });
        if (again !== 0 || unavailable) {
          code = again || 1;
          continue;
        }
        for (const name of failed) {
          flaky.push(`${name} failed 1 of ${RERUNS + 1} runs on ${harness}`);
        }
      }
      if (!anyCase) break;
      if (skipped) {
        console.log(`front-to-back: skipped ${harness}: ${skipped}`);
        continue;
      }
      ran++;
    }
    if (!anyCase) {
      console.log("front-to-back: no case is tagged front-to-back.");
      return 1;
    }
    if (ran === 0) {
      console.log(
        `front-to-back: failed on ${
          exported.commit.slice(0, 12)
        }: no harness could run (${harnesses.join(", ")}).`,
      );
      return 1;
    }
    if (code !== 0) {
      console.log(`front-to-back: failed on ${exported.commit.slice(0, 12)}.`);
      return code;
    }
    for (const f of flaky) console.log(`front-to-back: flaky: ${f}`);
    writeRecord(root, exported.tree, exported.commit);
    console.log(
      `front-to-back: passed on ${
        exported.commit.slice(0, 12)
      }; a push of its plugins goes through.`,
    );
    return 0;
  } finally {
    rmSync(dirname(exported.dir), { recursive: true, force: true });
  }
}

export async function runCli(
  argv: string[],
  given?: CliOptions,
): Promise<number> {
  failedCases = [];
  let options: CliOptions;
  try {
    options = given ?? parseCliArgs(argv);
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
    return 2;
  }

  if (options.help) {
    printUsage();
    return 0;
  }
  if (options.frontToBack) return await runFrontToBack(argv);

  let adapter: HarnessAdapter;
  let judge: JudgeAdapter;
  try {
    adapter = getAdapter(options.harness);
    judge = resolveJudge(options, adapter);
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
    return 2;
  }

  const pluginsBase = resolve(
    options.pluginsBase || process.env.MO_EVAL_PLUGINS_DIR ||
      join(root, "plugins"),
  );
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

  try {
    adapter.checkPluginCompatibility?.(pluginDir, options.plugin);
  } catch (e) {
    console.error(`scripts/eval: ${(e as Error).message}`);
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
    // A case with variants measures two arms against each other, so a run
    // that picks no case or tag leaves it to --ablation variant.
    if (
      c.variants !== undefined && options.ablation !== "variant" &&
      caseFilter.size === 0 && tagFilter.size === 0
    ) {
      return false;
    }
    return true;
  });

  if (matched.length === 0) {
    console.error("scripts/eval: no eval cases matched.");
    return 2;
  }

  if (options.ablation === "variant") {
    const plain = matched.find((c) => c.variants === undefined);
    if (plain) {
      console.error(
        `scripts/eval: case '${plain.name}' has no context.variants for --ablation variant to compare.`,
      );
      return 2;
    }
  }

  const tracker = new ProcessTracker(options.keepTemp);
  tracker.installSignals();
  const semaphore = new Semaphore(options.judgeConcurrency);

  const needsJudge = matched.some((c) =>
    c.graders.some((g) => g.type === "llm")
  );
  if (needsJudge) {
    const preflight = await preflightJudge(judge, tracker);
    if (!preflight.ok) {
      console.error(
        `scripts/eval: judge preflight failed: ${preflight.reason}`,
      );
      unavailable = `its judge failed: ${preflight.reason}`;
      return 1;
    }
  }

  const timestamp = new Date().toISOString();
  const resultsBase = options.resultsDir
    ? resolve(options.resultsDir)
    : join(pluginDir, "evals", "results");
  const outDir = makeTimestampDir(resultsBase, timestamp);

  let aborted: { case: string; reason: string } | undefined;

  const runArm = async (
    evalCase: EvalCase,
    label: string,
    mode: PluginMode,
    variant?: string,
  ): Promise<RunReport[]> => {
    const reports: RunReport[] = [];
    for (let r = 1; r <= options.runs && !aborted; r++) {
      console.log(`[${evalCase.name}] ${label}run ${r}/${options.runs}`);
      const report = await runSingleCase(
        evalCase,
        r,
        pluginDir,
        options.plugin,
        mode,
        adapter,
        judge,
        semaphore,
        options,
        tracker,
        outDir,
        label.trim(),
        variant,
      );
      printRunDetails(report);
      reports.push(report);
      if (report.startupFailure) {
        aborted = { case: evalCase.name, reason: report.failure ?? "" };
        console.log(
          `[${evalCase.name}] harness failed to start; skipping the remaining cases`,
        );
      }
    }
    console.log(formatOutcomes(evalCase.name, label, reports));
    return reports;
  };

  const unrunArm = {
    passed: false,
    pass_rate: 0,
    outcomes: outcomeCounts([]),
    mean_score: 0,
    missed_rate: null as number | null,
    mean_duration_ms: 0,
    mean_tool_calls: 0,
    runs: [],
  };

  // The two arms an ablation compares: the baseline first, then the arm whose
  // pass decides the exit code. A plain run has none.
  type ArmSpec = { key: string; mode: PluginMode; variant?: string };
  const armsFor = (c: EvalCase): [ArmSpec, ArmSpec] | undefined => {
    if (options.ablation === "plugin") {
      return [
        { key: "baseline", mode: "disabled", variant: c.variants?.[0] },
        { key: "plugin", mode: "working-tree", variant: c.variants?.[0] },
      ];
    }
    if (options.ablation === "variant") {
      const [a, b] = c.variants!;
      return [
        { key: a!, mode: "working-tree", variant: a },
        { key: b!, mode: "working-tree", variant: b },
      ];
    }
    return undefined;
  };
  // Plugin ablation keeps its arms at the top of a case summary; variant
  // ablation nests them under variants, since the case names them.
  const armFields = (arms: Record<string, unknown>) =>
    options.ablation === "variant" ? { variants: arms } : arms;
  const armOut = (arm: ReturnType<typeof summarizeArm>) => ({
    passed: arm.passed,
    pass_rate: arm.pass_rate,
    outcomes: arm.outcomes,
    mean_score: arm.mean_score,
    missed_rate: arm.missed_rate,
    mean_duration_ms: arm.mean_duration_ms,
    mean_tool_calls: arm.mean_tool_calls,
    runs: arm.runs,
  });

  const caseSummaries: Array<
    Record<string, unknown> & { passed: boolean; mean_score: number }
  > = [];
  let allPassed = true;
  // Cases run up to options.concurrency at a time. Each case's lines print
  // together when it ends, and its summary keeps its place in the list.
  const runCase = async (evalCase: EvalCase, i: number): Promise<void> => {
    const settle = (s: (typeof caseSummaries)[number]) => {
      caseSummaries[i] = s;
    };
    const specs = armsFor(evalCase);
    if (aborted) {
      allPassed = false;
      settle({
        name: evalCase.name,
        group: evalCase.group,
        unrun: true,
        passed: false,
        pass_rate: 0,
        outcomes: outcomeCounts([]),
        mean_score: 0,
        ...(specs
          ? {
            delta: 0,
            duration_delta_ms: 0,
            tool_calls_delta: 0,
            ...armFields(
              Object.fromEntries(specs.map((s) => [s.key, unrunArm])),
            ),
          }
          : {}),
        runs: [],
      });
      return;
    }
    if (specs) {
      const [first, second] = specs;
      const firstReports = await runArm(
        evalCase,
        `${first.key} `,
        first.mode,
        first.variant,
      );
      if (firstReports.some((r) => r.infraFailure)) allPassed = false;
      const firstArm = summarizeArm(firstReports);
      if (aborted) {
        allPassed = false;
        settle({
          name: evalCase.name,
          group: evalCase.group,
          unrun: true,
          passed: false,
          pass_rate: 0,
          outcomes: outcomeCounts([]),
          mean_score: 0,
          delta: 0,
          duration_delta_ms: 0,
          tool_calls_delta: 0,
          ...armFields({
            [first.key]: armOut(firstArm),
            [second.key]: unrunArm,
          }),
          runs: [],
        });
        return;
      }
      const secondReports = await runArm(
        evalCase,
        `${second.key} `,
        second.mode,
        second.variant,
      );
      const secondArm = summarizeArm(secondReports);
      if (aborted) {
        allPassed = false;
        settle({
          name: evalCase.name,
          group: evalCase.group,
          unrun: true,
          passed: false,
          pass_rate: 0,
          outcomes: outcomeCounts([]),
          mean_score: 0,
          delta: 0,
          duration_delta_ms: 0,
          tool_calls_delta: 0,
          ...armFields({
            [first.key]: armOut(firstArm),
            [second.key]: armOut(secondArm),
          }),
          runs: [],
        });
        return;
      }
      if (!secondArm.passed) allPassed = false;
      const delta = secondArm.mean_score - firstArm.mean_score;
      const durationDeltaMs = secondArm.mean_duration_ms -
        firstArm.mean_duration_ms;
      const toolCallsDelta = secondArm.mean_tool_calls -
        firstArm.mean_tool_calls;
      console.log(
        `[${evalCase.name}] ${first.key}: ${
          firstArm.mean_score.toFixed(2)
        } (${firstArm.passedCount}/${options.runs}) | ${second.key}: ${
          secondArm.mean_score.toFixed(2)
        } (${secondArm.passedCount}/${options.runs}) | delta: ${
          formatDelta(delta)
        }`,
      );
      console.log(
        `[${evalCase.name}] missed: ${formatMissed(firstArm.missed_rate)} -> ${
          formatMissed(secondArm.missed_rate)
        } | duration: ${(firstArm.mean_duration_ms / 1000).toFixed(1)}s -> ${
          (secondArm.mean_duration_ms / 1000).toFixed(1)
        }s (${formatSigned(durationDeltaMs / 1000, 1)}s) | tools: ${
          firstArm.mean_tool_calls.toFixed(1)
        } -> ${secondArm.mean_tool_calls.toFixed(1)} (${
          formatSigned(toolCallsDelta, 1)
        })`,
      );
      settle({
        name: evalCase.name,
        group: evalCase.group,
        passed: secondArm.passed,
        pass_rate: secondArm.pass_rate,
        outcomes: secondArm.outcomes,
        mean_score: secondArm.mean_score,
        delta,
        duration_delta_ms: durationDeltaMs,
        tool_calls_delta: toolCallsDelta,
        ...armFields({
          [first.key]: armOut(firstArm),
          [second.key]: armOut(secondArm),
        }),
        runs: secondArm.runs,
      });
    } else {
      const reports = await runArm(
        evalCase,
        "",
        "working-tree",
        evalCase.variants?.[0],
      );
      const arm = summarizeArm(reports);
      if (!arm.passed) allPassed = false;
      if (
        !arm.passed && arm.outcomes.failed > 0 &&
        arm.outcomes.inconclusive === 0
      ) failedCases.push(evalCase.name);
      settle({
        name: evalCase.name,
        group: evalCase.group,
        passed: arm.passed,
        pass_rate: arm.pass_rate,
        outcomes: arm.outcomes,
        mean_score: arm.mean_score,
        runs: arm.runs,
      });
    }
  };
  await eachAtMost(
    matched,
    options.concurrency,
    (c, i) =>
      options.concurrency > 1 ? buffered(() => runCase(c, i)) : runCase(c, i),
  );

  const outFile = join(outDir, "aggregate-result.json");
  const totalCases = caseSummaries.length;
  const passedCases = caseSummaries.filter((c) => c.passed).length;
  const pluginMean = totalCases > 0
    ? caseSummaries.reduce((s, c) => s + c.mean_score, 0) / totalCases
    : 0;
  type ArmSummary = {
    passed: boolean;
    mean_score: number;
    missed_rate: number | null;
    mean_duration_ms: number;
    mean_tool_calls: number;
  };
  const tallyArms = (
    entries: Array<{ unrun: boolean; arm: ArmSummary }>,
  ) => {
    const ran = entries.filter((e) => !e.unrun);
    const missed = ran.map((e) => e.arm.missed_rate).filter((m): m is number =>
      m !== null
    );
    const passed = entries.filter((e) => e.arm.passed).length;
    return {
      passed_cases: passed,
      pass_rate: totalCases > 0 ? passed / totalCases : 0,
      mean_score: totalCases > 0
        ? entries.reduce((s, e) => s + e.arm.mean_score, 0) / totalCases
        : 0,
      missed_rate: missed.length > 0
        ? missed.reduce((s, m) => s + m, 0) / missed.length
        : null,
      mean_duration_ms: ran.length > 0
        ? ran.reduce((s, e) => s + e.arm.mean_duration_ms, 0) / ran.length
        : 0,
      mean_tool_calls: ran.length > 0
        ? ran.reduce((s, e) => s + e.arm.mean_tool_calls, 0) / ran.length
        : 0,
    };
  };
  let ablationSummary: Record<string, unknown> = {};
  if (options.ablation === "plugin") {
    const pick = (key: "baseline" | "plugin") =>
      caseSummaries.map((c) => ({
        unrun: Boolean(c.unrun),
        arm: (c as unknown as Record<string, ArmSummary>)[key]!,
      }));
    const baseline = tallyArms(pick("baseline"));
    const plugin = tallyArms(pick("plugin"));
    const suiteDelta = pluginMean - baseline.mean_score;
    console.log(
      `Ablation: baseline: ${baseline.mean_score.toFixed(2)} | plugin: ${
        pluginMean.toFixed(2)
      } | delta: ${formatDelta(suiteDelta)}`,
    );
    ablationSummary = {
      baseline,
      plugin: {
        ...plugin,
        passed_cases: passedCases,
        pass_rate: totalCases > 0 ? passedCases / totalCases : 0,
        mean_score: pluginMean,
      },
      delta: suiteDelta,
    };
  }
  if (options.ablation === "variant") {
    // Each case names its own two variants, so the suite compares by place:
    // every case's first variant against its second.
    const at = (i: number) =>
      caseSummaries.map((c) => ({
        unrun: Boolean(c.unrun),
        arm: Object.values(
          (c as unknown as { variants: Record<string, ArmSummary> }).variants,
        )[i]!,
      }));
    const first = tallyArms(at(0));
    const second = tallyArms(at(1));
    const suiteDelta = second.mean_score - first.mean_score;
    console.log(
      `Ablation: first variants: ${
        first.mean_score.toFixed(2)
      } | second variants: ${second.mean_score.toFixed(2)} | delta: ${
        formatDelta(suiteDelta)
      }`,
    );
    ablationSummary = {
      variants: { first, second },
      delta: suiteDelta,
    };
  }
  const aggregate = {
    schema_version: "2",
    timestamp,
    plugin: options.plugin,
    harness: adapter.name,
    model: options.model ?? null,
    runs_per_case: options.runs,
    judge: {
      mode: judge.mode,
      model: judge.model ?? null,
      command: judge.command ?? null,
      concurrency: options.judgeConcurrency,
    },
    ablation: options.ablation,
    aborted: aborted ?? null,
    summary: {
      total_cases: totalCases,
      passed_cases: passedCases,
      pass_rate: totalCases > 0 ? passedCases / totalCases : 0,
      mean_score: pluginMean,
      ...ablationSummary,
    },
    cases: caseSummaries,
  };
  writeFileSync(outFile, JSON.stringify(aggregate, null, 2) + "\n");
  console.log(`Results: ${outFile}`);

  if (aborted) {
    unavailable = `it failed to start: ${aborted.reason}`;
    return 1;
  }
  return allPassed ? 0 : 1;
}
