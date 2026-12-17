import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseCommandLine, readSettings } from "../src/config.mjs";
import { renderReport, renderStatus } from "../src/report.mjs";
import { createLog, readEvents } from "../src/run-log.mjs";
import { activeRun, createRun, findUnfinishedRun, lockRuns, refuseToAbandon } from "../src/run-store.mjs";
import { createTargetRepo, gitEnvironment } from "../src/target-repo.mjs";
import { createTirion, parseResetWait, readRun } from "../src/tirion.mjs";
import { decide, readOrder } from "../src/workflow.mjs";
import { LIMITS, git, gitBin, makeIssue, makeTarget, tempFolder } from "./helpers.mjs";

test("a run is dry unless it is asked to be live", () => {
  assert.equal(parseCommandLine([]).dryRun, true);
  assert.equal(parseCommandLine(["--dry-run"]).dryRun, true);
  assert.deepEqual(parseCommandLine(["--live", "--max-issues", "2"]), { resume: false, startNew: false, dryRun: false, maxIssues: 2 });
  assert.equal(parseCommandLine(["--resume"]).dryRun, false);
  for (const bad of [["--live", "--dry-run"], ["--max-issues", "0"], ["--max-issues", "two"], ["--wat"], ["--new"], ["--resume", "--new"]]) {
    assert.throws(() => parseCommandLine(bad));
  }
});

test("only passing tests and a passing gate for this commit make a fix ready", () => {
  const fix = { attempt: 1, commit: "c" };
  const passed = { commit: "c", passed: true };
  const gate = (status, commit = "c") => ({ status, commit, problems: ["p"] });
  const verdict = (input) => decide({ fix, test: passed, ...input }).decision;
  assert.equal(verdict({ gate: gate("pass") }), "ready");
  assert.equal(verdict({ gate: gate("pass", "older") }), "hold");
  assert.equal(verdict({ gate: gate("no_result") }), "hold");
  assert.equal(verdict({ gate: null }), "hold");
  assert.equal(verdict({ gate: gate("fail") }), "retry");
  assert.equal(verdict({ fix: { attempt: 3, commit: "c" }, gate: gate("fail") }), "reject");
  assert.equal(verdict({ test: { commit: "c", passed: false, problems: [] }, gate: gate("pass") }), "retry");
  assert.equal(verdict({ test: { commit: "older", passed: true }, gate: gate("pass") }), "retry");
});

test("Scout's answer is read with or without text around it", () => {
  assert.equal(readOrder('Sure: {"decision":"skip","reason":"r"}').decision, "skip");
  assert.deepEqual(readOrder("just text"), { decision: "fix", reason: "", instructions: "just text" });
});

const tirionRun = (result, exitCode = 1) => ({ exitCode, stdout: JSON.stringify(result), stderr: "", timedOut: false });

test("only a completed Tirion run counts", () => {
  assert.equal(readRun(tirionRun({ outcome: { status: "completed" }, final_text: "hi" }, 0)).final_text, "hi");
  const kindOf = (run) => {
    try {
      readRun(run);
      return "completed";
    } catch (error) {
      return error.kind;
    }
  };
  assert.equal(kindOf(tirionRun({ outcome: { status: "incomplete", reason: "step_limit" } })), "failed");
  assert.equal(kindOf(tirionRun({ error: "quota exhausted; resets in 2h 5m" })), "usage_limit");
  assert.equal(kindOf(tirionRun({ exit_classification: "connection_lost" }, 75)), "connection");
  assert.equal(kindOf(tirionRun({ exit_classification: "permission_fail" })), "permission");
  assert.equal(kindOf(tirionRun({ exit_classification: "cancelled" }, 143)), "timeout");
  assert.equal(kindOf({ exitCode: 0, stdout: "not json", stderr: "", timedOut: false }), "failed");
  assert.equal(parseResetWait("quota exhausted; resets in 2h 5m (04:10)"), 7_500_000);
  assert.equal(parseResetWait("no idea"), undefined);
});

test("Tirion gets edit tools as the Fixer and no tools as a model", async () => {
  const calls = [];
  const tirion = createTirion({
    bin: "/tirion",
    agentFolder: "/agents",
    limits: LIMITS,
    runWorker: async (call) => {
      calls.push(call);
      return tirionRun({ outcome: { status: "completed" }, final_text: "ok" }, 0);
    },
  });
  await tirion.edit("fix it", "/target");
  await tirion.model.generate({ messages: [{ role: "system", content: "s" }, { role: "user", content: [{ type: "text", text: "u" }] }] });
  const [edit, model] = calls;
  const allowed = edit.args.filter((_arg, index) => edit.args[index - 1] === "--allow-tool");
  assert.deepEqual(allowed, ["read_slice", "grep", "glob", "apply_patch", "write_file"]);
  assert.equal(edit.cwd, "/target");
  assert.equal(model.args[model.args.indexOf("--deny-tool") + 1], "*");
  assert.match(model.stdin, /\[system\]\ns[\s\S]*\[user\]\nu/);
});

test("a person's uncommitted work is never touched", async () => {
  const target = makeTarget(tempFolder());
  const repo = createTargetRepo({ path: target, gitBin });
  const base = await repo.fetchBase("trunk");
  writeFileSync(join(target, "app.js"), "my work\n");
  await assert.rejects(repo.checkout("night-shift/A", base), /uncommitted changes on trunk/);
  await assert.rejects(repo.checkout("trunk", base), /not a crew branch/);
  await assert.rejects(repo.push("trunk", base), /not a crew branch/);
  assert.equal(readFileSync(join(target, "app.js"), "utf8"), "my work\n");
  assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD"), "trunk");
});

test("a push names its branch and commit, and replaces only the commit it saw", async () => {
  const ref = "refs/heads/night-shift/A";
  const pushWith = async (remote) => {
    const calls = [];
    const exec = async (_bin, args) => {
      calls.push(args);
      return { stdout: args[0] === "ls-remote" && remote ? `${remote}\t${ref}\n` : "" };
    };
    await createTargetRepo({ path: "/t", gitBin, exec }).push("night-shift/A", "new");
    return calls.filter(([name]) => name === "push");
  };
  assert.deepEqual(await pushWith("old"), [["push", "--quiet", `--force-with-lease=${ref}:old`, "origin", `new:${ref}`]]);
  assert.deepEqual(await pushWith(""), [["push", "--quiet", `--force-with-lease=${ref}:`, "origin", `new:${ref}`]]);
  assert.deepEqual(await pushWith("new"), []);
});

test("git gets no secrets and can't stop to ask", () => {
  const env = gitEnvironment({ HOME: "/h", GITHUB_TOKEN: "x", MY_API_KEY: "y" });
  assert.deepEqual([env.HOME, env.GITHUB_TOKEN, env.MY_API_KEY, env.GIT_TERMINAL_PROMPT], ["/h", undefined, undefined, "0"]);
});

test("the log hides secrets and survives a line cut short", () => {
  const folder = tempFolder();
  const options = { secrets: ["hunter22"], echo: () => {} };
  createLog(folder, options).event("crew", "a", "token hunter22 and ghp_abcdefghijklmnop", { more: "hunter22" });
  appendFileSync(join(folder, "events.jsonl"), '{"time":"2026');
  createLog(folder, options).event("crew", "b", "back");
  assert.deepEqual(readEvents(folder).map(({ event }) => event), ["a", "b"]);
  for (const file of ["events.jsonl", "night-shift.log"]) {
    assert.doesNotMatch(readFileSync(join(folder, file), "utf8"), /hunter22|ghp_/);
  }
});

test("one crew at a time, and a dead crew's lock is replaced", () => {
  const runs = tempFolder();
  const unlock = lockRuns(runs, "one");
  assert.equal(activeRun(runs), "one");
  assert.throws(() => lockRuns(runs, "two"), /one is still going/);
  unlock();
  writeFileSync(join(runs, ".lock"), JSON.stringify({ pid: 2 ** 30, runId: "dead" }));
  assert.equal(activeRun(runs), null);
  lockRuns(runs, "two")();
});

test("resume finds the newest live run, unless it is finished", () => {
  const runs = tempFolder();
  createRun(runs, "2026-12-18T00-00-00", { dryRun: false });
  createRun(runs, "2026-12-18T01-00-00-dry-run", { dryRun: true });
  const run = findUnfinishedRun(runs);
  assert.equal(run.id, "2026-12-18T00-00-00");
  run.saveState({ ...run.loadState(), finished: true });
  assert.equal(findUnfinishedRun(runs), null);
});

const at = (time, event, data = {}) => ({ time: `2026-12-18T${time}:00.000Z`, who: "crew", event, message: event, ...data });
const done = (time, key, status, data = {}) => at(time, "issue_done", { outcome: { issue: makeIssue(key), status, ...data } });
const pull = { number: 5, url: "https://example.invalid/5" };

test("the report counts each issue once, links PRs and admits what went wrong", () => {
  const events = [
    at("00:00", "run_started"),
    done("01:00", "A", "ready", { pull }),
    at("02:00", "run_resumed"),
    done("02:01", "A", "ready", { pull }),
    done("03:00", "B", "rejected", { problems: ["The tests failed"], attempts: 3 }),
    done("04:00", "C", "no_gate_result", { pull: { ...pull, number: 6 }, problems: ["never analyzed"] }),
    at("08:30", "run_completed"),
  ];
  const report = renderReport("r", events, false);
  assert.match(report, /1 fix passed/);
  assert.match(report, /\[PR #5\]\(https:\/\/example\.invalid\/5\)/);
  assert.match(report, /The tests failed/);
  assert.match(report, /Check 1 draft/);
  assert.match(report, /Longest stretch without a stop: 6h 30m\n/);
  assert.match(report, /Restarted 1 time, off for 1h 00m/);
  assert.match(report, /COMPLETED/);
});

test("a killed run shows as stopped, not running", () => {
  const events = [at("00:00", "run_started"), done("01:00", "A", "ready", { pull })];
  assert.match(renderStatus("r", events, false), /STOPPED[\s\S]*1 ready/);
  assert.match(renderStatus("r", events, true), /RUNNING/);
  assert.match(renderReport("r", events, false), /stopped early[\s\S]*under 6 hours/);
});

test("missing settings are listed, and TIRION_BIN isn't required", () => {
  const { missing } = readSettings({ GITHUB_OWNER: "me", GITHUB_REPO: "app", SONARQUBE_PROJECT_KEY: "me_app" });
  assert.deepEqual(missing.toSorted(), ["GITHUB_TOKEN", "SONARQUBE_TOKEN", "TARGET_REPO_PATH"]);
});

test("asking whether git can push changes nothing on the server", async () => {
  const folder = tempFolder();
  const target = makeTarget(folder);
  const repo = createTargetRepo({ path: target, gitBin });
  await repo.checkPush();
  assert.equal(git(join(folder, "origin"), "branch", "--list", "night-shift/*"), "");
  assert.equal(await repo.hasIdentity(), true);
  git(target, "remote", "set-url", "origin", join(folder, "nowhere"));
  await assert.rejects(repo.checkPush());
});

test("a new run doesn't silently give up a stopped one", () => {
  const run = createRun(tempFolder(), "2026-12-18T00-00-00", { dryRun: false });
  run.saveState({ ...run.loadState(), current: { issue: makeIssue("A") } });
  assert.throws(() => refuseToAbandon(run), /working on javascript:S1 in app\.js.*\n.*npm run resume\n.*--new/);
});
