// Runs a plugin's eval suite on a portable harness adapter (agy first).
// scripts/eval [--plugin <name>] [--case <name>] [--tag <tag>] [--runs <n>] [--keep-temp].
import process from "node:process";
import { runCli } from "./eval-lib/runner.ts";

const code = await runCli(process.argv.slice(2));
process.exit(code);
