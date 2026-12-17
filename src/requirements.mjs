/**
 * Loaded with `node --import` before every command that needs the installed packages, so a missing
 * `npm install` gives a clear message instead of a module error. It uses nothing outside Node.
 */

import { existsSync, readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

/** Whether version `actual` is at least `wanted`. Both look like "22.18.0". */
export function isAtLeast(actual, wanted) {
  const [have, need] = [actual, wanted].map((version) => version.split(".").map(Number));
  const different = need.findIndex((part, index) => part !== have[index]);
  return different === -1 || have[different] > need[different];
}

export function findMissingRequirement({ version, wanted, packages, isInstalled }) {
  if (!isAtLeast(version, wanted)) return `Node.js ${wanted} or later is needed, and this is ${version}. Update Node.js.`;
  const missing = packages.filter((name) => !isInstalled(name));
  return missing.length > 0 ? `Some packages aren't installed: ${missing.join(", ")}. Run: npm install` : null;
}

const { engines, dependencies } = read("../package.json");
const problem = findMissingRequirement({
  version: process.versions.node,
  wanted: engines.node.replace(">=", ""),
  packages: Object.keys(dependencies),
  isInstalled: (name) => existsSync(new URL(`../node_modules/${name}/package.json`, import.meta.url)),
});
if (problem) {
  console.error(problem);
  process.exit(1);
}
