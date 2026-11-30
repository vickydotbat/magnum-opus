// Antigravity PreToolUse hook enforcing eval case disallowed_capabilities.
import { readFileSync } from "node:fs";
import process from "node:process";

function parseDeniedTools(argv: string[]): Set<string> {
  const denied = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--deny" && argv[i + 1] !== undefined) {
      for (const item of argv[i + 1]!.split(",")) {
        const trimmed = item.trim();
        if (trimmed) denied.add(trimmed);
      }
      i++;
    } else if (arg.startsWith("--deny=")) {
      for (const item of arg.slice("--deny=".length).split(",")) {
        const trimmed = item.trim();
        if (trimmed) denied.add(trimmed);
      }
    }
  }
  return denied;
}

function decide(
  decision: "allow" | "deny",
  reason?: string,
): void {
  const body = reason ? { decision, reason } : { decision };
  process.stdout.write(JSON.stringify(body) + "\n");
}

function main(): void {
  const deniedTools = parseDeniedTools(process.argv.slice(2));
  const raw = readFileSync(0, "utf8");
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    decide("deny", "eval deny hook: invalid JSON payload on stdin");
    return;
  }

  if (typeof payload !== "object" || payload === null) {
    decide("deny", "eval deny hook: invalid toolCall payload");
    return;
  }
  const toolCall = (payload as Record<string, unknown>).toolCall;
  if (
    typeof toolCall !== "object" ||
    toolCall === null ||
    typeof (toolCall as Record<string, unknown>).name !== "string" ||
    ((toolCall as Record<string, unknown>).name as string).trim() === ""
  ) {
    decide("deny", "eval deny hook: invalid toolCall payload");
    return;
  }

  const toolName = ((toolCall as Record<string, unknown>).name as string)
    .trim();
  if (deniedTools.has(toolName)) {
    decide("deny", `tool '${toolName}' is disallowed by eval case`);
    return;
  }
  decide("allow");
}

main();
