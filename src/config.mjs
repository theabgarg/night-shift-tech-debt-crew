/**
 * Command line, environment and fixed limits of a run.
 */

import { resolve } from "node:path";
import { parseArgs } from "node:util";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Every branch the crew creates starts with this. The crew never resets or pushes any other branch. */
export const BRANCH_PREFIX = "night-shift/";

/** The Fixer's first try, plus at most two more after a failed check. */
export const MAX_ATTEMPTS = 3;

export const LIMITS = {
  runMs: 6 * HOUR,
  emptyQueueWaitMs: 10 * MINUTE,
  gateTimeoutMs: 15 * MINUTE,
  gatePollMs: 20_000,
  testTimeoutMs: 10 * MINUTE,
  fixTimeoutMs: 15 * MINUTE,
  agentTimeoutMs: 5 * MINUTE,
  usageLimitWaitMs: 15 * MINUTE,
  connectionWaitMs: 5 * MINUTE,
  stepRetryWaitsMs: [30_000, 2 * MINUTE, 10 * MINUTE],
};

const REQUIRED = [
  "GITHUB_TOKEN",
  "GITHUB_OWNER",
  "GITHUB_REPO",
  "SONARQUBE_TOKEN",
  "SONARQUBE_PROJECT_KEY",
  "TARGET_REPO_PATH",
];

/** A problem the person running the crew has to fix. Printed without a stack trace. */
export class SetupError extends Error {}

function parseMaxIssues(value) {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new SetupError(`--max-issues needs a whole number above 0, not "${value}".`);
  }
  return Number(value);
}

/** A run is a dry run unless --live or --resume is given. */
export function parseCommandLine(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        live: { type: "boolean", default: false },
        resume: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "max-issues": { type: "string" },
      },
    }));
  } catch (error) {
    throw new SetupError(error.message);
  }
  if (values["dry-run"] && (values.live || values.resume)) {
    throw new SetupError("--dry-run can't be combined with --live or --resume.");
  }
  return {
    resume: values.resume,
    dryRun: !values.live && !values.resume,
    maxIssues: parseMaxIssues(values["max-issues"]),
  };
}

export function readEnvironment(env = process.env) {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new SetupError(
      `Missing environment variables: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }
  return {
    githubToken: env.GITHUB_TOKEN,
    owner: env.GITHUB_OWNER,
    repo: env.GITHUB_REPO,
    sonarToken: env.SONARQUBE_TOKEN,
    sonarProject: env.SONARQUBE_PROJECT_KEY,
    targetPath: resolve(env.TARGET_REPO_PATH),
    tirionBin: env.TIRION_BIN || undefined,
  };
}
