/**
 * The run that status and the morning report show: the newest live one.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEvents } from "./run-log.mjs";
import { activeRun, listRuns } from "./run-store.mjs";

export const RUNS_FOLDER = fileURLToPath(new URL("../runs", import.meta.url));

export function readLatestRun(runsFolder = RUNS_FOLDER) {
  const id = listRuns(runsFolder).at(-1);
  if (!id) return null;
  const folder = join(runsFolder, id);
  return { id, folder, events: readEvents(folder), isAlive: activeRun(runsFolder) === id };
}
