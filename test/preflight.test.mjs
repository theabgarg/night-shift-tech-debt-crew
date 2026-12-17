import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/config.mjs";
import { preflight } from "../src/preflight.mjs";
import { tempFolder } from "./helpers.mjs";

function setUp({ repo = {}, github = {}, sonar = {}, exitCodes = {}, ...options } = {}) {
  const path = tempFolder();
  mkdirSync(join(path, ".git"));
  const ran = [];
  const context = {
    resume: false,
    dryRun: false,
    config: { owner: "me", repo: "app" },
    limits: { testTimeoutMs: 1000 },
    repo: {
      path,
      originSlug: async () => "Me/app",
      isDirty: async () => false,
      currentBranch: async () => "trunk",
      ...repo,
    },
    github: { defaultBranch: async () => "trunk", canOpenPullRequests: async () => true, ...github },
    sonar: { openIssues: async () => [], ...sonar },
    runWorker: async ({ name }) => {
      ran.push(name);
      return { exitCode: exitCodes[name] ?? 0, stdout: "tirion 1", stderr: "" };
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
