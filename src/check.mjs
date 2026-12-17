#!/usr/bin/env node

/** `npm run check`: is everything ready for a live run? Changes nothing. Exits with 1 when something isn't. */

import dotenv from "dotenv";
import { BRANCH_PREFIX, SetupError } from "./config.mjs";
import { RUNS_FOLDER } from "./latest-run.mjs";
import { describeCheck, hasFailed, runChecks } from "./preflight.mjs";
import { findUnfinishedRun, lockRuns } from "./run-store.mjs";
import { createSetup } from "./setup.mjs";

/** A stopped run can leave a half-finished edit, which is fine for a resume. */
async function isWaitingForResume(repo) {
  if (!findUnfinishedRun(RUNS_FOLDER)) return false;
  try {
    return (await repo.isDirty()) && (await repo.currentBranch()).startsWith(BRANCH_PREFIX);
  } catch {
    return false;
  }
}

async function main() {
  dotenv.config({ quiet: true });
  // The tests run in the target repo, so a crew must not be working there.
  const unlock = lockRuns(RUNS_FOLDER, "check");
  try {
    const setup = createSetup();
    const resume = await isWaitingForResume(setup.repo);
    console.log("Checking the setup. The target repo's tests can take a few minutes.\n");
    const results = await runChecks({ ...setup, dryRun: false, resume }, (result) => console.log(describeCheck(result)));
    if (hasFailed(results)) {
      console.log("\nNot ready. Fix the lines marked ✗, then run: npm run check");
      process.exitCode = 1;
    } else {
      console.log(`\nReady. ${resume ? "Carry on with: npm run resume" : "Try it with: npm start"}`);
    }
  } finally {
    unlock();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof SetupError ? error.message : error);
  process.exitCode = 1;
}
