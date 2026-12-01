// hermetic.guard: a person turns hermetic off for one repo, such as a notes
// vault, with git config hermetic.guard off in that repo. Every hermetic hook
// then leaves the repo alone. Only the exact value off, in the repo's own
// config, turns it off; unset, any other value, or a value set only globally
// guards. An agent never sets it: the command guard refuses each route.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname } from "node:path";

export const KEY = "hermetic.guard";

// Whether the repo holding path, a file or folder that may not exist yet, has
// hermetic turned off.
export function guardOff(path: string): boolean {
  let dir = path;
  for (;;) {
    const st = statSync(dir, { throwIfNoEntry: false });
    if (st?.isDirectory()) break;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  const r = spawnSync("git", ["config", "--local", "--get", KEY], {
    cwd: dir,
    encoding: "utf8",
    timeout: 5000,
  });
  return r.status === 0 && (r.stdout ?? "").trim() === "off";
}

export const optOutMessage =
  `hermetic: refused. ${KEY} turns hermetic off for a repo, and only the person sets it, in their own terminal, never an agent. ` +
  `If they want hermetic off here, ask them to run: git config ${KEY} off`;
