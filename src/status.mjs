#!/usr/bin/env node

/** Shows how the newest live run is doing. */

import { readLatestRun } from "./latest-run.mjs";
import { renderStatus } from "./report.mjs";

const run = readLatestRun();
console.log(run ? renderStatus(run.id, run.events, run.isAlive) : "No live run yet. Start one with: npm run start:live");
