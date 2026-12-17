/**
 * Runs Tirion and the test suite as supervised workers (Omega recipe 52).
 *
 * Omega's sandbox passes on only PATH, HOME and the temp folders, so no worker sees the crew's tokens.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import { isRunning } from "./processes.mjs";
import { sleep } from "./retry.mjs";

const WORKER = fileURLToPath(new URL("worker.mjs", import.meta.url));
const TIMED_OUT = 124;
const PASSED_ON = ["USER", "LOGNAME", "LANG", "SHELL", "TIRION_HOME"];

function workerEnvironment(extra) {
  const kept = PASSED_ON.filter((name) => process.env[name]).map((name) => [name, process.env[name]]);
  return {
    ...Object.fromEntries(kept),
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    ...extra,
  };
}

export function createWorkerRunner({ pidFile }) {
  const runner = new CommandSubagentRunner();
  return async function runWorker({ name, command, args, stdin = "", cwd, timeoutMs, env = {} }) {
    const profile = createShellSubagentProfile({
      id: name,
      name,
      command: process.execPath,
      args: [WORKER, String(process.pid), pidFile, String(timeoutMs), command, ...args],
      env: workerEnvironment(env),
      timeoutMs: timeoutMs + 15_000,
    });
    const result = await runner.run({
      task: name,
      stdin,
      profile,
      cwd,
      sandbox: new LocalSandbox({ mode: "local", root: cwd, inheritEnv: false }),
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut || result.exitCode === TIMED_OUT,
    };
  };
}

/** After a crash, waits until the dead crew's worker has stopped touching the target repo. */
export async function waitForOldWorker(pidFile, { wait = sleep, tries = 40 } = {}) {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let attempt = 0; pid > 0 && isRunning(pid, "worker.mjs"); attempt += 1) {
    if (attempt >= tries) throw new Error(`An old worker (pid ${pid}) is still running. Stop it, then resume.`);
    await wait(250);
  }
  rmSync(pidFile, { force: true });
}
