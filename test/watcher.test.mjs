/**
 * The watcher tells Discord when the crew is stopped. These tests stop real processes.
 *
 * Nothing here uses the network: the webhook URL isn't a Discord URL, so it is refused before any request.
 * A report_failed entry and a saved report therefore prove that the watcher acted.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { summarize } from "../src/report.mjs";
import { createLog, readEvents } from "../src/run-log.mjs";
import { startWatcher } from "../src/start-watcher.mjs";
import { quietLog, tempFolder } from "./helpers.mjs";

const WATCHED = fileURLToPath(new URL("watched-process.mjs", import.meta.url));
const WATCHER = fileURLToPath(new URL("../src/watcher.mjs", import.meta.url));
const WEBHOOK = "https://example.invalid/not-discord";
const DEADLINE_MS = 20_000;
const ONE_ATTEMPT = ["report_written", "report_failed"];

async function waitFor(isDone, what) {
  const deadline = Date.now() + DEADLINE_MS;
  while (!isDone()) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
    await delay(25);
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A negative pid means the whole process group. */
function killIfAlive(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It has already gone.
  }
}

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;
const reportEvents = (folder) => readEvents(folder).map(({ event }) => event).filter((event) => event.startsWith("report_"));
const reportPath = (folder) => join(folder, "morning-report.md");

function makeRunFolder(...events) {
  const folder = tempFolder();
  const log = createLog(folder, { echo: () => {} });
  for (const event of events) log.event("crew", event, event);
  return { folder, log };
}

function assertStoppedEarly(folder) {
  assert.deepEqual(reportEvents(folder), ONE_ATTEMPT);
  assert.match(readFileSync(reportPath(folder), "utf8"), /STOPPED[\s\S]*The run stopped early/);
}

function assertNoDelivery(folder, expected = []) {
  assert.deepEqual(reportEvents(folder), expected);
  assert.equal(existsSync(reportPath(folder)), false);
}

function assertHidesWebhook(folder) {
  for (const file of readdirSync(folder)) {
    assert.ok(!readFileSync(join(folder, file), "utf8").includes(WEBHOOK), `${file} contains the webhook URL`);
  }
}

/** Starts the watched process in its own group, as a terminal does, and returns once its watcher is running. */
async function startWatched(t, folder, ending) {
  const child = spawn(process.execPath, [WATCHED, folder, ending], {
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, DISCORD_WEBHOOK_URL: WEBHOOK },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  t.after(() => {
    if (!hasExited(child)) killIfAlive(-child.pid);
  });
  await waitFor(() => output.endsWith("\n"), "the watcher was started");
  const watcherPid = Number(output);
  assert.ok(Number.isInteger(watcherPid) && watcherPid > 0, `not a pid: ${output}`);
  t.after(() => killIfAlive(watcherPid));
  return { child, watcherPid };
}

async function waitForBoth({ child, watcherPid }) {
  await waitFor(() => hasExited(child), "the watched process exited");
  await waitFor(() => !isAlive(watcherPid), "the watcher exited");
}

/** Starts a watcher whose pipe the test holds, and returns once it is waiting on that pipe. */
async function startHeldWatcher(t, folder) {
  const log = quietLog();
  const watcher = startWatcher({ folder, webhookUrl: WEBHOOK, log });
  t.after(() => {
    if (!hasExited(watcher)) watcher.kill("SIGKILL");
  });
  // The crew never writes to the pipe. This is far more than a pipe holds, so it only goes through once the
  // watcher has finished starting and reads.
  let isRead = false;
  watcher.stdin.write(Buffer.alloc(4_000_000), (error) => {
    isRead = !error;
  });
  await waitFor(() => isRead, "the watcher read its pipe");
  assert.deepEqual(log.events, []);
  return watcher;
}

async function endHeldWatcher(watcher) {
  watcher.stdin.end();
  await waitFor(() => hasExited(watcher), "the watcher exited");
  assert.equal(watcher.exitCode, 0);
}

for (const signal of ["SIGKILL", "SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`stopped by ${signal}: the watcher delivers one report, which says the run stopped early`, async (t) => {
    const { folder } = makeRunFolder();
    const watched = await startWatched(t, folder, "wait");
    // The whole group gets the signal, as with Ctrl+C. The watcher must not be in it.
    process.kill(-watched.child.pid, signal);
    await waitForBoth(watched);
    assert.equal(watched.child.signalCode, signal);
    assertStoppedEarly(folder);
    assertHidesWebhook(folder);
  });
}

test("a resumed run that is stopped is reported, even if the first stop was reported too", async (t) => {
  const { folder } = makeRunFolder("run_started", "report_sent");
  const watched = await startWatched(t, folder, "wait");
  process.kill(-watched.child.pid, "SIGKILL");
  await waitForBoth(watched);
  assert.deepEqual(reportEvents(folder), ["report_sent", ...ONE_ATTEMPT]);
});

test("the watcher doesn't keep the crew's process alive", async (t) => {
  const { folder } = makeRunFolder();
  const watched = await startWatched(t, folder, "leave");
  await waitForBoth(watched);
  assert.equal(watched.child.exitCode, 0);
  assertStoppedEarly(folder);
});

test("a crew that sent its own report is left alone", async (t) => {
  const { folder } = makeRunFolder();
  const watched = await startWatched(t, folder, "deliver");
  await waitForBoth(watched);
  assert.equal(watched.child.exitCode, 0);
  assertNoDelivery(folder, ["report_sent"]);
});

test("a run resumed before the watcher acts is left to the new watcher", async (t) => {
  const { folder, log } = makeRunFolder("run_started");
  const watcher = await startHeldWatcher(t, folder);
  log.event("crew", "run_resumed", "go");
  await endHeldWatcher(watcher);
  assertNoDelivery(folder);
});

test("the watcher ignores the signals that stop the crew", async (t) => {
  const { folder } = makeRunFolder("run_started");
  const watcher = await startHeldWatcher(t, folder);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) watcher.kill(signal);
  await endHeldWatcher(watcher);
  assertStoppedEarly(folder);
});

test("a completed run whose report wasn't sent is sent as completed, and nothing is printed", () => {
  const { folder } = makeRunFolder("run_started", "run_completed");
  const { status, stdout, stderr } = spawnSync(process.execPath, [WATCHER], {
    cwd: folder,
    input: "",
    encoding: "utf8",
    timeout: DEADLINE_MS,
    killSignal: "SIGKILL", // The watcher ignores SIGTERM, the default.
    env: { PATH: process.env.PATH, DISCORD_WEBHOOK_URL: WEBHOOK },
  });
  assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: "", stderr: "" });
  assert.deepEqual(reportEvents(folder), ONE_ATTEMPT);
  const report = readFileSync(reportPath(folder), "utf8");
  assert.match(report, /COMPLETED/);
  assert.doesNotMatch(report, /stopped early/);
});

/** Starts the watcher with another program in Node's place. */
function startWatcherWith(t, program, { env = {}, ...options }) {
  const { execPath, env: realEnv } = process;
  t.after(() => {
    process.execPath = execPath;
    process.env = realEnv;
  });
  process.execPath = program;
  process.env = { ...realEnv, ...env };
  return startWatcher({ webhookUrl: WEBHOOK, ...options });
}

test("the watcher gets no tokens, and the webhook URL only through its environment", async (t) => {
  const { folder } = makeRunFolder("run_started");
  const output = tempFolder();
  const program = join(output, "show-input");
  // Writes down what it was given. "$0" is its own path.
  writeFileSync(program, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\npwd -P > "$0.cwd"\nenv > "$0.env"\n', { mode: 0o755 });
  const env = { GITHUB_TOKEN: "github-secret", SONARQUBE_TOKEN: "sonar-secret", OTHER_SETTING: "other-secret" };

  const child = startWatcherWith(t, program, { folder, log: quietLog(), env });
  t.after(() => {
    if (!hasExited(child)) child.kill("SIGKILL");
  });
  await waitFor(() => hasExited(child), "the stand-in exited");
  assert.equal(child.exitCode, 0);

  const args = readFileSync(`${program}.args`, "utf8").trim().split("\n");
  assert.deepEqual(args, [WATCHER]);
  // The temporary folder can be behind a symbolic link, as on macOS.
  assert.equal(readFileSync(`${program}.cwd`, "utf8").trim(), realpathSync(folder));
  const seen = readFileSync(`${program}.env`, "utf8");
  assert.ok(seen.split("\n").includes(`DISCORD_WEBHOOK_URL=${WEBHOOK}`));
  for (const [name, secret] of Object.entries(env)) {
    assert.ok(!seen.includes(`${name}=`) && !seen.includes(secret), `the watcher sees ${name}`);
  }
});

test("a watcher that can't start is logged, and the crew carries on", async (t) => {
  const { folder } = makeRunFolder("run_started");
  const log = quietLog();
  startWatcherWith(t, join(folder, "missing-program"), { folder, log });
  await waitFor(() => log.events.length > 0, "the failure was logged");
  assert.deepEqual(log.events.map(({ who, event }) => [who, event]), [["crew", "watcher_failed"]]);
  assert.ok(!log.events[0].message.includes(WEBHOOK));
});

const HOUR = 3_600_000;
const at = (hour, event, who = "crew") => ({
  time: new Date(Date.UTC(2026, 11, 18, hour)).toISOString(),
  who,
  event,
  message: event,
});
const timesOf = (events) => {
  const { longestMs, elapsedMs, downMs } = summarize(events);
  return { longest: longestMs / HOUR, elapsed: elapsedMs / HOUR, down: downMs / HOUR };
};

const beforeStop = [at(0, "run_started"), at(3, "fix_done")];
/** What the watcher writes, hours after the crew died. */
const delivery = [at(8, "report_written"), at(8, "api_retry", "discord"), at(9, "report_sent")];
const afterResume = [at(10, "run_resumed"), at(12, "run_completed")];

test("a report sent hours after the crew died doesn't make the run look longer", () => {
  assert.deepEqual(timesOf([...beforeStop, ...delivery]), { longest: 3, elapsed: 3, down: 0 });
  for (const entry of delivery) {
    assert.deepEqual(timesOf([...beforeStop, entry]), { longest: 3, elapsed: 3, down: 0 }, `${entry.who} ${entry.event}`);
  }
});

test("a report sent while the crew was down doesn't shorten the downtime", () => {
  const expected = { longest: 3, elapsed: 12, down: 7 };
  assert.deepEqual(timesOf([...beforeStop, ...afterResume]), expected);
  assert.deepEqual(timesOf([...beforeStop, ...delivery, ...afterResume]), expected);
});
