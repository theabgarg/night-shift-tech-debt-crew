/**
 * Fakes and a throwaway target repo. Git, the workers, Omega and the files on disk are real.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGit, findNpm } from "../src/binaries.mjs";
import { createCrew } from "../src/crew.mjs";
import { createLog, readEvents } from "../src/run-log.mjs";
import { createRun } from "../src/run-store.mjs";
import { createTargetRepo } from "../src/target-repo.mjs";

export const gitBin = findGit();
export const npmBin = findNpm();

export const LIMITS = {
  runMs: 6 * 3_600_000,
  emptyQueueWaitMs: 600_000,
  gateTimeoutMs: 60_000,
  gatePollMs: 1000,
  testTimeoutMs: 60_000,
  fixTimeoutMs: 60_000,
  agentTimeoutMs: 60_000,
  usageLimitWaitMs: 900_000,
  connectionWaitMs: 300_000,
  stepRetryWaitsMs: [10, 10, 10],
};

export const quietLog = () => {
  const events = [];
  return { events, event: (who, event, message) => events.push({ who, event, message }) };
};

export const tempFolder = () => realpathSync(mkdtempSync(join(tmpdir(), "night-shift-test-")));

export const git = (cwd, ...args) => execFileSync(gitBin, args, { cwd, encoding: "utf8" }).trim();

export const makeIssue = (key, file = "app.js") => ({
  key,
  rule: "javascript:S1",
  severity: "MAJOR",
  type: "CODE_SMELL",
  message: "Use const",
  file,
  line: 1,
});

/** A clone with one file to fix. Its test suite fails while app.js contains "broken". */
export function makeTarget(folder) {
  const origin = join(folder, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "trunk");
  writeFileSync(join(origin, "app.js"), "var a = 1;\n");
  writeFileSync(join(origin, "check.mjs"), 'import { readFileSync } from "node:fs";\nprocess.exit(readFileSync("app.js", "utf8").includes("broken") ? 1 : 0);\n');
  writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "target", scripts: { test: "node check.mjs" } }));
  git(origin, "add", "-A");
  git(origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "start");
  const target = join(folder, "target");
  git(folder, "clone", "-q", origin, target);
  git(target, "config", "user.name", "crew");
  git(target, "config", "user.email", "crew@example.invalid");
  return target;
}

/** Side effects go to a file, so they can be counted across a kill and a restart. */
export function createEffects(folder) {
  const path = join(folder, "effects.jsonl");
  return {
    add: (name, data = {}) => appendFileSync(path, `${JSON.stringify({ name, ...data })}\n`),
    all: (name) =>
      existsSync(path)
        ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((effect) => effect.name === name)
        : [],
  };
}

export function fakeGitHub(effects, overrides = {}) {
  return {
    defaultBranch: async () => "trunk",
    crewPullRequests: async () => [],
    async ensureDraft({ branch, title, body }) {
      const existing = effects.all("pull").find((pull) => pull.branch === branch);
      if (existing) return { ...existing, reused: true };
      const number = effects.all("pull").length + 1;
      const pull = { number, url: `https://example.invalid/pull/${number}`, branch, title, body };
      effects.add("pull", pull);
      return { ...pull, reused: false };
    },
    markReady: async (number, commit) => effects.add("ready", { number, commit }),
    close: async (number, comment) => effects.add("close", { number, comment }),
    ...overrides,
  };
}

/** The real repo client, with the push recorded instead of sent. */
export function fakePushRepo(path, effects) {
  const repo = createTargetRepo({ path, gitBin });
  return { ...repo, push: async (branch, commit) => effects.add("push", { branch, commit }) };
}

const ANSWERS = {
  scout: '{"decision":"fix","reason":"Small and safe.","instructions":"Use const."}',
  checker: "Try const.",
  publisher: "Use const in app.js\n\nReplaces var with const.",
};

/**
 * A crew with a clock that only moves when the crew waits.
 * `gates` and `edits` are used in order, and their last entry repeats.
 */
export function setUpCrew({ issues = [makeIssue("A")], gates = ["pass"], edits = ["const a = 1;\n"], answers = {}, maxIssues = null, dryRun = false, github = {}, sonar = {}, tirion = {}, limits = {} } = {}) {
  const folder = tempFolder();
  const target = makeTarget(folder);
  const effects = createEffects(folder);
  let time = Date.parse("2026-12-18T00:00:00Z");
  const now = () => time;
  const wait = async (ms) => {
    time += ms;
  };
  const run = createRun(join(folder, "runs"), "test-run", { dryRun, maxIssues, now: time });
  const log = createLog(run.folder, { echo: () => {}, now });
  const turn = (list, count) => list[Math.min(count, list.length - 1)];
  const services = {
    run,
    log,
    now,
    wait,
    npmBin,
    limits: { ...LIMITS, ...limits },
    repo: fakePushRepo(target, effects),
    github: fakeGitHub(effects, github),
    sonar: {
      openIssues: async () => issues,
      async waitForGate({ commit }) {
        const status = turn(gates, effects.all("gate").length);
        effects.add("gate", { commit });
        return { status, problems: status === "pass" ? [] : [`gate says ${status}`] };
      },
      ...sonar,
    },
    runWorker: async ({ cwd }) => {
      effects.add("test");
      const broken = readFileSync(join(cwd, "app.js"), "utf8").includes("broken");
      return { exitCode: broken ? 1 : 0, stdout: broken ? "1 failing" : "", stderr: "", timedOut: false };
    },
    tirion: {
      async edit(prompt, cwd) {
        const content = turn(edits, effects.all("edit").length);
        effects.add("edit", { prompt });
        if (content !== null) writeFileSync(join(cwd, "app.js"), content);
        return { summary: "done", session: "s" };
      },
      model: {
        id: "tirion",
        supports: ["text"],
        async generate({ agent, messages }) {
          effects.add("agent", { id: agent.id, text: JSON.stringify(messages) });
          return { content: { ...ANSWERS, ...answers }[agent.id] };
        },
      },
      ...tirion,
    },
  };
  return {
    folder,
    target,
    effects,
    run,
    services,
    now,
    work: () => createCrew(services).work(),
    events: () => readEvents(run.folder),
    outcomes: () => readEvents(run.folder).filter(({ event }) => event === "issue_done").map(({ outcome }) => outcome),
  };
}
