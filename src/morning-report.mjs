#!/usr/bin/env node

/** Writes the morning report of the newest live run to its folder, and prints it. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLatestRun } from "./latest-run.mjs";
import { renderReport } from "./report.mjs";

const run = readLatestRun();
if (run) {
  const report = renderReport(run.id, run.events, run.isAlive);
  writeFileSync(join(run.folder, "morning-report.md"), report);
  console.log(report);
} else {
  console.log("No live run yet. Start one with: npm run start:live");
}
