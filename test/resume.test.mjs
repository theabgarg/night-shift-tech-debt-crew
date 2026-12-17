/**
 * The pull-the-plug test: a real process, killed with SIGKILL in the middle of a step, then started again.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readEvents } from "../src/run-log.mjs";
import { createEffects, git, makeTarget, tempFolder } from "./helpers.mjs";

const CREW = fileURLToPath(new URL("crew-process.mjs", import.meta.url));

const startCrew = (folder) =>
  spawn(process.execPath, [CREW], {
    cwd: folder,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, GITHUB_TOKEN: "secret", NODE_NO_WARNINGS: "1" },
  });

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killDuring(step) {
  const folder = tempFolder();
  const target = makeTarget(folder);
  const effects = createEffects(folder);
  writeFileSync(join(folder, "hang"), step);

  const first = startCrew(folder);
  const deadline = Date.now() + 60_000;
  while (effects.all("hanging").length === 0) {
    assert.ok(first.exitCode === null && Date.now() < deadline, `the crew never reached ${step}`);
    await delay(50);
  }
  first.kill("SIGKILL");
  await once(first, "exit");
  const dirtyAfterKill = git(target, "status", "--porcelain") !== "";

  rmSync(join(folder, "hang"));
  const [code] = await once(startCrew(folder), "exit");
  assert.equal(code, 0);
  const events = readEvents(join(folder, "runs", "test-run"));
  return { target, effects, events, dirtyAfterKill };
}

function assertOneCleanFix({ effects, events }) {
  const outcomes = events.filter(({ event }) => event === "issue_done");
  assert.deepEqual(outcomes.map(({ outcome }) => outcome.status), ["ready"]);
  assert.equal(effects.all("pull").length, 1);
  assert.equal(effects.all("ready").length, 1);
  assert.equal(effects.all("agent").filter(({ scout }) => scout).length, 1, "Scout ran once");
}

test("killed while Tirion is editing: the half-finished edit goes and the fix starts over", async () => {
  const result = await killDuring("fix");
  const { target, effects, dirtyAfterKill } = result;
  assertOneCleanFix(result);
  assert.ok(dirtyAfterKill, "the kill left a half-finished edit");
  assert.equal(effects.all("edit").length, 2);
  assert.equal(isAlive(effects.all("hanging")[0].pid), false, "the old Tirion was stopped");
  assert.deepEqual(effects.all("edit")[0].secrets, [], "Tirion sees no tokens");
  const { commit } = effects.all("push")[0];
  assert.equal(git(target, "show", `${commit}:app.js`), "const a = 1;");
  assert.equal(git(target, "diff", "--name-only", "trunk", commit), "app.js");
  assert.equal(existsSync(join(target, "leftover.txt")), false);
  assert.equal(readFileSync(join(target, "app.js"), "utf8"), "var a = 1;\n");
});

test("killed just after the PR was opened: no second PR and no second fix", async () => {
  const result = await killDuring("publish");
  assertOneCleanFix(result);
  assert.equal(result.effects.all("edit").length, 1);
});

test("killed while waiting for SonarQube: goes straight back to the gate", async () => {
  const result = await killDuring("gate");
  assertOneCleanFix(result);
  assert.equal(result.effects.all("edit").length, 1);
  assert.equal(result.effects.all("push").length, 1);
  const resumedAt = result.events.findIndex(({ event }) => event === "run_resumed");
  assert.equal(result.events[resumedAt + 1].event, "gate_started");
});
