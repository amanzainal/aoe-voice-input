// Stage the npm project inside AoE's reserved build-output directory. The host
// excludes only the root .aoe-build directory from the plugin integrity hash,
// so dependency restoration and compilation must never mutate the source tree.

import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const buildRoot = resolve(root, ".aoe-build/node");

// Remove artifacts produced by the pre-0.1 build layout. Besides changing the
// integrity hash, root node_modules contains symlinks that local installation
// correctly rejects. No command in the current build recreates these paths.
for (const legacyPath of ["node_modules", "dist"]) {
  rmSync(resolve(root, legacyPath), { recursive: true, force: true });
}

rmSync(buildRoot, { recursive: true, force: true });
mkdirSync(buildRoot, { recursive: true });

for (const file of ["package.json", "package-lock.json", "tsconfig.json", "tsconfig.test.json", "eslint.config.js"]) {
  copyFileSync(resolve(root, file), resolve(buildRoot, file));
}
cpSync(resolve(root, "src"), resolve(buildRoot, "src"), { recursive: true });
cpSync(resolve(root, "test"), resolve(buildRoot, "test"), { recursive: true });

console.log(`staged npm build inputs in ${buildRoot}`);
