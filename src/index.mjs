#!/usr/bin/env node

/**
 * Starts the Night Shift crew.
 *
 *   npm start                            dry run: no edits, pushes or pull requests
 *   npm run start:live                   the real thing
 *   npm run start:live -- --max-issues 1
 *   npm run resume                       carry on after a stop or a crash
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dotenv from "dotenv";
import { findGit, findNpm, findTirion } from "./binaries.mjs";
import { LIMITS, SetupError, parseCommandLine, readEnvironment } from "./config.mjs";
import { createCrew } from "./crew.mjs";
import { createGitHub } from "./github.mjs";
import { RUNS_FOLDER } from "./latest-run.mjs";
import { preflight } from "./preflight.mjs";
import { createLog } from "./run-log.mjs";
import { createRun, findUnfinishedRun, lockRuns, newRunId } from "./run-store.mjs";
import { createWorkerRunner, waitForOldWorker } from "./run-worker.mjs";
import { createSonar } from "./sonar.mjs";
import { createTargetRepo } from "./target-repo.mjs";
import { createTirion } from "./tirion.mjs";

const DRY_RUN_ISSUES = 1;
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** Before the run has a log, problems go to the terminal only. */
const terminalLog = { event: (who, _event, message) => console.log(`${who}: ${message}`) };

function findRunToResume() {
  const run = findUnfinishedRun(RUNS_FOLDER);
  if (!run) throw new SetupError("There is no unfinished run to resume. Start one with: npm run start:live");
  return run;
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

async function startCrew({ options, config, unfinished, runId, unlock }) {
  const binaries = { gitBin: findGit(), npmBin: findNpm(), tirionBin: findTirion(config.tirionBin) };
  const agentFolder = mkdtempSync(join(tmpdir(), "night-shift-"));
  const repo = createTargetRepo({ path: config.targetPath, gitBin: binaries.gitBin });
  const clients = (log) => ({
    sonar: createSonar({ token: config.sonarToken, project: config.sonarProject, log }),
    github: createGitHub({ token: config.githubToken, owner: config.owner, repo: config.repo, log }),
  });

  if (unfinished) await waitForOldWorker(unfinished.workerPidFile);
  const tirionInfo = await preflight({
    ...options,
    ...binaries,
    ...clients(terminalLog),
    config,
    repo,
    limits: LIMITS,
    runWorker: createWorkerRunner({ pidFile: join(agentFolder, "check.pid") }),
  });

  const run = openRun(runId, unfinished, options);
  const log = createLog(run.folder, { secrets: [config.githubToken, config.sonarToken] });
  stopOnSignal(log, unlock);
  logStart(log, options, tirionInfo, `${config.owner}/${config.repo}`);

  const runWorker = createWorkerRunner({ pidFile: run.workerPidFile });
  const tirion = createTirion({
    bin: binaries.tirionBin,
    runWorker,
    agentFolder,
    limits: LIMITS,
    vortex: tirionInfo.vortex,
  });
  const crew = createCrew({ ...clients(log), ...binaries, run, log, repo, tirion, runWorker, limits: LIMITS });
  try {
    await crew.work();
  } catch (error) {
    log.event("crew", "run_crashed", `Stopped by an error: ${error.message}`);
    throw error;
  }
}

async function main() {
  dotenv.config({ quiet: true });
  const options = parseCommandLine(process.argv.slice(2));
  const config = readEnvironment();
  const unfinished = options.resume ? findRunToResume() : null;
  const runId = unfinished?.id ?? newRunId(options);
  const unlock = lockRuns(RUNS_FOLDER, runId);
  try {
    await startCrew({ options, config, unfinished, runId, unlock });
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
