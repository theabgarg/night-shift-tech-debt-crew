import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/config.mjs";
import { preflight, runChecks } from "../src/preflight.mjs";
import { findMissingRequirement, isAtLeast } from "../src/requirements.mjs";
import { tempFolder } from "./helpers.mjs";

const signIn = (status) => JSON.stringify({ data: { statuses: [{ status: "disabled" }, { status }] } });

function setUp({ repo = {}, github = {}, sonar = {}, exitCodes = {}, auth = signIn("ok"), config = {}, ...options } = {}) {
  const path = tempFolder();
  mkdirSync(join(path, ".git"));
  const ran = [];
  const context = {
    resume: false,
    dryRun: false,
    missing: [],
    programProblems: [],
    gitBin: "git",
    npmBin: "npm",
    tirionBin: "tirion",
    agentFolder: path,
    config: { owner: "me", repo: "app", githubToken: "g", sonarToken: "s", sonarProject: "me_app", targetPath: path, ...config },
    limits: { testTimeoutMs: 1000 },
    repo: {
      path,
      originSlug: async () => "Me/app",
      isDirty: async () => false,
      currentBranch: async () => "trunk",
      hasIdentity: async () => true,
      checkPush: async () => {},
      ...repo,
    },
    github: { defaultBranch: async () => "trunk", canOpenPullRequests: async () => true, ...github },
    sonar: { checkProject: async () => {}, openIssues: async () => [{}], ...sonar },
    runWorker: async ({ name }) => {
      ran.push(name);
      return { exitCode: exitCodes[name] ?? 0, stdout: name === "tirion-auth" ? auth : "tirion 1", stderr: "" };
    },
    ...options,
  };
  return { context, ran };
}

const refuses = (options, message) =>
  assert.rejects(preflight(setUp(options).context), (error) => error instanceof SetupError && message.test(error.message));

test("a good setup passes and reports Vortex honestly", async () => {
  assert.deepEqual(await preflight(setUp().context), { version: "tirion 1", vortex: true });
  assert.equal((await preflight(setUp({ exitCodes: { "vortex-status": 1 } }).context)).vortex, false);
});

test("each bad setup stops the run and says why", async () => {
  const broken = async () => {
    throw new Error("nope");
  };
  await refuses({ github: { canOpenPullRequests: async () => false } }, /can't open pull requests on me\/app/);
  await refuses({ github: { defaultBranch: broken } }, /can't read me\/app/);
  await refuses({ sonar: { openIssues: broken } }, /SonarQube isn't usable/);
  await refuses({ repo: { originSlug: async () => "upstream/app" } }, /origin is upstream\/app/);
  await refuses({ repo: { isDirty: async () => true } }, /uncommitted changes on trunk/);
  await refuses({ exitCodes: { "tirion-version": 1 } }, /Tirion didn't start/);
  await refuses({ exitCodes: { tests: 1 } }, /tests fail before any change/);
  await refuses({ auth: signIn("not_configured") }, /no model set up.*\n.*tirion auth login/);
  await refuses({ repo: { checkPush: broken } }, /can't push to me\/app/);
  await refuses({ repo: { hasIdentity: async () => false } }, /who makes the commits/);
  await refuses({ missing: ["GITHUB_TOKEN"], config: { githubToken: undefined } }, /Missing in .env: GITHUB_TOKEN/);
  const unknown = async () => {
    throw Object.assign(new Error("not found"), { status: 404 });
  };
  await refuses({ sonar: { checkProject: unknown } }, /no project me_app/);
});

test("only a resume accepts a half-finished edit, and only on a crew branch", async () => {
  const repo = { isDirty: async () => true, currentBranch: async () => "night-shift/A" };
  await preflight(setUp({ repo, resume: true }).context);
  await refuses({ repo }, /uncommitted changes/);
  await refuses({ repo: { isDirty: async () => true }, resume: true }, /uncommitted changes/);
});

test("a dry run doesn't run the tests or check pull request access", async () => {
  const { context, ran } = setUp({ dryRun: true, github: { canOpenPullRequests: async () => assert.fail("asked") } });
  await preflight(context);
  assert.ok(!ran.includes("tests"));
});

test("one pass finds every problem and skips what can't be checked yet", async () => {
  const { context, ran } = setUp({
    missing: ["SONARQUBE_TOKEN"],
    config: { sonarToken: undefined },
    auth: signIn("not_configured"),
    repo: { isDirty: async () => true, checkPush: async () => assert.fail("pushed") },
  });
  const statuses = Object.fromEntries((await runChecks(context)).map(({ name, status }) => [name, status]));
  assert.deepEqual(statuses, {
    Settings: "failed",
    Programs: "ok",
    Tirion: "failed",
    SonarQube: "skipped",
    GitHub: "ok",
    "Target repo": "failed",
    "Push access": "skipped",
    Tests: "skipped",
  });
  assert.ok(!ran.includes("tests"));
});

test("an empty queue or an unreadable sign-in warns but doesn't stop the run", async () => {
  const { context } = setUp({ sonar: { openIssues: async () => [] }, auth: "not JSON" });
  const warnings = (await runChecks(context)).filter(({ status }) => status === "warning").map(({ name }) => name);
  assert.deepEqual(warnings, ["Tirion", "SonarQube"]);
  await preflight(context);
});

test("an old Node.js or a missing npm install is explained", () => {
  assert.ok(isAtLeast("24.1.0", "22.18.0") && isAtLeast("22.18.0", "22.18.0"));
  assert.ok(!isAtLeast("22.9.0", "22.18.0"));
  const given = { version: "24.1.0", wanted: "22.18.0", packages: ["dotenv"], isInstalled: () => true };
  assert.equal(findMissingRequirement(given), null);
  assert.match(findMissingRequirement({ ...given, version: "20.0.0" }), /Node\.js 22\.18\.0 or later/);
  assert.match(findMissingRequirement({ ...given, isInstalled: () => false }), /dotenv.*npm install/);
});
