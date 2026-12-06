// Harness adapter interface isolating agent-specific CLI, staging, and stream parsing.
import type { Capability, EvalCase } from "./case.ts";
import type { ProcessTracker } from "./process.ts";

export type PluginMode = "working-tree" | "disabled";

export type ExecutedTool = {
  name: string;
  succeeded: boolean;
  denied: boolean;
  detail?: string;
};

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
  deniedAllowedTools?(
    result: AgentRunResult,
    evalCase: EvalCase,
  ): string[];
  wasSkillActivated(
    result: AgentRunResult,
    pluginName: string,
    skill: string,
  ): boolean;
};
