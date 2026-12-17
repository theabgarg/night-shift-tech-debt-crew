/**
 * Startup checks. They change nothing, and each failure says what to do.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRANCH_PREFIX, SetupError } from "./config.mjs";

async function checkTirion({ tirionBin, runWorker, repo }) {
  const ask = (name, args) => runWorker({ name, command: tirionBin, args, cwd: repo.path, timeoutMs: 30_000 });
  const version = await ask("tirion-version", ["--version"]);
  if (version.exitCode !== 0) throw new SetupError(`Tirion didn't start: ${version.stderr.trim()}`);
  const vortex = await ask("vortex-status", ["vortex", "status"]);
  return { version: version.stdout.trim(), vortex: vortex.exitCode === 0 };
}

async function checkRepo({ repo, config, resume }) {
  if (!existsSync(join(repo.path, ".git"))) {
    throw new SetupError(`TARGET_REPO_PATH (${repo.path}) isn't a git checkout.`);
  }
  const expected = `${config.owner}/${config.repo}`;
  const origin = await repo.originSlug();
  if (origin?.toLowerCase() !== expected.toLowerCase()) {
    throw new SetupError(`The target repo's origin is ${origin ?? "not on GitHub"}, but the settings say ${expected}.`);
  }
  if (!(await repo.isDirty())) return;
  const branch = await repo.currentBranch();
  if (resume && branch.startsWith(BRANCH_PREFIX)) return; // The crew's own half-finished edit.
  throw new SetupError(`The target repo has uncommitted changes on ${branch}. Commit, move or remove them first.`);
}

async function checkGitHub({ github, config }) {
  const name = `${config.owner}/${config.repo}`;
  let base;
  try {
    base = await github.defaultBranch();
  } catch (error) {
    throw new SetupError(`GITHUB_TOKEN can't read ${name}: ${error.message}`);
  }
  if (!(await github.canOpenPullRequests(base))) {
    throw new SetupError(
      `GITHUB_TOKEN can't open pull requests on ${name}. Give it "Pull requests" and "Contents" read and write access on that repo.`,
    );
  }
}

async function checkSonar({ sonar }) {
  try {
    await sonar.openIssues();
  } catch (error) {
    throw new SetupError(`SonarQube isn't usable with these settings: ${error.message}`);
  }
}

/** A suite that already fails would reject every fix, so find out before the night starts. */
async function checkTests({ runWorker, npmBin, repo, limits }) {
  const run = await runWorker({
    name: "tests",
    command: npmBin,
    args: ["test"],
    cwd: repo.path,
    timeoutMs: limits.testTimeoutMs,
  });
  if (run.exitCode !== 0) throw new SetupError("The target repo's tests fail before any change. Fix them first.");
}

/** Returns Tirion's version and whether Vortex is connected. */
export async function preflight(context) {
  await checkRepo(context);
  const tirion = await checkTirion(context);
  await checkSonar(context);
  if (!context.dryRun) await checkGitHub(context);
  if (!context.dryRun && !context.resume) await checkTests(context);
  return tirion;
}
