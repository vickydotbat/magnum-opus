// Claude Code adapter for lib/lease.ts: a SessionEnd hook that frees every
// worktree the session holds. Nothing frees one on Stop, which ends a turn,
// not the session. A session that never reaches SessionEnd loses its worktree
// once its process ends or it idles past the lease's time to live.
import process from "node:process";
import { releaseAll } from "../lib/lease.ts";

const chunks: Uint8Array[] = [];
for await (const c of process.stdin) chunks.push(c as Uint8Array);
try {
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    session_id?: unknown;
  };
  if (typeof event.session_id === "string" && event.session_id) {
    releaseAll(event.session_id, { deadline: Date.now() + 8000 });
  }
} catch {
  // fail open: a broken release never blocks the session's end
}
