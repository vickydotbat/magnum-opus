// Harness-agnostic LLM judge interface, bounded concurrency, and 3-vote aggregation.
import process from "node:process";
import type { HarnessAdapter, JudgeVote } from "./adapter.ts";
import { type ProcessTracker, spawnManaged } from "./process.ts";

export type JudgeRequest = {
  prompt: string;
  timeoutSeconds: number;
  tracker: ProcessTracker;
};

export type JudgeAdapter = {
  readonly mode: "harness" | "cmd";
  readonly model?: string;
  readonly command?: string;
  vote(req: JudgeRequest): Promise<JudgeVote>;
};

export class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(
        `concurrency limit must be a positive integer, got ${max}`,
      );
    }
    this.available = max;
  }

  private acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available++;
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

export function parseJudgeVerdict(raw: unknown): JudgeVote {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "error", reason: "judge verdict must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pass !== "boolean") {
    return {
      status: "error",
      reason: "judge verdict 'pass' must be a boolean",
    };
  }
  if (typeof obj.reason !== "string" || obj.reason.trim() === "") {
    return {
      status: "error",
      reason: "judge verdict 'reason' must be a non-empty string",
    };
  }
  return {
    status: obj.pass ? "pass" : "fail",
    reason: obj.reason.trim(),
  };
}

export function createHarnessJudgeAdapter(
  adapter: HarnessAdapter,
  model?: string,
): JudgeAdapter {
  return {
    mode: "harness",
    model,
    vote(req: JudgeRequest): Promise<JudgeVote> {
      return adapter.runJudgeVote({
        prompt: req.prompt,
        model,
        timeoutSeconds: req.timeoutSeconds,
        tracker: req.tracker,
      });
    },
  };
}

const PREFLIGHT_PROMPT =
  'Preflight check: reply with JSON {"pass": true, "reason": "ready"}.';

export async function preflightJudge(
  judge: JudgeAdapter,
  tracker: ProcessTracker,
  timeoutSeconds = 30,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const vote = await judge.vote({
    prompt: PREFLIGHT_PROMPT,
    timeoutSeconds,
    tracker,
  });
  if (vote.status === "error") {
    return { ok: false, reason: vote.reason };
  }
  return { ok: true };
}

export function createCommandJudgeAdapter(command: string): JudgeAdapter {
  return {
    mode: "cmd",
    command,
    async vote(req: JudgeRequest): Promise<JudgeVote> {
      const scratchDir = req.tracker.createTempDir("mo-judge.");
      try {
        let res;
        try {
          res = await spawnManaged("sh", ["-c", command], {
            cwd: scratchDir,
            env: {
              ...process.env,
              DISPLAY: "",
              WAYLAND_DISPLAY: "",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_CONFIG_NOSYSTEM: "1",
            },
            stdinData: req.prompt,
            timeoutMs: req.timeoutSeconds * 1000,
            tracker: req.tracker,
          });
        } catch (e) {
          return {
            status: "error",
            reason: `judge command spawn failed: ${(e as Error).message}`,
          };
        }
        if (res.timedOut) {
          return {
            status: "error",
            reason: `judge command timed out after ${req.timeoutSeconds}s`,
          };
        }
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout).trim() ||
            `exit ${res.exitCode}`;
          return {
            status: "error",
            reason: `judge command failed: ${detail}`,
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.stdout.trim());
        } catch {
          return {
            status: "error",
            reason: "judge command output is not valid JSON",
          };
        }
        return parseJudgeVerdict(parsed);
      } finally {
        req.tracker.releaseTempDir(scratchDir);
      }
    },
  };
}

export async function runThreeVotes(
  judge: JudgeAdapter,
  req: JudgeRequest,
  semaphore: Semaphore,
): Promise<{ passed: boolean; votes: JudgeVote[]; reason: string }> {
  const votes = await Promise.all(
    [0, 1, 2].map(() => semaphore.run(() => judge.vote(req))),
  );
  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  for (const v of votes) {
    if (v.status === "pass") passCount++;
    else if (v.status === "fail") failCount++;
    else errorCount++;
  }
  const passed = passCount >= 2;
  const sample = votes.find((v) => v.status === (passed ? "pass" : "fail")) ??
    votes.find((v) => v.status === "error") ??
    votes[0];
  const detail = sample?.reason ?? "no votes";
  const reason =
    `${passCount}/3 pass (${failCount} fail, ${errorCount} error): ${detail}`;
  return { passed, votes, reason };
}
