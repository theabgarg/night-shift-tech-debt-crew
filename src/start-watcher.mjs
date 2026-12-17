/**
 * Starts the watcher, which tells Discord when the crew is stopped before it can do so itself.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCHER = fileURLToPath(new URL("watcher.mjs", import.meta.url));
const PASSED_ON = ["PATH", "HOME", "TZ", "LANG"];

/** Only what the watcher needs, so it never sees the GitHub or SonarQube token. */
function watcherEnvironment(webhookUrl) {
  const kept = PASSED_ON.filter((name) => process.env[name]).map((name) => [name, process.env[name]]);
  return { ...Object.fromEntries(kept), DISCORD_WEBHOOK_URL: webhookUrl };
}

/** Returns the child process, or null if it couldn't be created. Never throws because of the watcher. */
export function startWatcher({ folder, webhookUrl, log }) {
  const logFailure = (error) =>
    log.event("crew", "watcher_failed", `Discord won't be told if this run is stopped: ${error.message}`);
  let child;
  try {
    child = spawn(process.execPath, [WATCHER], {
      cwd: folder, // How the watcher knows which run is its own.
      detached: true, // Its own session, so Ctrl+C and a closing terminal don't reach it.
      stdio: ["pipe", "ignore", "ignore"],
      env: watcherEnvironment(webhookUrl),
    });
  } catch (error) {
    logFailure(error);
    return null;
  }
  child.on("error", logFailure);
  child.unref();
  // The pipe stays open until the crew ends. It is missing if the system had no room to create it.
  child.stdin?.on("error", () => {}); // The watcher died early. The crew carries on without it.
  child.stdin?.unref();
  return child;
}
