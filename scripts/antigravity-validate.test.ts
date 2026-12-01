// Checks scripts/antigravity-validate.ts with no agy, a fake agy, and real agy when installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runTs = join(root, "plugins", "magnum-opus", "lib", "run-ts");
const script = join(root, "scripts", "antigravity-validate.ts");

function which(cmd: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const full = join(dir, cmd);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // Keep searching PATH.
    }
  }
  return undefined;
}

function makeBox(
  agyScript?: string,
  manifest: Record<string, unknown> = { name: "demo" },
) {
  const box = mkdtempSync(join(tmpdir(), "mo-agy."));
  const plugins = join(box, "plugins");
  const manifestDir = join(plugins, "demo", ".antigravity-plugin");
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(
    join(manifestDir, "plugin.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  const bin = join(box, "bin");
  mkdirSync(bin, { recursive: true });
  for (const rt of ["deno", "node"]) {
    const found = which(rt);
    if (found) symlinkSync(found, join(bin, rt));
  }
  if (agyScript !== undefined) {
    const agy = join(bin, "agy");
    writeFileSync(agy, agyScript);
    chmodSync(agy, 0o755);
  }
  return {
    box,
    plugins,
    bin,
    cleanup: () => rmSync(box, { recursive: true, force: true }),
  };
}

function runWith(args: string[], env: NodeJS.ProcessEnv) {
  const r = spawnSync(runTs, [script, ...args], { encoding: "utf8", env });
  return { code: r.status, out: r.stdout + r.stderr };
}

test("without agy on PATH, validation says it was skipped and exits 0", () => {
  const f = makeBox();
  try {
    const r = runWith([f.plugins], { ...process.env, PATH: f.bin });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /skipped/);
  } finally {
    f.cleanup();
  }
});

test("allows marketplace no-version and Claude-only warnings, fails on other warnings and errors", () => {
  const okAgy = `#!/bin/sh
cat <<'JSON'
{
  "findings": [
    {"severity": "warning", "file": ".antigravity-plugin/plugin.json", "message": "no version: marketplace"},
    {"severity": "warning", "file": ".claude-plugin/plugin.json", "message": "ignored"},
    {"severity": "note", "file": "skills/x/SKILL.md", "message": "loaded"}
  ]
}
JSON
`;
  const fOk = makeBox(okAgy);
  try {
    const r = runWith([fOk.plugins], {
      ...process.env,
      PATH: `${fOk.bin}:${process.env.PATH ?? ""}`,
    });
    assert.equal(r.code, 0, r.out);
  } finally {
    fOk.cleanup();
  }

  for (
    const finding of [
      {
        severity: "warning",
        file: ".antigravity-plugin/plugin.json",
        message: "no name: plugin install refuses it",
      },
      {
        severity: "error",
        file: ".antigravity-plugin/plugin.json",
        message: "invalid JSON",
      },
    ]
  ) {
    const badAgy = `#!/bin/sh
cat <<'JSON'
${JSON.stringify({ findings: [finding] })}
JSON
`;
    const fBad = makeBox(badAgy);
    try {
      const r = runWith([fBad.plugins], {
        ...process.env,
        PATH: `${fBad.bin}:${process.env.PATH ?? ""}`,
      });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, new RegExp(finding.severity));
    } finally {
      fBad.cleanup();
    }
  }
});

test("fails closed when agy prints invalid JSON", () => {
  const f = makeBox("#!/bin/sh\necho 'not json'\nexit 1\n");
  try {
    const r = runWith([f.plugins], {
      ...process.env,
      PATH: `${f.bin}:${process.env.PATH ?? ""}`,
    });
    assert.equal(r.code, 1, r.out);
  } finally {
    f.cleanup();
  }
});

test("hooks/hooks.json, which only Claude Code reads, may go unloaded beside a root hooks.json, and fails without one", () => {
  const warn = JSON.stringify({
    findings: [{
      severity: "warning",
      file: "hooks/hooks.json",
      message:
        "never loaded: plugin hooks are read only from hooks.json at the plugin root",
    }],
  });
  const f = makeBox(`#!/bin/sh\necho '${warn}'\n`);
  try {
    const env = { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}` };
    const without = runWith([f.plugins], env);
    assert.equal(without.code, 1, without.out);
    assert.match(without.out, /never loaded/);
    writeFileSync(join(f.plugins, "demo", "hooks.json"), "{}\n");
    const beside = runWith([f.plugins], env);
    assert.equal(beside.code, 0, beside.out);
  } finally {
    f.cleanup();
  }
});

const hasRealAgy = which("agy") !== undefined;

test(
  "with real agy, the repo passes and removing name from the Antigravity manifest fails",
  { skip: !hasRealAgy && "agy is not installed" },
  () => {
    const good = runWith([], process.env);
    assert.equal(good.code, 0, good.out);

    const box = mkdtempSync(join(tmpdir(), "mo-real-agy."));
    try {
      const plugins = join(box, "plugins");
      cpSync(join(root, "plugins"), plugins, { recursive: true });
      const mf = join(
        plugins,
        "magnum-opus",
        ".antigravity-plugin",
        "plugin.json",
      );
      const data = JSON.parse(readFileSync(mf, "utf8")) as Record<
        string,
        unknown
      >;
      delete data.name;
      writeFileSync(mf, JSON.stringify(data, null, 2) + "\n");

      const bad = runWith([plugins], process.env);
      assert.equal(bad.code, 1, bad.out);
      assert.match(bad.out, /no name/);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  },
);
