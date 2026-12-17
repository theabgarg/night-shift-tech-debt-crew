/**
 * A stand-in for the crew in a process of its own, for the watcher's tests to stop.
 *
 *   node watched-process.mjs <run folder> <ending>
 *
 * The ending is `wait` (until a test kills it), `leave` (exit without a report) or `deliver` (log that the
 * report was sent, then exit). It prints the watcher's pid, so a test can tell when the watcher has finished.
 */

import { createLog, readEvents } from "../src/run-log.mjs";
import { startWatcher } from "../src/start-watcher.mjs";

const [folder, ending] = process.argv.slice(2);

// This log has no secrets to hide, so any leak shows.
const log = createLog(folder, { echo: () => {} });
log.event("crew", readEvents(folder).length > 0 ? "run_resumed" : "run_started", "go");

const watcher = startWatcher({ folder, webhookUrl: process.env.DISCORD_WEBHOOK_URL, log });
console.log(watcher.pid);

if (ending === "deliver") log.event("crew", "report_sent", "Morning report sent to Discord.");
// Long enough for any test, but not forever if the test itself is killed.
if (ending === "wait") setTimeout(() => {}, 120_000);
