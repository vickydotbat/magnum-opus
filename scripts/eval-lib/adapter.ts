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
    evalCase: Pick<EvalCase, "disallowedCapabilities">,
  ): string[];
  wasSkillActivated(
    result: AgentRunResult,
    pluginName: string,
    skill: string,
  ): boolean;
};

const HOOK_REFUSAL_PREFIX =
  /^(?:tool call denied by pre-tool hook:|hook denied:)/i;

/**
 * Returns allowed tool names that were denied without a later same-capability
 * recovery or an explicit plugin pre-tool hook refusal.
 */
export function findDeniedAllowedTools(
  result: AgentRunResult,
  evalCase: Pick<EvalCase, "disallowedCapabilities">,
  capTools: Record<Capability, readonly string[]>,
): string[] {
  const disallowed = new Set<string>();
  for (const cap of evalCase.disallowedCapabilities) {
    for (const tool of capTools[cap]) disallowed.add(tool);
    if (cap === "subagent") disallowed.add("subagent");
  }
  const capForTool = (name: string): Capability | undefined =>
    (Object.keys(capTools) as Capability[]).find((c) =>
      capTools[c].includes(name)
    );
  const denied: string[] = [];
  for (let i = 0; i < result.executedTools.length; i++) {
    const t = result.executedTools[i];
    if (!t || !t.denied || disallowed.has(t.name)) continue;
    // A timer the agent sets while it waits on a subagent is no capability.
    if (t.name === "schedule") continue;
    if (t.detail && HOOK_REFUSAL_PREFIX.test(t.detail)) continue;
    const cap = capForTool(t.name);
    if (cap) {
      const tools = capTools[cap];
      const laterRecovered = result.executedTools.slice(i + 1).some(
        (later) =>
          tools.includes(later.name) && later.succeeded && !later.denied,
      );
      if (laterRecovered) continue;
    }
    denied.push(t.name);
  }
  return denied;
}
