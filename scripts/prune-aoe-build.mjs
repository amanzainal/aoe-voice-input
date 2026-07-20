// Reduce the installed worker to runtime files after compilation. npm decides
// which dependencies are production dependencies, making this safe if the
// worker gains a runtime package later.

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const buildRoot = resolve(root, ".aoe-build/node");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const runtimeFiles = [
  resolve(buildRoot, "dist/index.js"),
  resolve(buildRoot, "bin/aoe-voice-input-worker"),
  resolve(buildRoot, "package.json"),
  resolve(buildRoot, "package-lock.json"),
];

function removeEmptyDirectories(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirectories(resolve(directory, entry.name));
    }
  }
  if (readdirSync(directory).length === 0) {
    rmdirSync(directory);
  }
}

for (const file of runtimeFiles) {
  accessSync(file, constants.R_OK);
}

const result = spawnSync(
  npm,
  ["prune", "--omit=dev", "--ignore-scripts", "--prefix", buildRoot],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) {
  const detail = result.signal
    ? `signal ${result.signal}`
    : `exit code ${result.status ?? "unknown"}`;
  throw new Error(`npm prune failed with ${detail}`);
}

for (const input of ["src", "test", "tsconfig.json", "tsconfig.test.json", "eslint.config.js"]) {
  rmSync(resolve(buildRoot, input), { recursive: true, force: true });
}
const nodeModules = resolve(buildRoot, "node_modules");
if (existsSync(nodeModules)) {
  rmSync(resolve(nodeModules, ".package-lock.json"), { force: true });
  removeEmptyDirectories(nodeModules);
}

for (const file of runtimeFiles) {
  accessSync(file, constants.R_OK);
}
accessSync(resolve(buildRoot, "bin/aoe-voice-input-worker"), constants.X_OK);

console.log(`pruned development-only files from ${buildRoot}`);
