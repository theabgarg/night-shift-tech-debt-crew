/**
 * Delivers the morning report when the crew can't: after Ctrl+C, a closed terminal, SIGTERM or kill -9.
 *
 * The crew holds the other end of this program's stdin and never writes to it. However the crew ends, the
 * operating system closes that pipe, so there is nothing to poll and no pid to check.
 *
 * It takes no arguments. The folder it is started in is the run folder:
 *
 *   cd <run folder> && node <path to>/watcher.mjs
 *
 * The webhook URL comes from the environment, because `ps` shows arguments to everyone on the machine.
 */

import { basename } from "node:path";
import { deliverReport } from "./deliver-report.mjs";
import { createDiscord } from "./discord.mjs";
import { createLog, readEvents } from "./run-log.mjs";

const STARTS = ["run_started", "run_resumed"];
const DELIVERED = ["report_sent", "report_failed"];

const countResumes = (events) => events.filter(({ event }) => event === "run_resumed").length;

/** Whether the crew got as far as sending the report itself, since it last started. */
function crewDelivered(events) {
  const start = events.findLastIndex(({ event }) => STARTS.includes(event));
  return events.slice(start + 1).some(({ event }) => DELIVERED.includes(event));
}

function waitForCrewToEnd() {
  return new Promise((resolve) => {
    for (const event of ["end", "close", "error"]) process.stdin.on(event, resolve);
    process.stdin.resume(); // Without reading, the end is never noticed.
  });
}

function connectDiscord(webhookUrl, log) {
  return createDiscord({
    webhookUrl,
    onRetry: ({ error, waitMs }) =>
      log.event("discord", "api_retry", `${error.message}. Trying again in ${Math.round(waitMs / 1000)}s.`),
  });
}

async function watch(folder, webhookUrl) {
  const resumesAtStart = countResumes(readEvents(folder));
  await waitForCrewToEnd();
  const events = readEvents(folder);
  // A resumed run has a new crew, with a watcher of its own.
  if (crewDelivered(events) || countResumes(events) > resumesAtStart) return;
  // Opened only now, because opening the log finishes a last line that the kill cut short.
  const log = createLog(folder, { secrets: [webhookUrl], echo: () => {} });
  const discord = connectDiscord(webhookUrl, log);
  await deliverReport({ run: { id: basename(folder), folder }, log, discord, isAlive: false });
}

// Whatever stops the crew must not stop the message about it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});

try {
  await watch(process.cwd(), process.env.DISCORD_WEBHOOK_URL);
} catch {
  // Nobody is left to tell. `npm run morning-report` still works.
}
process.exit();
