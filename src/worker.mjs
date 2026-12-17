/**
 * Runs one command for the crew and stops it when the crew dies.
 *
 * Without this, killing the crew with `kill -9` would leave Tirion editing the target repo while the
 * resumed crew works on the same files.
 *
 *   node worker.mjs <crew pid> <pid file> <timeout ms> <command> [args...]
 */

import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";

const TIMED_OUT = 124;
const CREW_GONE = 125;
const KILL_AFTER_MS = 3000;

const [crewPid, pidFile, timeoutMs, command, ...args] = process.argv.slice(2);

function crewIsAlive() {
  try {
    process.kill(Number(crewPid), 0);
    return true;
  } catch {
    return false;
  }
}

writeFileSync(pidFile, String(process.pid));

// Its own process group, so everything the command starts is stopped with it.
const child = spawn(command, args, { stdio: "inherit", detached: true });
let stopCode = null;

function signalGroup(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has already gone.
  }
}

function stop(code) {
  if (stopCode !== null) return;
  stopCode = code;
  signalGroup("SIGTERM");
  setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS);
}

function finish(code) {
  signalGroup("SIGKILL");
  rmSync(pidFile, { force: true });
  process.exit(code);
}

setTimeout(() => stop(TIMED_OUT), Number(timeoutMs));
setInterval(() => {
  if (!crewIsAlive()) stop(CREW_GONE);
}, 250);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(CREW_GONE));

child.on("error", (error) => {
  console.error(error.message);
  finish(127);
});
child.on("exit", (code) => finish(stopCode ?? code ?? 1));
