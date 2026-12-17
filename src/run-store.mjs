/**
 * What a run keeps on disk, under runs/<run-id>/:
 *   night-shift.log, events.jsonl   the log, kept in git
 *   .state/                         progress for --resume, ignored by git
 *
 * Progress files are written to a temporary file and renamed, so a kill never leaves half a file.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SetupError } from "./config.mjs";
import { isRunning } from "./processes.mjs";

export const DRY_RUN_SUFFIX = "-dry-run";

function writeJson(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${path}.tmp`, path);
}

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

export function openRun(runsFolder, id) {
  const folder = join(runsFolder, id);
  const stateFolder = join(folder, ".state");
  const stateFile = join(stateFolder, "state.json");
  const checkpointFile = join(stateFolder, "checkpoint.json");
  return {
    id,
    folder,
    workerPidFile: join(stateFolder, "worker.pid"),
    loadState: () => readJson(stateFile),
    saveState: (state) => writeJson(stateFile, state),
    saveCheckpoint: (issueKey, checkpoint) => writeJson(checkpointFile, { issueKey, checkpoint }),
    /** The saved step of this issue. A checkpoint left by another issue doesn't count. */
    loadCheckpoint(issueKey) {
      const saved = readJson(checkpointFile);
      return saved?.issueKey === issueKey ? saved.checkpoint : null;
    },
    clearCheckpoint: () => rmSync(checkpointFile, { force: true }),
  };
}

export function newRunId({ dryRun, now = Date.now() }) {
  const stamp = new Date(now).toISOString().slice(0, 19).replaceAll(":", "-");
  return `${stamp}${dryRun ? DRY_RUN_SUFFIX : ""}`;
}

export function createRun(runsFolder, id, { dryRun, maxIssues, now = Date.now() }) {
  const run = openRun(runsFolder, id);
  mkdirSync(join(run.folder, ".state"), { recursive: true });
  run.saveState({
    startedAt: new Date(now).toISOString(),
    dryRun,
    maxIssues: maxIssues ?? null,
    finished: false,
    current: null,
    handled: {},
  });
  return run;
}

/** Live run ids, oldest first. */
export function listRuns(runsFolder) {
  if (!existsSync(runsFolder)) return [];
  return readdirSync(runsFolder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.endsWith(DRY_RUN_SUFFIX))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export function findUnfinishedRun(runsFolder) {
  const latest = listRuns(runsFolder).at(-1);
  if (!latest) return null;
  const run = openRun(runsFolder, latest);
  const state = run.loadState();
  return state && !state.finished ? run : null;
}

/** A new run would leave the stopped one's issue and pull request unfinished, so a person has to choose. */
export function refuseToAbandon(run) {
  const { startedAt, current } = run.loadState();
  const work = current ? `, and was working on ${current.issue.rule} in ${current.issue.file}` : "";
  throw new SetupError(
    [
      `The run started at ${new Date(startedAt).toLocaleString()} isn't finished${work}.`,
      "  Carry on from its last saved step:  npm run resume",
      "  Give it up and start a new run:     npm run start:live -- --new",
    ].join("\n"),
  );
}

const lockFile = (runsFolder) => join(runsFolder, ".lock");

/** The id of the run whose process is alive, or null. */
export function activeRun(runsFolder) {
  let lock;
  try {
    lock = readJson(lockFile(runsFolder));
  } catch {
    return null;
  }
  return lock && isRunning(lock.pid, "node") ? lock.runId : null;
}

/** Lets one crew run at a time. A lock left by a dead process is replaced. */
export function lockRuns(runsFolder, runId) {
  const active = activeRun(runsFolder);
  if (active) throw new SetupError(`Run ${active} is still going. Stop it first.`);
  mkdirSync(runsFolder, { recursive: true });
  rmSync(lockFile(runsFolder), { force: true });
  writeFileSync(lockFile(runsFolder), JSON.stringify({ pid: process.pid, runId }), { flag: "wx" });
  return () => rmSync(lockFile(runsFolder), { force: true });
}
