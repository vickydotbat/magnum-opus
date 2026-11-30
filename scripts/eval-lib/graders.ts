// Case graders: regex (fail-closed on missing files), capability_used, and llm.
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { AgentRunResult, HarnessAdapter } from "./adapter.ts";
import type {
  CapabilityUsedGrader,
  EvalCase,
  Grader,
  RegexGrader,
} from "./case.ts";

export type GraderResult = {
  name: string;
  type: Grader["type"];
  weight: number;
  passed: boolean;
  skipped?: boolean;
  reason: string;
};

function resolveInsideWorkdir(workdir: string, relPath: string): string {
  const base = resolve(workdir);
  const full = resolve(base, relPath);
  const rel = relative(base, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`target path escapes workdir: ${relPath}`);
  }
  return full;
}

export function gradeRegex(
  grader: RegexGrader,
  workdir: string,
  lastMessage: string,
): GraderResult {
  let text: string;
  if (grader.target === "last_message") {
    text = lastMessage;
  } else {
    const file = resolveInsideWorkdir(workdir, grader.target.path);
    if (!existsSync(file)) {
      return {
        name: grader.name,
        type: "regex",
        weight: grader.weight,
        passed: false,
        reason: `target file missing: ${grader.target.path}`,
      };
    }
    text = readFileSync(file, "utf8");
  }

  grader.regex.lastIndex = 0;
  const matched = grader.regex.test(text);
  const passed = grader.match === "not_contains" ? !matched : matched;
  return {
    name: grader.name,
    type: "regex",
    weight: grader.weight,
    passed,
    reason: passed
      ? `matched (${grader.match})`
      : `did not satisfy ${grader.match} /${grader.pattern}/${grader.flags}`,
  };
}

export function gradeCapabilityUsed(
  grader: CapabilityUsedGrader,
  adapter: HarnessAdapter,
  runResult: AgentRunResult,
): GraderResult {
  const passed = adapter.wasCapabilityExecuted(runResult, grader.capability);
  return {
    name: grader.name,
    type: "capability_used",
    weight: grader.weight,
    passed,
    reason: passed
      ? `capability '${grader.capability}' executed`
      : `capability '${grader.capability}' was not executed`,
  };
}

export function gradeCaseRun(
  evalCase: EvalCase,
  workdir: string,
  adapter: HarnessAdapter,
  runResult: AgentRunResult,
): GraderResult[] {
  const results: GraderResult[] = [];
  for (const g of evalCase.graders) {
    if (g.type === "regex") {
      results.push(gradeRegex(g, workdir, runResult.lastMessage));
    } else if (g.type === "capability_used") {
      results.push(gradeCapabilityUsed(g, adapter, runResult));
    } else {
      results.push({
        name: g.name,
        type: "llm",
        weight: g.weight,
        passed: true,
        skipped: true,
        reason: "skipped (llm judge lands in slice 2)",
      });
    }
  }
  return results;
}
