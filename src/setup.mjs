/**
 * Everything the checks and the crew need, built from the settings. Missing settings and programs are
 * reported as data, so the checks can list them all.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGit, findNpm, findTirion } from "./binaries.mjs";
import { LIMITS, readSettings } from "./config.mjs";
import { createGitHub } from "./github.mjs";
import { createWorkerRunner } from "./run-worker.mjs";
import { createSonar } from "./sonar.mjs";
import { createTargetRepo } from "./target-repo.mjs";

/** Before a run has a log, problems go to the terminal only. */
const terminalLog = { event: (who, _event, message) => console.log(`${who}: ${message}`) };

function findPrograms({ tirionBin }) {
  const finders = { gitBin: findGit, npmBin: findNpm, tirionBin: () => findTirion(tirionBin) };
  const found = {};
  const programProblems = [];
  for (const [name, find] of Object.entries(finders)) {
    try {
      found[name] = find();
    } catch (error) {
      programProblems.push(error.message);
    }
  }
  return { ...found, programProblems };
}

export function createClients(config, log) {
  return {
    sonar: createSonar({ token: config.sonarToken, project: config.sonarProject, log }),
    github: createGitHub({ token: config.githubToken, owner: config.owner, repo: config.repo, log }),
  };
}

export function createSetup(env = process.env) {
  const { config, missing } = readSettings(env);
  const programs = findPrograms(config);
  const agentFolder = mkdtempSync(join(tmpdir(), "night-shift-"));
  return {
    config,
    missing,
    ...programs,
    agentFolder,
    limits: LIMITS,
    repo: createTargetRepo({ path: config.targetPath, gitBin: programs.gitBin }),
    ...createClients(config, terminalLog),
    runWorker: createWorkerRunner({ pidFile: join(agentFolder, "check.pid") }),
  };
}
