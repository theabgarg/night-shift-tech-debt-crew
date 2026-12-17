/**
 * A crew in a process of its own, for the pull-the-plug tests.
 *
 * Start it in the test's temporary folder. The file `hang` there names the step that never finishes:
 * fix, publish or gate.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCrew } from "../src/crew.mjs";
import { createLog } from "../src/run-log.mjs";
import { createRun, findUnfinishedRun } from "../src/run-store.mjs";
import { createWorkerRunner, waitForOldWorker } from "../src/run-worker.mjs";
import { createTirion } from "../src/tirion.mjs";
import { LIMITS, createEffects, fakeGitHub, fakePushRepo, makeIssue, npmBin } from "./helpers.mjs";

const folder = process.cwd();
const runs = join(folder, "runs");
const agentFolder = join(folder, "agents");
mkdirSync(agentFolder, { recursive: true });
const effects = createEffects(folder);

async function maybeHang(step) {
  if (!existsSync(join(folder, "hang")) || readFileSync(join(folder, "hang"), "utf8") !== step) return;
  effects.add("hanging", { pid: process.pid });
  await new Promise((resolve) => setTimeout(resolve, 120_000));
}

const old = findUnfinishedRun(runs);
if (old) await waitForOldWorker(old.workerPidFile);
const run = old ?? createRun(runs, "test-run", { dryRun: false, maxIssues: 1 });
const log = createLog(run.folder, { echo: () => {} });
log.event("crew", old ? "run_resumed" : "run_started", "go");

const github = fakeGitHub(effects);
const runWorker = createWorkerRunner({ pidFile: run.workerPidFile });
const tirion = createTirion({
  bin: fileURLToPath(new URL("fake-tirion.mjs", import.meta.url)),
  runWorker,
  agentFolder,
  limits: LIMITS,
});

await createCrew({
  run,
  log,
  runWorker,
  tirion,
  npmBin,
  limits: LIMITS,
  repo: fakePushRepo(join(folder, "target"), effects),
  github: {
    ...github,
    async ensureDraft(input) {
      const pull = await github.ensureDraft(input);
      await maybeHang("publish");
      return pull;
    },
  },
  sonar: {
    openIssues: async () => [makeIssue("A")],
    async waitForGate() {
      await maybeHang("gate");
      return { status: "pass", problems: [] };
    },
  },
}).work();
