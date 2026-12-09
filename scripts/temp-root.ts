// Prints the temp root that scripts/test and scripts/eval start from. Under a
// coding agent that runs hermetic, TMPDIR is that session's own scratch
// folder, and fixtures or eval workspaces made inside it are judged as that
// session's scratch, so a nested agent's writes there are refused. hermetic's
// base() decides what the temp root is; this only prints it.
import process from "node:process";
import { base } from "../plugins/hermetic/lib/scratch.ts";

process.stdout.write(base(process.env.TMPDIR));
