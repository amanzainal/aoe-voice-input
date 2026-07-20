// Run every JavaScript gate from a disposable copy under .aoe-build. Keeping
// dependency and compiler output out of the source tree is part of AoE's plugin
// integrity contract, not merely repository hygiene.

import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const buildRoot = resolve(root, ".aoe-build/node");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function cleanGeneratedFiles() {
  for (const path of [resolve(root, ".aoe-build"), resolve(root, "node_modules"), resolve(root, "dist")]) {
    rmSync(path, { recursive: true, force: true });
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.signal ? `signal ${result.signal}` : `exit code ${result.status ?? "unknown"}`;
    throw new Error(`${command} ${args.join(" ")} failed with ${detail}`);
  }
}

function smokePrunedWorker() {
  const developmentInputs = [
    "src",
    "test",
    "tsconfig.json",
    "tsconfig.test.json",
    "eslint.config.js",
    "node_modules/typescript",
  ];
  for (const input of developmentInputs) {
    if (existsSync(resolve(buildRoot, input))) {
      throw new Error(`pruned build still contains ${input}`);
    }
  }

  const launcher = resolve(buildRoot, "bin/aoe-voice-input-worker");
  const result = spawnSync(launcher, [], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: "/nonexistent",
      AOE_VOICE_INPUT_API_KEY: "",
      OPENAI_API_KEY: "",
    },
    input: '{"jsonrpc":"2.0","id":1,"method":"aoe-voice-input.status","params":{}}\n',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.signal
      ? `signal ${result.signal}`
      : `exit code ${result.status ?? "unknown"}`;
    throw new Error(`pruned worker smoke failed with ${detail}: ${result.stderr.trim()}`);
  }

  let messages;
  try {
    messages = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  } catch {
    throw new Error("pruned worker smoke returned invalid ndjson");
  }
  const requestedSessions = messages.some((message) => message?.method === "sessions.list");
  const status = messages.find((message) => message?.id === 1)?.result;
  if (!requestedSessions || status?.ok !== true || status?.plugin !== "dev.amanzainal.voice-input") {
    throw new Error("pruned worker smoke returned an unexpected protocol response");
  }
}

try {
  cleanGeneratedFiles();
  run(process.execPath, [resolve(root, "scripts/stage-aoe-build.mjs")]);
  run(npm, ["ci", "--ignore-scripts", "--include=dev", "--prefix", buildRoot]);
  run(npm, ["run", "--prefix", buildRoot, "check:staged"]);
  run(process.execPath, [resolve(root, "scripts/write-aoe-wrapper.mjs")]);
  run(process.execPath, [resolve(root, "scripts/prune-aoe-build.mjs")]);
  smokePrunedWorker();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  cleanGeneratedFiles();
}
