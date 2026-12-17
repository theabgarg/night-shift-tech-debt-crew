import { execFileSync } from "node:child_process";

/**
 * Whether `pid` is running and its command line contains `word`. The word guards against a pid that another
 * program has been given since. If `ps` can't be run, a live pid counts as ours, which is the safe answer.
 */
export function isRunning(pid, word) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") return false;
  }
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).includes(word);
  } catch {
    return true;
  }
}
