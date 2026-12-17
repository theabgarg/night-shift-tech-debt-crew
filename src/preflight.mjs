/**
 * Setup checks, shared by `npm run check` and the start of every run. They change nothing.
 *
 * Every check runs, so one pass shows every problem. A check is skipped when something it needs is missing.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRANCH_PREFIX, SetupError } from "./config.mjs";

const MARKS = { ok: "✓", warning: "!", failed: "✗", skipped: "-" };
const NO_PROVIDER = new Set(["not_configured", "disabled"]);

/** A failed check: what is wrong, and what to do about it. */
class Problem extends Error {
  constructor(message, fix) {
    super(message);
    this.fix = fix;
  }
}

const nameOf = ({ owner, repo }) => `${owner}/${repo}`;

function askTirion({ tirionBin, runWorker, agentFolder }, name, args, cwd = agentFolder) {
  return runWorker({ name, command: tirionBin, args, cwd, timeoutMs: 30_000 });
}

function checkSettings({ missing }) {
  if (missing.length > 0) {
    throw new Problem(`Missing in .env: ${missing.join(", ")}`, "Copy .env.example to .env if you haven't, and fill them in.");
  }
  return { detail: "Everything needed is in .env" };
}

function checkPrograms({ programProblems }) {
  if (programProblems.length > 0) {
    throw new Problem(programProblems.join(" "), "Install what is missing. Tirion: https://tirioncode.com/docs/");
  }
  return { detail: "git, npm and Tirion found" };
}

/** Null when Tirion's answer can't be read, so a change in its output never stops a run. */
function hasProvider(stdout) {
  try {
    return JSON.parse(stdout).data.statuses.some(({ status }) => !NO_PROVIDER.has(status));
  } catch {
    return null;
  }
}

async function checkTirion(context) {
  const version = await askTirion(context, "tirion-version", ["--version"]);
  if (version.exitCode !== 0) throw new Problem(`Tirion didn't start: ${version.stderr.trim()}`, "Run: tirion doctor");
  const auth = await askTirion(context, "tirion-auth", ["auth", "status", "--json"]);
  const signedIn = auth.exitCode === 0 ? hasProvider(auth.stdout) : null;
  if (signedIn === false) throw new Problem("Tirion has no model set up", "Run: tirion auth login");
  const name = version.stdout.trim();
  if (signedIn === null) return { detail: `${name}, but its sign-in couldn't be checked`, warning: true };
  return { detail: `${name}, with a model set up` };
}

async function checkRepo({ repo, config, resume, dryRun }) {
  if (!existsSync(join(repo.path, ".git"))) {
    throw new Problem(`${repo.path} isn't a git checkout`, `Clone ${nameOf(config)} there, or correct TARGET_REPO_PATH.`);
  }
  const origin = await repo.originSlug();
  if (origin?.toLowerCase() !== nameOf(config).toLowerCase()) {
    throw new Problem(
      `The clone's origin is ${origin ?? "not on GitHub"}, but the settings say ${nameOf(config)}`,
      "Correct TARGET_REPO_PATH, GITHUB_OWNER or GITHUB_REPO.",
    );
  }
  if (await repo.isDirty()) {
    const branch = await repo.currentBranch();
    const isCrewEdit = branch.startsWith(BRANCH_PREFIX);
    if (!resume || !isCrewEdit) {
      throw new Problem(
        `${repo.path} has uncommitted changes on ${branch}`,
        isCrewEdit ? "A stopped run left them. Carry on with: npm run resume" : "Commit, move or remove them first.",
      );
    }
    return { detail: "Holds a half-finished crew edit, which a resume cleans up" };
  }
  if (!dryRun && !(await repo.hasIdentity())) {
    throw new Problem("git doesn't know who makes the commits", "Set user.name and user.email with: git config --global");
  }
  return { detail: `Clean clone of ${nameOf(config)}` };
}

async function checkGitHub({ github, config, dryRun }) {
  const access = `Give GITHUB_TOKEN "Pull requests" and "Contents" read and write access on ${nameOf(config)}.`;
  let base;
  try {
    base = await github.defaultBranch();
  } catch (error) {
    throw new Problem(`GITHUB_TOKEN can't read ${nameOf(config)}: ${error.message}`, access);
  }
  if (dryRun) return { detail: `Can read ${nameOf(config)}` };
  if (!(await github.canOpenPullRequests(base))) {
    throw new Problem(`GITHUB_TOKEN can't open pull requests on ${nameOf(config)}`, access);
  }
  return { detail: `Can open pull requests on ${nameOf(config)}` };
}

async function checkPush({ repo, config }) {
  try {
    await repo.checkPush();
  } catch (error) {
    throw new Problem(
      `git can't push to ${nameOf(config)} without asking: ${error.message}`,
      "Set up an SSH key, or sign in with: gh auth login",
    );
  }
  return { detail: "git can push without asking for a password" };
}

async function checkSonar({ sonar, config }) {
  let issues;
  try {
    await sonar.checkProject();
    issues = await sonar.openIssues();
  } catch (error) {
    const isUnknown = error.status === 404;
    throw new Problem(
      isUnknown ? `SonarQube has no project ${config.sonarProject}` : `SonarQube isn't usable: ${error.message}`,
      isUnknown ? "Correct SONARQUBE_PROJECT_KEY, or import the repo into SonarQube Cloud." : "Check SONARQUBE_TOKEN and your connection.",
    );
  }
  if (issues.length === 0) return { detail: "The project has no open issues, so there is nothing to fix", warning: true };
  return { detail: `${issues.length} open issues` };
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
  if (run.timedOut) throw new Problem("The target repo's tests ran out of time", "Make npm test faster there.");
  if (run.exitCode !== 0) {
    const installed = existsSync(join(repo.path, "node_modules"));
    throw new Problem(
      "The target repo's tests fail before any change",
      `In ${repo.path}, run: ${installed ? "npm test" : "npm install, then npm test"}`,
    );
  }
  return { detail: "npm test passes in the target repo" };
}

/** Only ever a warning: a message that can't be sent must not stop a night's work. */
async function checkDiscord({ discord }) {
  try {
    await discord.check();
  } catch (error) {
    return { detail: `The morning report can't be sent: ${error.message}`, warning: true };
  }
  return { detail: "The morning report will be sent to your channel" };
}

const GITHUB_REPO = ["owner", "repo"];

/** `needs` names settings or programs. `after` names checks that must not have failed. */
const CHECKS = [
  { name: "Settings", run: checkSettings },
  { name: "Programs", run: checkPrograms },
  { name: "Tirion", run: checkTirion, needs: ["tirionBin"] },
  { name: "SonarQube", run: checkSonar, needs: ["sonarToken", "sonarProject"] },
  { name: "GitHub", run: checkGitHub, needs: ["githubToken", ...GITHUB_REPO] },
  { name: "Target repo", run: checkRepo, needs: ["gitBin", "targetPath", ...GITHUB_REPO] },
  { name: "Push access", run: checkPush, after: "Target repo", when: ({ dryRun }) => !dryRun },
  { name: "Tests", run: checkTests, needs: ["npmBin"], after: "Target repo", when: ({ dryRun, resume }) => !dryRun && !resume },
  { name: "Discord", run: checkDiscord, when: ({ config, dryRun }) => Boolean(config.discordWebhookUrl) && !dryRun },
];

async function runCheck({ name, run, needs = [] }, context) {
  if (needs.some((key) => !(context.config[key] ?? context[key]))) {
    return { name, status: "skipped", detail: "Not checked until the problems above are fixed" };
  }
  try {
    const { detail, warning } = await run(context);
    return { name, status: warning ? "warning" : "ok", detail };
  } catch (error) {
    return { name, status: "failed", detail: error.message, fix: error.fix };
  }
}

/** Runs every check that applies and returns the results in order. `onResult` gets each one as it is known. */
export async function runChecks(context, onResult = () => {}) {
  const results = [];
  for (const check of CHECKS) {
    if (check.when && !check.when(context)) continue;
    const before = results.find(({ name }) => name === check.after);
    const isBlocked = before && before.status !== "ok";
    const result = isBlocked
      ? { name: check.name, status: "skipped", detail: `Not checked until "${check.after}" is fixed` }
      : await runCheck(check, context);
    results.push(result);
    onResult(result);
  }
  return results;
}

export const hasFailed = (results) => results.some(({ status }) => status === "failed");

export function describeCheck({ name, status, detail, fix }) {
  const line = `${MARKS[status]} ${name.padEnd(12)} ${detail}`;
  return fix ? `${line}\n  ${"".padEnd(12)} Fix: ${fix}` : line;
}

/** Stops a run whose setup isn't ready. Returns Tirion's version and whether Vortex is connected. */
export async function preflight(context) {
  const results = await runChecks(context);
  if (hasFailed(results)) {
    const problems = results.filter(({ status }) => status !== "ok").map(describeCheck);
    throw new SetupError(["Not ready to start:", "", ...problems, "", "Fix these, then run: npm run check"].join("\n"));
  }
  for (const result of results.filter(({ status }) => status === "warning")) console.log(describeCheck(result));
  const version = await askTirion(context, "tirion-version", ["--version"]);
  const vortex = await askTirion(context, "vortex-status", ["vortex", "status"], context.repo.path);
  return { version: version.stdout.trim(), vortex: vortex.exitCode === 0 };
}
