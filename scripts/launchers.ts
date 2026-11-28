// Finds plugins whose lib/run-ts differs from the main plugin's. Each plugin
// ships its own copy, since an install copies only the plugin's folder.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MAIN = "magnum-opus";

export function launcherDrift(plugins: string): string[] {
  const main = join(plugins, MAIN, "lib", "run-ts");
  const want = readFileSync(main);
  const out: string[] = [];
  for (const name of readdirSync(plugins).sort()) {
    const copy = join(plugins, name, "lib", "run-ts");
    if (name === MAIN || !existsSync(copy)) continue;
    if (!readFileSync(copy).equals(want)) {
      out.push(
        `${name}/lib/run-ts differs from ${MAIN}/lib/run-ts: copy ${MAIN}/lib/run-ts over it.`,
      );
    }
  }
  return out;
}
