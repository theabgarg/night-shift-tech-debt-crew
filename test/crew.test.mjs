import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TirionError } from "../src/tirion.mjs";
import { git, makeIssue, setUpCrew } from "./helpers.mjs";

const hours = (crew) => {
  const events = crew.events();
  return (Date.parse(events.at(-1).time) - Date.parse(events[0].time)) / 3_600_000;
};

test("a fix that passes the tests and the gate is marked ready at the checked commit", async () => {
  const crew = setUpCrew({ maxIssues: 1 });
  await crew.work();
  const [outcome] = crew.outcomes();
  assert.equal(outcome.status, "ready");
  const [push] = crew.effects.all("push");
  assert.equal(push.branch, "night-shift/A");
  assert.equal(crew.effects.all("gate")[0].commit, push.commit);
  assert.equal(crew.effects.all("ready")[0].commit, push.commit);
  const [pull] = crew.effects.all("pull");
  assert.equal(pull.title, "Use const in app.js");
  assert.match(pull.body, /Replaces var with const/);
  assert.equal(git(crew.target, "rev-parse", "--abbrev-ref", "HEAD"), "trunk");
  assert.equal(readFileSync(join(crew.target, "app.js"), "utf8"), "var a = 1;\n");
});

test("a failed gate goes back to the Fixer with the problems, on the same PR", async () => {
  const crew = setUpCrew({ maxIssues: 1, gates: ["fail", "pass"], edits: ["let a = 1;\n", "const a = 1;\n"] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "ready");
  assert.equal(crew.outcomes()[0].attempts, 2);
  assert.equal(crew.effects.all("pull").length, 1);
  const [first, second] = crew.effects.all("edit");
  assert.doesNotMatch(first.prompt, /rejected/);
  assert.match(second.prompt, /gate says fail/);
  assert.match(second.prompt, /Checker's note: Try const/);
});

test("the Fixer gets two more tries, then the PR is closed", async () => {
  const crew = setUpCrew({ maxIssues: 1, gates: ["fail"], edits: ["let a = 1;\n", "let a = 2;\n", "let a = 3;\n"] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "rejected");
  assert.equal(crew.effects.all("edit").length, 3);
  assert.equal(crew.effects.all("close").length, 1);
  assert.equal(crew.effects.all("ready").length, 0);
});

test("failing tests never reach GitHub", async () => {
  const crew = setUpCrew({ maxIssues: 1, edits: ["broken 1\n", "broken 2\n", "broken 3\n"] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "rejected");
  assert.equal(crew.effects.all("push").length, 0);
  assert.equal(crew.effects.all("pull").length, 0);
});

test("an old gate pass doesn't count for a later attempt whose tests fail", async () => {
  const crew = setUpCrew({ maxIssues: 1, gates: ["fail", "pass"], edits: ["let a = 1;\n", "broken 2\n", "broken 3\n"] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "rejected");
  assert.equal(crew.effects.all("close").length, 1);
});

test("no change from Tirion is a failure, not a fix", async () => {
  const crew = setUpCrew({ maxIssues: 1, edits: [null] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "rejected");
  assert.equal(crew.effects.all("test").length, 0);
});

test("a missing gate result leaves the draft for a person", async () => {
  const crew = setUpCrew({ maxIssues: 1, gates: ["no_result"] });
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "no_gate_result");
  assert.equal(crew.effects.all("ready").length, 0);
  assert.equal(crew.effects.all("close").length, 0);
});

test("a PR that can't be opened is logged and retried without a second fix", async () => {
  let calls = 0;
  const crew = setUpCrew({ maxIssues: 1 });
  const { ensureDraft } = crew.services.github;
  crew.services.github.ensureDraft = async (input) => {
    calls += 1;
    if (calls === 1) throw new Error("GitHub said no");
    return ensureDraft(input);
  };
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "ready");
  assert.equal(crew.effects.all("edit").length, 1);
  assert.ok(crew.events().some(({ event, message }) => event === "step_failed" && message.includes("GitHub said no")));
});

test("a step that keeps failing ends that issue, keeps its PR link, and the run goes on", async () => {
  const crew = setUpCrew({
    issues: [makeIssue("A"), makeIssue("B")],
    maxIssues: 2,
    sonar: {
      async waitForGate({ pullRequest }) {
        if (pullRequest === 1) throw new Error("boom");
        return { status: "pass", problems: [] };
      },
    },
  });
  await crew.work();
  const [a, b] = crew.outcomes();
  assert.equal(a.status, "failed");
  assert.equal(a.pull.number, 1);
  assert.equal(b.status, "ready");
});

test("the usage limit is waited out, then the same step runs again", async () => {
  const crew = setUpCrew({ maxIssues: 1 });
  const { edit } = crew.services.tirion;
  let calls = 0;
  crew.services.tirion.edit = async (...input) => {
    calls += 1;
    if (calls === 1) throw new TirionError("usage_limit", "Tirion usage limit", 7_200_000);
    return edit(...input);
  };
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "ready");
  assert.equal(crew.events().find(({ event }) => event === "usage_limit").waitMs, 7_200_000);
  assert.equal(crew.effects.all("agent").filter(({ id }) => id === "scout").length, 1);
});

test("an empty queue is logged and the run lasts six hours", async () => {
  const crew = setUpCrew({ issues: [] });
  await crew.work();
  assert.ok(crew.events().some(({ event }) => event === "queue_empty"));
  assert.equal(hours(crew), 6);
  assert.equal(crew.run.loadState().finished, true);
});

test("a SonarQube error is an error, not an empty queue", async () => {
  let calls = 0;
  const crew = setUpCrew({
    maxIssues: 1,
    sonar: {
      async openIssues() {
        calls += 1;
        if (calls === 1) throw new Error("SonarQube answered 403");
        return [makeIssue("A")];
      },
    },
  });
  await crew.work();
  const names = crew.events().map(({ event }) => event);
  assert.ok(names.includes("queue_error"));
  assert.ok(!names.includes("queue_empty"));
  assert.equal(crew.outcomes()[0].status, "ready");
});

test("issues with a crew PR, CI files and Scout's skips are not worked on", async () => {
  const crew = setUpCrew({
    issues: [makeIssue("A"), makeIssue("B", ".github/workflows/ci.yml"), makeIssue("C")],
    answers: { scout: '{"decision":"skip","reason":"Needs a design decision."}' },
    github: { crewPullRequests: async () => [{ branch: "night-shift/A" }] },
  });
  await crew.work();
  assert.deepEqual(crew.outcomes().map(({ issue, status }) => [issue.key, status]), [["B", "skipped"], ["C", "skipped"]]);
  assert.equal(crew.effects.all("edit").length, 0);
});

test("a dry run only plans", async () => {
  const crew = setUpCrew({ dryRun: true, maxIssues: 1 });
  const before = git(crew.target, "for-each-ref");
  await crew.work();
  assert.equal(crew.outcomes()[0].status, "planned");
  for (const name of ["edit", "push", "pull", "test"]) assert.equal(crew.effects.all(name).length, 0);
  assert.equal(git(crew.target, "for-each-ref"), before);
  assert.equal(git(crew.target, "status", "--porcelain"), "");
});

test("the Omega agents see the issue, the code and the diff", async () => {
  const crew = setUpCrew({ maxIssues: 1 });
  await crew.work();
  const [scout, publisher] = crew.effects.all("agent");
  assert.match(scout.text, /1: var a = 1;/);
  assert.match(publisher.text, /\+const a = 1;/);
});
