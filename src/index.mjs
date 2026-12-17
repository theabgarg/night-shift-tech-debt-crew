#!/usr/bin/env node

/**
 * Starts the Night Shift crew.
 *
 *   npm start                            dry run: no edits, pushes or pull requests
 *   npm run start:live                   the real thing
 *   npm run start:live -- --max-issues 1
 *   npm run resume                       carry on after a stop or a crash
 */

import dotenv from "dotenv";
import { LIMITS, SetupError, parseCommandLine } from "./config.mjs";
import { createCrew } from "./crew.mjs";
import { deliverReport } from "./deliver-report.mjs";
import { RUNS_FOLDER } from "./latest-run.mjs";
import { preflight } from "./preflight.mjs";
import { createLog } from "./run-log.mjs";
import { createRun, findUnfinishedRun, lockRuns, newRunId, refuseToAbandon } from "./run-store.mjs";
import { createWorkerRunner, waitForOldWorker } from "./run-worker.mjs";
import { createClients, createSetup } from "./setup.mjs";
import { startWatcher } from "./start-watcher.mjs";
import { createTirion } from "./tirion.mjs";

const DRY_RUN_ISSUES = 1;
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

function findRunToResume() {
  const run = findUnfinishedRun(RUNS_FOLDER);
  if (!run) throw new SetupError("There is no unfinished run to resume. Start one with: npm run start:live");
  return run;
}

/** Clears the way for a new run: the old worker and its half-finished edit go. Needs --new. */
async function abandon(run, { startNew }, repo) {
  if (!startNew) refuseToAbandon(run);
  await waitForOldWorker(run.workerPidFile);
  // A clone that can't be cleaned up is reported by the checks that follow.
  await repo.discardCrewEdit().catch(() => {});
}

function openRun(id, unfinished, { dryRun, maxIssues }) {
  if (!unfinished) return createRun(RUNS_FOLDER, id, { dryRun, maxIssues: maxIssues ?? (dryRun ? DRY_RUN_ISSUES : null) });
  if (maxIssues) unfinished.saveState({ ...unfinished.loadState(), maxIssues });
  return unfinished;
}

function logStart(log, { resume, dryRun }, tirionInfo, target) {
  if (resume) {
    log.event("crew", "run_resumed", `Process restarted on ${target}. Carrying on from the last saved step.`);
  } else if (dryRun) {
    log.event("crew", "run_started", `Dry run on ${target}. Nothing will be edited, pushed or opened.`);
  } else {
    log.event("crew", "run_started", `Night shift started on ${target}.`);
  }
  const vortex = tirionInfo.vortex ? "Vortex connected" : "Vortex not connected, so SonarQube checks run on the PR only";
  log.event("crew", "tools_ready", `${tirionInfo.version}. ${vortex}.`);
}

function stopOnSignal(log, unlock) {
  for (const [signal, code] of Object.entries(SIGNALS)) {
    process.once(signal, () => {
      log.event("crew", "run_interrupted", `Stopped by ${signal}. Carry on with: npm run resume`);
      unlock();
      process.exit(code);
    });
  }
}

async function startCrew({ options, setup, unfinished, runId, unlock }) {
  const { config, agentFolder, repo, npmBin, tirionBin } = setup;
  if (unfinished) await waitForOldWorker(unfinished.workerPidFile);
  const tirionInfo = await preflight({ ...setup, ...options });

  const run = openRun(runId, unfinished, options);
  const log = createLog(run.folder, { secrets: [config.githubToken, config.sonarToken, config.discordWebhookUrl] });
  stopOnSignal(log, unlock);
  logStart(log, options, tirionInfo, `${config.owner}/${config.repo}`);
  if (!options.dryRun && config.discordWebhookUrl) {
    startWatcher({ folder: run.folder, webhookUrl: config.discordWebhookUrl, log });
  }

  const runWorker = createWorkerRunner({ pidFile: run.workerPidFile });
  const tirion = createTirion({
    bin: tirionBin,
    runWorker,
    agentFolder,
    limits: LIMITS,
    vortex: tirionInfo.vortex,
  });
  const { discord, ...clients } = createClients(config, log);
  const crew = createCrew({ ...clients, npmBin, run, log, repo, tirion, runWorker, limits: LIMITS });
  const handOver = async () => {
    if (!options.dryRun) await deliverReport({ run, log, discord });
  };
  try {
    await crew.work();
  } catch (error) {
    log.event("crew", "run_crashed", `Stopped by an error: ${error.message}`);
    await handOver();
    throw error;
  }
  await handOver();
}

async function main() {
  dotenv.config({ quiet: true });
  const options = parseCommandLine(process.argv.slice(2));
  const unfinished = options.resume ? findRunToResume() : null;
  const runId = unfinished?.id ?? newRunId(options);
  const unlock = lockRuns(RUNS_FOLDER, runId);
  try {
    const setup = createSetup();
    const abandoned = options.resume || options.dryRun ? null : findUnfinishedRun(RUNS_FOLDER);
    if (abandoned) await abandon(abandoned, options, setup.repo);
    await startCrew({ options, setup, unfinished, runId, unlock });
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
