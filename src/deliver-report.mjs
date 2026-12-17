/**
 * Hands over the morning report at the end of a live run: a file in the run's folder, and a short version on Discord.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderDiscordReport, renderReport } from "./report.mjs";
import { readEvents } from "./run-log.mjs";

const REPORT = "morning-report.md";

/** Writes the full report to the run's folder and returns its text. */
export function writeReport({ id, folder, events, isAlive }) {
  const report = renderReport(id, events, isAlive);
  writeFileSync(join(folder, REPORT), report);
  return report;
}

/** A full disk can break the log too, and that must not change the run's result either. */
function logSafely(log, event, message) {
  try {
    log.event("crew", event, message);
  } catch {
    console.error("The log can't be written, so it doesn't show what happened to the morning report.");
  }
}

/** Never throws. Every problem is logged, because the night's work is already done. */
export async function deliverReport({ run, log, discord, isAlive = false }) {
  let events;
  try {
    events = readEvents(run.folder);
    writeReport({ id: run.id, folder: run.folder, events, isAlive });
    logSafely(log, "report_written", `Morning report saved as ${REPORT}.`);
  } catch (error) {
    logSafely(log, "report_failed", `Couldn't write the morning report: ${error.message}. Try again with: npm run morning-report`);
  }
  // A report that can't be saved can still be sent, as long as the events could be read.
  if (!discord || !events) return;
  try {
    await discord.send(renderDiscordReport(run.id, events, isAlive));
    logSafely(log, "report_sent", "Morning report sent to Discord.");
  } catch (error) {
    logSafely(
      log,
      "report_failed",
      `Couldn't send the morning report to Discord: ${error.message}. Try again with: npm run morning-report -- --send`,
    );
  }
}
