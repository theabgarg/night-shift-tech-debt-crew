/**
 * Absolute paths of the programs the crew starts.
 *
 * Programs are looked up in fixed folders, never through PATH, so nothing earlier in PATH can stand in
 * for git or Tirion.
 */

import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { SetupError } from "./config.mjs";

const FOLDERS = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExecutable(name, folders) {
  const found = folders.map((folder) => join(folder, name)).find(isExecutable);
  if (!found) throw new SetupError(`Can't find ${name}. Looked in ${folders.join(", ")}.`);
  return found;
}

export function findGit() {
  return firstExecutable("git", FOLDERS);
}

/** npm is installed beside node. */
export function findNpm() {
  return firstExecutable("npm", [dirname(process.execPath), ...FOLDERS]);
}

export function findTirion(override) {
  if (override) {
    if (!isAbsolute(override) || !isExecutable(override)) {
      throw new SetupError(`TIRION_BIN must be the absolute path of the tirion program, not "${override}".`);
    }
    return override;
  }
  return firstExecutable("tirion", [join(homedir(), ".local", "bin"), ...FOLDERS]);
}
