// Managed process spawning with detached process-group termination and temp cleanup.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

export type SpawnResult = {
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
};

export function isolatedGitEnv(
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  for (
    const k of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ]
  ) {
    delete env[k];
  }
  const merged: Record<string, string | undefined> = {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_CONFIG_COUNT: "0",
    ...extra,
  };
  for (const k of Object.keys(merged)) {
    if (merged[k] === undefined) delete merged[k];
  }
  return merged as NodeJS.ProcessEnv;
}

const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(process.platform !== "win32" ? -pid : pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function unseal(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  chmodSync(path, st.mode | 0o700);
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) {
      unseal(join(path, name));
    }
  }
}

export function removeTempDir(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    unseal(dir);
  } catch {
    // Ignore errors while unsealing; rmSync below cleans up what remains.
  }
  rmSync(dir, { recursive: true, force: true });
}

export class ProcessTracker {
  readonly keepTemp: boolean;
  private readonly pids = new Set<number>();
  private readonly dirs = new Set<string>();
  private signalsInstalled = false;

  constructor(keepTemp: boolean) {
    this.keepTemp = keepTemp;
  }

  installSignals(): void {
    if (this.signalsInstalled) return;
    this.signalsInstalled = true;
    for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      process.on(sig, () => {
        this.cleanupAll();
        const num = constants.signals[sig] ?? 15;
        process.exit(128 + num);
      });
    }
  }

  createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    this.dirs.add(dir);
    return dir;
  }

  releaseTempDir(dir: string): void {
    if (this.keepTemp) {
      this.dirs.delete(dir);
      return;
    }
    try {
      removeTempDir(dir);
    } finally {
      this.dirs.delete(dir);
    }
  }

  trackPid(pid: number): void {
    if (pid > 0) this.pids.add(pid);
  }

  untrackPid(pid: number): void {
    this.pids.delete(pid);
  }

  cleanupAll(): void {
    const pids = [...this.pids];
    for (const pid of pids) killProcessGroup(pid, "SIGTERM");
    if (pids.some(isAlive)) pause(50);
    for (const pid of pids) killProcessGroup(pid, "SIGKILL");
    this.pids.clear();

    if (!this.keepTemp) {
      for (const dir of [...this.dirs]) {
        try {
          removeTempDir(dir);
        } catch {
          // Best-effort cleanup during signal shutdown.
        }
      }
      this.dirs.clear();
    }
  }
}

export function spawnManaged(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    stdinData?: string;
    timeoutMs?: number;
    tracker: ProcessTracker;
  },
): Promise<SpawnResult> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pid = child.pid ?? 0;
    if (pid > 0) opts.tracker.trackPid(pid);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.stdin?.on("error", () => {});
    if (opts.stdinData !== undefined) {
      child.stdin?.write(opts.stdinData);
    }
    child.stdin?.end();

    const timer = opts.timeoutMs !== undefined
      ? setTimeout(() => {
        timedOut = true;
        killProcessGroup(pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessGroup(pid, "SIGKILL");
        }, 300);
      }, opts.timeoutMs)
      : undefined;

    const finish = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (pid > 0) {
        killProcessGroup(pid, "SIGKILL");
        opts.tracker.untrackPid(pid);
      }
    };

    child.on("error", (err) => {
      finish();
      reject(err);
    });

    child.on("close", (code, signal) => {
      finish();
      const exitCode = code ??
        (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
      resolve({
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - start,
      });
    });
  });
}
