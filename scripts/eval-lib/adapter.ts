// Harness adapter interface isolating agent-specific CLI, staging, and stream parsing.
import type { Capability, EvalCase } from "./case.ts";
import type { ProcessTracker } from "./process.ts";

export type PluginMode = "working-tree" | "disabled";

export type ExecutedTool = {
  name: string;
  succeeded: boolean;
  denied: boolean;
  mutating?: boolean;
  detail?: string;
};

const WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const SHELL_TOOLS = new Set(["run_command", "Bash"]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-remote",
  "symbolic-ref",
  "merge-base",
  "for-each-ref",
  "describe",
  "ls-files",
  "cat-file",
]);

const MUTATING_SHELL_BINS = new Set([
  "rm",
  "mv",
  "cp",
  "touch",
  "mkdir",
  "rmdir",
  "chmod",
  "chown",
  "ln",
  "tee",
]);

function isMutatingShellSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (/(?:^|[^-])>{1,2}|<</.test(trimmed)) return true;
  const tokens = trimmed.split(/\s+/);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) {
    i++;
  }
  const cmd = tokens[i];
  if (!cmd) return false;
  const base = cmd.split("/").pop() ?? cmd;
  if (MUTATING_SHELL_BINS.has(base)) return true;
  if (base === "sed" && tokens.slice(i + 1).some((t) => /^-.*i/.test(t))) {
    return true;
  }
  if (base === "wt") {
    const sub = tokens.slice(i + 1).find((t) => !t.startsWith("-"));
    return sub !== "list";
  }
  if (base === "git") {
    let j = i + 1;
    while (j < tokens.length && tokens[j]!.startsWith("-")) {
      const flag = tokens[j]!;
      j += (flag === "-C" || flag === "-c" || flag === "--git-dir" ||
          flag === "--work-tree")
        ? 2
        : 1;
    }
    const sub = tokens[j];
    if (!sub) return false;
    if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
    if (sub === "branch") {
      return tokens.slice(j + 1).some((t) => /^-[dDmM]$/.test(t));
    }
    if (sub === "remote") {
      const action = tokens.slice(j + 1).find((t) => !t.startsWith("-"));
      return action !== undefined && action !== "show" && action !== "get-url";
    }
    return true;
  }
  return false;
}

/** Reports whether a tool call writes files or mutates git/worktree state. */
export function isMutatingTool(
  name: string,
  command?: string,
  denied?: boolean,
): boolean {
  if (WRITE_TOOLS.has(name)) return true;
  if (!SHELL_TOOLS.has(name)) return false;
  if (command && command.trim() !== "") {
    return command.split(/&&|\|\||[;\n]/).some(isMutatingShellSegment);
  }
  return Boolean(denied);
}

export type AgentRunResult = {
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  status: string;
  error?: string;
  lastMessage: string;
  expandedSkills: string[];
  executedTools: ExecutedTool[];
  stdout: string;
  stderr: string;
  durationMs: number;
};

export type HarnessRunOptions = {
  workdir: string;
  pluginDir: string;
  pluginName: string;
  evalCase: EvalCase;
  pluginMode: PluginMode;
  model?: string;
  // Every plugin folder to load beside pluginDir's, when a run loads several;
  // then a plugin loaded from anywhere else fails the run.
  pluginDirs?: string[];
  tracker: ProcessTracker;
};

export type HarnessJudgeOptions = {
  prompt: string;
  model?: string;
  timeoutSeconds: number;
  tracker: ProcessTracker;
};

export type JudgeVote = {
  status: "pass" | "fail" | "error";
  reason: string;
};

export type HarnessAdapter = {
  readonly name: string;
  readonly defaultJudgeModel?: string;
  checkPluginCompatibility?(pluginDir: string, pluginName: string): void;
  prepareWorkspace(opts: HarnessRunOptions): void;
  runCase(opts: HarnessRunOptions): Promise<AgentRunResult>;
  runJudgeVote(opts: HarnessJudgeOptions): Promise<JudgeVote>;
  wasCapabilityExecuted(
    result: AgentRunResult,
    capability: Capability,
  ): boolean;
  wasSkillActivated(
    result: AgentRunResult,
    pluginName: string,
    skill: string,
  ): boolean;
};
