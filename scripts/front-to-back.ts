// The push check that waits for scripts/eval --front-to-back:
//   front-to-back.ts install              writes the repo's pre-push hook
//   front-to-back.ts pre-push <remote>    reads git's pre-push lines on stdin
// The work is in eval-lib/front-to-back.ts.
import { readFileSync } from "node:fs";
import process from "node:process";
import { install, prePush } from "./eval-lib/front-to-back.ts";

const [cmd, remote] = process.argv.slice(2);
const repo = process.cwd();
if (cmd === "install") {
  console.log(install(repo));
  process.exit(0);
}
if (cmd === "pre-push" && remote) {
  const v = prePush(repo, remote, readFileSync(0, "utf8"));
  if (!v.ok) console.error(v.message);
  process.exit(v.ok ? 0 : 1);
}
console.error("usage: front-to-back.ts install | pre-push <remote> [url]");
process.exit(2);
