// Antigravity (agy) harness adapter: stages plugins under .agents/plugins,
// parses stream-json events, and maps capabilities to agy tool names.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  type AgentRunResult,
  type ExecutedTool,
  findDeniedAllowedTools,
  type HarnessAdapter,
  type HarnessJudgeOptions,
  type HarnessRunOptions,
  type JudgeVote,
  type PluginMode,
} from "./adapter.ts";
import type { Capability, EvalCase } from "./case.ts";
import { parseJudgeVerdict } from "./judge.ts";
import { isolatedGitEnv, spawnManaged } from "./process.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runTsPath = join(repoRoot, "plugins", "magnum-opus", "lib", "run-ts");
const denyHookPath = join(repoRoot, "scripts", "eval-lib", "agy-deny-hook.ts");

const JUDGE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    pass: { type: "boolean" },
    reason: { type: "string", minLength: 1 },
  },
  required: ["pass", "reason"],
  additionalProperties: false,
});

function parseAgyJudgeResult(stdout: string): JudgeVote {
  let lastResult: Record<string, unknown> | undefined;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line) as Record<string, unknown>;
      if (
        evt.event === "result" &&
        typeof evt.result === "object" &&
        evt.result !== null
      ) {
        lastResult = evt.result as Record<string, unknown>;
      }
    } catch {
      // Skip non-JSON or malformed diagnostic lines before checking the result event.
    }
  }
  if (!lastResult) {
    return { status: "error", reason: "agy judge output missing result event" };
  }
  if (lastResult.status === "ERROR") {
    const errMsg = typeof lastResult.error === "string"
      ? lastResult.error
      : "unknown error";
    return { status: "error", reason: `agy judge error: ${errMsg}` };
  }
  if (lastResult.structured_output !== undefined) {
    return parseJudgeVerdict(lastResult.structured_output);
  }
  if (typeof lastResult.response === "string" && lastResult.response.trim()) {
    try {
      return parseJudgeVerdict(JSON.parse(lastResult.response));
    } catch {
      return {
        status: "error",
        reason: "agy judge response is not valid JSON verdict",
      };
    }
  }
  return {
    status: "error",
    reason: "agy judge result missing structured_output",
  };
}

const CAPABILITY_TOOLS: Record<Capability, readonly string[]> = {
  read: ["read_file", "view_file", "list_dir", "find_by_name", "grep_search"],
  write: [
    "write_file",
    "write_to_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "sed_file",
  ],
  shell: ["run_command", "manage_task", "send_command_input", "command_status"],
  skill: ["skill"],
  subagent: [
    "invoke_subagent",
    "define_subagent",
    "manage_subagents",
    "send_message",
    "swarm",
  ],
};

function copyPluginTree(srcDir: string, dstDir: string, top = true): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    if (top && entry.name === "evals") continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyPluginTree(src, dst, false);
    } else if (entry.isFile()) {
      copyFileSync(src, dst);
      const mode = statSync(src).mode & 0o777;
      chmodSync(dst, mode);
    }
  }
}

function addGitExclude(workdir: string, pattern: string): void {
  const infoDir = join(workdir, ".git", "info");
  if (!existsSync(infoDir)) return;
  const excludeFile = join(infoDir, "exclude");
  const cur = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
  const lines = cur.split("\n").map((l) => l.trim());
  if (lines.includes(pattern)) return;
  const prefix = cur.length > 0 && !cur.endsWith("\n") ? "\n" : "";
  writeFileSync(excludeFile, `${cur}${prefix}${pattern}\n`);
}

type StreamState = {
  expandedSkills: string[];
  executedTools: ExecutedTool[];
  lastMessage: string;
  status: string;
  error?: string;
};

export function parseAgyStream(stdout: string): StreamState {
  const expandedSkills: string[] = [];
  const stepText = new Map<number, string>();
  const steps = new Map<
    number,
    {
      stepType: string;
      toolName?: string;
      state: string;
      toolError?: string;
      subagentIds: string[];
      path?: string;
    }
  >();

  let resultStatus = "";
  let resultResponse = "";
  let resultError: string | undefined;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (
      evt.event === "init" && typeof evt.init === "object" && evt.init !== null
    ) {
      const init = evt.init as Record<string, unknown>;
      if (Array.isArray(init.expanded_commands)) {
        for (const cmd of init.expanded_commands) {
          if (
            typeof cmd === "object" && cmd !== null &&
            typeof (cmd as Record<string, unknown>).name === "string"
          ) {
            expandedSkills.push(String((cmd as Record<string, unknown>).name));
          }
        }
      }
      continue;
    }

    if (
      evt.event === "step_update" &&
      typeof evt.step_update === "object" &&
      evt.step_update !== null
    ) {
      const su = evt.step_update as Record<string, unknown>;
      const idx = typeof su.step_index === "number" ? su.step_index : -1;
      const stepType = typeof su.step_type === "string" ? su.step_type : "";
      const state = typeof su.state === "string" ? su.state : "";

      if (stepType === "agent_response" && typeof su.text_delta === "string") {
        stepText.set(idx, (stepText.get(idx) ?? "") + su.text_delta);
      }

      if (stepType === "tool" || stepType === "subagent") {
        const toolInfo =
          typeof su.tool_info === "object" && su.tool_info !== null
            ? (su.tool_info as Record<string, unknown>)
            : undefined;
        const toolErr = toolInfo && typeof toolInfo.error === "object" &&
            toolInfo.error !== null
          ? String(
            (toolInfo.error as Record<string, unknown>).message ??
              "tool error",
          )
          : undefined;
        const subInfo =
          typeof su.subagent_info === "object" && su.subagent_info !== null
            ? (su.subagent_info as Record<string, unknown>)
            : undefined;
        const subagentIds: string[] = [];
        if (subInfo && Array.isArray(subInfo.subagents)) {
          for (const sub of subInfo.subagents) {
            if (
              typeof sub === "object" && sub !== null &&
              typeof (sub as Record<string, unknown>).conversation_id ===
                "string" &&
              ((sub as Record<string, unknown>).conversation_id as string)
                  .length > 0
            ) {
              subagentIds.push(
                String((sub as Record<string, unknown>).conversation_id),
              );
            }
          }
        }
        const toolName = typeof su.tool_name === "string"
          ? su.tool_name
          : typeof toolInfo?.name === "string"
          ? toolInfo.name
          : undefined;
        const params = typeof toolInfo?.parameters === "object" &&
            toolInfo.parameters !== null
          ? (toolInfo.parameters as Record<string, unknown>)
          : {};
        const rawPath = params.Path ?? params.AbsolutePath ?? params.file_path;
        const prev = steps.get(idx);
        steps.set(idx, {
          path: typeof rawPath === "string" ? rawPath : prev?.path,
          stepType: stepType || prev?.stepType || "",
          toolName: toolName ?? prev?.toolName,
          state: state || prev?.state || "",
          toolError: toolErr ?? prev?.toolError,
          subagentIds: subagentIds.length > 0
            ? subagentIds
            : (prev?.subagentIds ?? []),
        });
      }
      continue;
    }

    if (
      evt.event === "result" &&
      typeof evt.result === "object" &&
      evt.result !== null
    ) {
      const res = evt.result as Record<string, unknown>;
      if (typeof res.status === "string") resultStatus = res.status;
      if (typeof res.response === "string") resultResponse = res.response;
      if (typeof res.error === "string") resultError = res.error;
    }
  }

  const executedTools: ExecutedTool[] = [];
  for (const [, step] of [...steps.entries()].sort((a, b) => a[0] - b[0])) {
    // agy starts a skill the model picks by reading its SKILL.md, with no
    // skill tool, so a read of one that succeeds counts as the skill started.
    const skillRead = step.path?.match(
      /(?:^|\/)(?:plugins\/([^/]+)\/)?skills\/([^/]+)\/SKILL\.md$/,
    );
    if (
      skillRead && step.state === "DONE" && step.toolError === undefined &&
      CAPABILITY_TOOLS.read.includes(step.toolName ?? "")
    ) {
      const name = skillRead[1]
        ? `${skillRead[1]}:${skillRead[2]}`
        : skillRead[2]!;
      if (!expandedSkills.includes(name)) expandedSkills.push(name);
      executedTools.push({ name: "skill", succeeded: true, denied: false });
    }
    const name = step.toolName ??
      (step.stepType === "subagent" ? "invoke_subagent" : "");
    if (!name) continue;
    if (step.stepType === "subagent") {
      const succeeded = step.state === "DONE" && step.subagentIds.length > 0;
      executedTools.push({
        name,
        succeeded,
        denied: step.state === "ERROR" || !succeeded,
        detail: succeeded
          ? `subagents=${step.subagentIds.join(",")}`
          : `state=${step.state || "unknown"}`,
      });
    } else {
      const denied = step.toolError !== undefined;
      const succeeded = step.state === "DONE" && !denied;
      executedTools.push({
        name,
        succeeded,
        denied,
        detail: step.toolError,
      });
    }
  }

  const nonEmptyResponses = [...stepText.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, txt]) => txt)
    .filter((txt) => txt.trim() !== "");
  const lastMessage = nonEmptyResponses.at(-1) ?? resultResponse;

  return {
    expandedSkills,
    executedTools,
    lastMessage,
    status: resultStatus || "UNKNOWN",
    error: resultError,
  };
}

export function renderAgyPrompt(
  pluginName: string,
  evalCase: EvalCase,
  mode: PluginMode,
): string {
  if (mode === "working-tree" && evalCase.skill) {
    return `/${pluginName}:${evalCase.skill} ${evalCase.promptBody}`;
  }
  return evalCase.promptBody;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export const agyAdapter: HarnessAdapter = {
  name: "agy",
  defaultJudgeModel: "gemini-4-hydrogen-low",

  checkPluginCompatibility(pluginDir: string, pluginName: string): void {
    if (
      existsSync(join(pluginDir, "hooks", "hooks.json")) &&
      !existsSync(join(pluginDir, "hooks.json"))
    ) {
      throw new Error(
        `plugin '${pluginName}' ships Claude-only hooks/hooks.json without an Antigravity root hooks.json; refusing to run on agy`,
      );
    }
  },

  prepareWorkspace(opts: HarnessRunOptions): void {
    addGitExclude(opts.workdir, ".agents/");
    const stagedDir = join(opts.workdir, ".agents", "plugins", opts.pluginName);
    if (opts.pluginMode === "working-tree") {
      copyPluginTree(opts.pluginDir, stagedDir);
      for (const d of opts.pluginDirs ?? []) {
        const name = basename(d);
        if (name === opts.pluginName) continue;
        copyPluginTree(d, join(opts.workdir, ".agents", "plugins", name));
      }
    } else {
      const manifestDir = join(stagedDir, ".antigravity-plugin");
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(
        join(manifestDir, "plugin.json"),
        JSON.stringify({ name: opts.pluginName }) + "\n",
      );
    }

    if (opts.evalCase.disallowedCapabilities.length > 0) {
      const denied = new Set<string>();
      for (const cap of opts.evalCase.disallowedCapabilities) {
        for (const tool of CAPABILITY_TOOLS[cap]) denied.add(tool);
        if (cap === "subagent") denied.add("subagent");
      }
      const denyList = [...denied].sort().join(",");
      const agentsDir = join(opts.workdir, ".agents");
      mkdirSync(agentsDir, { recursive: true });
      const hooksCfg = {
        "eval-disallowed-capabilities": {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: `${shellQuote(runTsPath)} --hook ${
                    shellQuote(denyHookPath)
                  } --deny ${shellQuote(denyList)}`,
                },
              ],
            },
          ],
        },
      };
      writeFileSync(
        join(agentsDir, "hooks.json"),
        JSON.stringify(hooksCfg, null, 2) + "\n",
      );
    }
  },

  async runCase(opts: HarnessRunOptions): Promise<AgentRunResult> {
    const prompt = renderAgyPrompt(
      opts.pluginName,
      opts.evalCase,
      opts.pluginMode,
    );
    const args = [
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--mode",
      "accept-edits",
      "--settings",
      JSON.stringify({
        trustedWorkspaces: [opts.workdir],
        enableTerminalSandbox: false,
        agentMode: "accept-edits",
      }),
      "--print-timeout",
      `${opts.evalCase.timeoutSeconds}s`,
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.pluginMode === "disabled") args.push("--disable-slash-commands");
    args.push(`--print=${prompt}`);

    const binDir = opts.evalCase.binDir;
    const res = await spawnManaged("agy", args, {
      cwd: opts.workdir,
      env: isolatedGitEnv({
        ...(binDir !== undefined
          ? {
            PATH: [join(opts.workdir, binDir), process.env.PATH ?? ""]
              .filter((p) => p !== "").join(delimiter),
          }
          : {}),
        DISPLAY: "",
        WAYLAND_DISPLAY: "",
      }),
      timeoutMs: opts.evalCase.timeoutSeconds * 1000,
      tracker: opts.tracker,
    });

    const parsed = parseAgyStream(res.stdout);
    return {
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      status: parsed.status,
      error: parsed.error,
      lastMessage: parsed.lastMessage,
      expandedSkills: parsed.expandedSkills,
      executedTools: parsed.executedTools,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
    };
  },

  async runJudgeVote(opts: HarnessJudgeOptions): Promise<JudgeVote> {
    const scratchDir = opts.tracker.createTempDir("mo-judge.");
    try {
      const args = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        ...(opts.model ? ["--model", opts.model] : []),
        "--json-schema",
        JUDGE_JSON_SCHEMA,
        "--dangerously-skip-permissions",
        "--sandbox",
        "--disable-slash-commands",
        "--print-timeout",
        `${opts.timeoutSeconds}s`,
      ];
      const stdinData = JSON.stringify({
        event: "user",
        message: { content: opts.prompt },
      }) + "\n";
      let res;
      try {
        res = await spawnManaged("agy", args, {
          cwd: scratchDir,
          env: isolatedGitEnv({
            DISPLAY: "",
            WAYLAND_DISPLAY: "",
          }),
          stdinData,
          timeoutMs: opts.timeoutSeconds * 1000,
          tracker: opts.tracker,
        });
      } catch (e) {
        return {
          status: "error",
          reason: `agy judge spawn failed: ${(e as Error).message}`,
        };
      }
      if (res.timedOut) {
        return {
          status: "error",
          reason: `agy judge timed out after ${opts.timeoutSeconds}s`,
        };
      }
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout).trim() ||
          `exit ${res.exitCode}`;
        return {
          status: "error",
          reason: `agy judge exited ${res.exitCode}: ${detail}`,
        };
      }
      return parseAgyJudgeResult(res.stdout);
    } finally {
      opts.tracker.releaseTempDir(scratchDir);
    }
  },

  wasCapabilityExecuted(
    result: AgentRunResult,
    capability: Capability,
  ): boolean {
    const tools = CAPABILITY_TOOLS[capability];
    return result.executedTools.some(
      (t) => tools.includes(t.name) && t.succeeded && !t.denied,
    );
  },

  deniedAllowedTools(
    result: AgentRunResult,
    evalCase: Pick<EvalCase, "disallowedCapabilities">,
  ): string[] {
    return findDeniedAllowedTools(result, evalCase, CAPABILITY_TOOLS);
  },

  wasSkillActivated(
    result: AgentRunResult,
    pluginName: string,
    skill: string,
  ): boolean {
    return result.expandedSkills.includes(`${pluginName}:${skill}`) ||
      result.expandedSkills.includes(skill);
  },
};
