// Claude Code (claude) harness adapter: loads the plugin with --plugin-dir,
// leaves out the person's settings, plugins and MCP servers, and reads the
// run from claude's stream-json output.
import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import {
  type AgentRunResult,
  type ExecutedTool,
  type HarnessAdapter,
  type HarnessJudgeOptions,
  type HarnessRunOptions,
  isMutatingTool,
  type JudgeVote,
} from "./adapter.ts";
import type { Capability, EvalCase } from "./case.ts";
import { CAPABILITIES } from "./case.ts";
import { parseJudgeVerdict } from "./judge.ts";
import { isolatedGitEnv, spawnManaged } from "./process.ts";

const CAPABILITY_TOOLS: Record<Capability, readonly string[]> = {
  read: ["Read", "Glob", "Grep"],
  write: ["Edit", "Write", "NotebookEdit"],
  shell: ["Bash"],
  skill: ["Skill"],
  subagent: ["Task", "Agent"],
};

const JUDGE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    pass: { type: "boolean" },
    reason: { type: "string", minLength: 1 },
  },
  required: ["pass", "reason"],
  additionalProperties: false,
});

// Settings and flags every claude run gets: no user settings, hooks, plugins
// or MCP servers, no saved session, and no memory written to the home folder.
function isolationArgs(): string[] {
  return [
    "--setting-sources",
    "project,local",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--settings",
    JSON.stringify({ autoMemoryEnabled: false }),
  ];
}

// A claude run started inside another Claude Code session would inherit its
// session; drop those variables so each run stands alone.
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = isolatedGitEnv({
    DISPLAY: "",
    WAYLAND_DISPLAY: "",
    ...extra,
  });
  for (const k of Object.keys(env)) {
    if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) delete env[k];
  }
  return env;
}

export function renderClaudePrompt(
  pluginName: string,
  evalCase: EvalCase,
  mode: "working-tree" | "disabled",
): string {
  if (mode === "working-tree" && evalCase.skill) {
    return `/${pluginName}:${evalCase.skill} ${evalCase.promptBody}`;
  }
  return evalCase.promptBody;
}

export type ClaudeStream = {
  pluginPaths: string[];
  expandedSkills: string[];
  executedTools: ExecutedTool[];
  lastMessage: string;
  status: string;
  error?: string;
};

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? v as Record<string, unknown>
    : undefined;
}

export function parseClaudeStream(
  stdout: string,
  allowedToolSet?: Set<string>,
): ClaudeStream {
  const pluginPaths: string[] = [];
  const expandedSkills: string[] = [];
  const calls = new Map<
    string,
    { name: string; skill?: string; command?: string }
  >();
  const results = new Map<string, { isError: boolean; detail?: string }>();
  // Tool calls a plugin's hook refused: the plugin steering the agent.
  const hookRefused = new Set<string>();
  let lastText = "";
  let result: Record<string, unknown> | undefined;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (evt.type === "system" && evt.subtype === "init") {
      if (Array.isArray(evt.plugins)) {
        for (const p of evt.plugins) {
          const path = asRecord(p)?.path;
          if (typeof path === "string") pluginPaths.push(path);
        }
      }
      continue;
    }
    if (Array.isArray(evt.tool_result_meta)) {
      for (const m of evt.tool_result_meta) {
        const meta = asRecord(m);
        if (
          typeof meta?.id === "string" &&
          asRecord(meta.permission_decision)?.source === "hook"
        ) hookRefused.add(meta.id);
      }
    }
    const message = asRecord(evt.message);
    if (evt.type === "user" && message) {
      const content = message.content;
      if (typeof content === "string") {
        const m = content.match(/<command-name>\/?([^<\s]+)<\/command-name>/);
        if (m?.[1]) expandedSkills.push(m[1]);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const b = asRecord(block);
        if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
          const detail = typeof b.content === "string"
            ? b.content
            : JSON.stringify(b.content ?? "");
          results.set(b.tool_use_id, {
            isError: b.is_error === true,
            detail: b.is_error === true ? detail.slice(0, 512) : undefined,
          });
        } else if (b?.type === "text" && typeof b.text === "string") {
          const m = b.text.match(/<command-name>\/?([^<\s]+)<\/command-name>/);
          if (m?.[1]) expandedSkills.push(m[1]);
        }
      }
      continue;
    }
    if (evt.type === "assistant" && message && Array.isArray(message.content)) {
      if (evt.parent_tool_use_id) continue;
      for (const block of message.content) {
        const b = asRecord(block);
        if (b?.type === "tool_use" && typeof b.id === "string") {
          const input = asRecord(b.input);
          const name = typeof b.name === "string" ? b.name : "";
          const skill = name === "Skill" && typeof input?.skill === "string"
            ? input.skill
            : undefined;
          const command = name === "Bash" && typeof input?.command === "string"
            ? input.command
            : undefined;
          calls.set(b.id, { name, skill, command });
        } else if (b?.type === "text" && typeof b.text === "string") {
          if (b.text.trim() !== "") lastText = b.text;
        }
      }
      continue;
    }
    if (evt.type === "result") result = evt;
  }

  const executedTools: ExecutedTool[] = [];
  for (const [id, call] of calls) {
    const res = results.get(id);
    const denied = res?.isError === true &&
      /permission|denied|not allowed/i.test(res.detail ?? "");
    const succeeded = res !== undefined && !res.isError;
    if (call.skill && succeeded) expandedSkills.push(call.skill);
    const mutating = isMutatingTool(call.name, call.command, denied);
    executedTools.push({
      name: call.name,
      succeeded,
      denied,
      ...(mutating ? { mutating } : {}),
      detail: res?.detail,
    });
  }

  let status = "UNKNOWN";
  let error: string | undefined;
  let lastMessage = lastText;
  if (result) {
    if (typeof result.result === "string" && result.result.trim() !== "") {
      lastMessage = result.result;
    }
    const denials = (Array.isArray(result.permission_denials)
      ? result.permission_denials
      : []).filter((d) => {
        if (hookRefused.has(String(asRecord(d)?.tool_use_id))) {
          return false;
        }
        if (!allowedToolSet) {
          return true;
        }
        const name = asRecord(d)?.tool_name;
        return typeof name === "string" && allowedToolSet.has(name);
      });
    if (result.is_error === true || result.subtype !== "success") {
      status = "ERROR";
      const why = [
        result.subtype,
        result.terminal_reason,
        result.api_error_status,
      ]
        .filter((x) =>
          x !== undefined && x !== null && x !== ""
        )
        .join(", ");
      error = `claude run ended with ${why || "an error"}`;
    } else if (denials.length > 0) {
      status = "ERROR";
      const names = denials.map((d) => String(asRecord(d)?.tool_name ?? "?"));
      error = `claude denied a tool the case allows: ${names.join(", ")}`;
    } else {
      status = "SUCCESS";
    }
  }
  return {
    pluginPaths,
    expandedSkills,
    executedTools,
    lastMessage,
    status,
    error,
  };
}

function allowedTools(evalCase: EvalCase): string[] {
  const out: string[] = [];
  for (const cap of CAPABILITIES) {
    if (evalCase.disallowedCapabilities.includes(cap)) continue;
    out.push(...CAPABILITY_TOOLS[cap]);
  }
  return out;
}

function deniedTools(evalCase: EvalCase): string[] {
  return evalCase.disallowedCapabilities.flatMap((
    c,
  ) => [...CAPABILITY_TOOLS[c]]);
}

function parseClaudeJudgeResult(stdout: string): JudgeVote {
  let result: Record<string, unknown> | undefined;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line) as Record<string, unknown>;
      if (evt.type === "result") result = evt;
    } catch {
      // Skip lines that are not JSON.
    }
  }
  if (!result) {
    return { status: "error", reason: "claude judge output missing result" };
  }
  if (result.is_error === true || result.subtype !== "success") {
    return {
      status: "error",
      reason: `claude judge error: ${String(result.subtype ?? "unknown")}`,
    };
  }
  if (result.structured_output !== undefined) {
    return parseJudgeVerdict(result.structured_output);
  }
  if (typeof result.result === "string") {
    try {
      return parseJudgeVerdict(JSON.parse(result.result));
    } catch {
      return { status: "error", reason: "claude judge reply is not JSON" };
    }
  }
  return { status: "error", reason: "claude judge result has no verdict" };
}

export const claudeAdapter: HarnessAdapter = {
  name: "claude",

  prepareWorkspace(): void {
    // claude loads the plugin from its folder with --plugin-dir; nothing to stage.
  },

  async runCase(opts: HarnessRunOptions): Promise<AgentRunResult> {
    const prompt = renderClaudePrompt(
      opts.pluginName,
      opts.evalCase,
      opts.pluginMode,
    );
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      ...isolationArgs(),
      "--max-turns",
      String(opts.evalCase.maxTurns),
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      allowedTools(opts.evalCase).join(","),
    ];
    const denied = deniedTools(opts.evalCase);
    if (denied.length > 0) args.push("--disallowedTools", denied.join(","));
    const dirs = opts.pluginDirs ?? [opts.pluginDir];
    if (opts.pluginMode === "working-tree") {
      for (const d of dirs) args.push("--plugin-dir", d);
    } else {
      args.push("--disable-slash-commands");
    }
    if (opts.model) args.push("--model", opts.model);

    const binDir = opts.evalCase.binDir;
    const res = await spawnManaged("claude", args, {
      cwd: opts.workdir,
      env: childEnv(
        binDir !== undefined
          ? {
            PATH: [join(opts.workdir, binDir), process.env.PATH ?? ""]
              .filter((p) => p !== "").join(delimiter),
          }
          : {},
      ),
      stdinData: JSON.stringify({
        type: "user",
        message: { role: "user", content: prompt },
      }) + "\n",
      timeoutMs: opts.evalCase.timeoutSeconds * 1000,
      tracker: opts.tracker,
    });

    const parsed = parseClaudeStream(
      res.stdout,
      new Set(allowedTools(opts.evalCase)),
    );
    let status = parsed.status;
    let error = parsed.error;
    const canonical = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    };
    const expectedPlugin = canonical(opts.pluginDir);
    const loaded = parsed.pluginPaths.map(canonical);
    // A built-in plugin reports a bare name, such as builtin, for its path:
    // only a folder can come from outside the branch.
    const outside = opts.pluginDirs
      ? parsed.pluginPaths.filter(isAbsolute).map(canonical).find((p) =>
        !dirs.some((d) => canonical(d) === p)
      )
      : undefined;
    if (
      opts.pluginMode === "working-tree" && status === "SUCCESS" &&
      !loaded.includes(expectedPlugin)
    ) {
      status = "ERROR";
      error = "claude did not load the plugin from the working tree";
    } else if (opts.pluginMode === "working-tree" && outside) {
      status = "ERROR";
      error = `claude loaded a plugin from outside the branch: ${outside}`;
    }
    return {
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      status,
      error,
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
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        ...isolationArgs(),
        "--tools",
        "",
        "--json-schema",
        JUDGE_JSON_SCHEMA,
        ...(opts.model ? ["--model", opts.model] : []),
      ];
      let res;
      try {
        res = await spawnManaged("claude", args, {
          cwd: scratchDir,
          env: childEnv(),
          stdinData: JSON.stringify({
            type: "user",
            message: { role: "user", content: opts.prompt },
          }) + "\n",
          timeoutMs: opts.timeoutSeconds * 1000,
          tracker: opts.tracker,
        });
      } catch (e) {
        return {
          status: "error",
          reason: `claude judge spawn failed: ${(e as Error).message}`,
        };
      }
      if (res.timedOut) {
        return {
          status: "error",
          reason: `claude judge timed out after ${opts.timeoutSeconds}s`,
        };
      }
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout).trim().slice(0, 512) ||
          `exit ${res.exitCode}`;
        return {
          status: "error",
          reason: `claude judge exited ${res.exitCode}: ${detail}`,
        };
      }
      return parseClaudeJudgeResult(res.stdout);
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

  wasSkillActivated(
    result: AgentRunResult,
    pluginName: string,
    skill: string,
  ): boolean {
    return result.expandedSkills.includes(`${pluginName}:${skill}`) ||
      result.expandedSkills.includes(skill);
  },
};
