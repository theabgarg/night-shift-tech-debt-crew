import assert from "node:assert/strict";
import { test } from "node:test";
import { createSonar } from "../src/sonar.mjs";
import { quietLog } from "./helpers.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function setUp(answer) {
  const log = quietLog();
  const calls = [];
  let time = 0;
  const sonar = createSonar({
    token: "t",
    project: "p",
    log,
    now: () => time,
    wait: async (ms) => {
      time += ms;
    },
    fetch: async (address) => {
      const url = new URL(address);
      calls.push(url);
      return answer(url, calls.length);
    },
  });
  return { sonar, log, calls };
}

const raw = (number, severity) => ({ key: `K${number}`, component: "p:src/a.js", rule: "r", severity, message: "m", type: "BUG" });

test("reads every page and puts the most severe first", async () => {
  const all = Array.from({ length: 250 }, (_, index) => raw(index, index === 249 ? "BLOCKER" : "MINOR"));
  const { sonar, calls } = setUp((url) => {
    const page = Number(url.searchParams.get("p"));
    return json({ paging: { total: 250 }, issues: all.slice((page - 1) * 100, page * 100) });
  });
  const issues = await sonar.openIssues();
  assert.equal(calls.length, 3);
  assert.equal(issues.length, 250);
  assert.equal(issues[0].key, "K249");
  assert.equal(issues[0].file, "src/a.js");
});

test("retries a server error and logs it", async () => {
  const { sonar, log } = setUp((_url, call) => (call < 3 ? json({}, 503) : json({ total: 1, issues: [raw(1, "MAJOR")] })));
  assert.equal((await sonar.openIssues()).length, 1);
  assert.equal(log.events.filter(({ event }) => event === "api_retry").length, 2);
});

test("errors throw instead of looking like an empty queue", async () => {
  const forbidden = setUp(() => json({ errors: [] }, 403));
  await assert.rejects(forbidden.sonar.openIssues(), /403/);
  assert.equal(forbidden.calls.length, 1);
  await assert.rejects(setUp(() => json({}, 500)).sonar.openIssues(), /500/);
  await assert.rejects(setUp(() => json({})).sonar.openIssues(), /no issue list/);
  await assert.rejects(setUp(() => new Response("<html>")).sonar.openIssues(), /isn't JSON/);
  await assert.rejects(
    setUp(() => {
      throw new TypeError("offline");
    }).sonar.openIssues(),
    /could not be reached/,
  );
});

function gateServer({ sha = "new", status = "OK", pulls }) {
  return (url, call) => {
    if (url.pathname.endsWith("/list")) {
      return json({ pullRequests: pulls?.(call) ?? [{ key: "7", commit: { sha } }] });
    }
    if (url.pathname.endsWith("/project_status")) {
      return json({ projectStatus: { status, conditions: [{ status: "ERROR", metricKey: "new_bugs", actualValue: "1", errorThreshold: "0" }] } });
    }
    return json({ total: 1, issues: [raw(1, "MAJOR")] });
  };
}

const wanted = { pullRequest: 7, commit: "new", timeoutMs: 5000, pollMs: 1000 };

test("waits until SonarQube has analyzed this exact commit", async () => {
  const pulls = (call) => (call < 3 ? [{ key: "7", commit: { sha: "old" } }] : [{ key: "7", commit: { sha: "new" } }]);
  const { sonar, calls } = setUp(gateServer({ pulls }));
  assert.equal((await sonar.waitForGate(wanted)).status, "pass");
  assert.equal(calls.filter((url) => url.pathname.endsWith("/project_status")).length, 1);
});

test("a failed gate lists its conditions and new issues", async () => {
  const gate = await setUp(gateServer({ status: "ERROR" })).sonar.waitForGate(wanted);
  assert.equal(gate.status, "fail");
  assert.match(gate.problems.join("\n"), /new_bugs is 1, limit 0[\s\S]*src\/a\.js/);
});

test("an old commit, no gate, no analysis or API errors never pass", async () => {
  const servers = [
    gateServer({ sha: "old" }),
    gateServer({ sha: undefined, pulls: () => [{ key: "7" }] }),
    gateServer({ status: "NONE" }),
    gateServer({ pulls: () => [] }),
    () => json({}, 403),
  ];
  for (const server of servers) {
    const gate = await setUp(server).sonar.waitForGate(wanted);
    assert.equal(gate.status, "no_result");
    assert.ok(gate.problems[0]);
  }
});

test("an unknown project is an error, not an empty queue", async () => {
  const { sonar, calls } = setUp(() => json({ errors: [{ msg: "Component key 'p' not found" }] }, 404));
  await assert.rejects(sonar.checkProject(), (error) => error.status === 404);
  assert.equal(calls[0].pathname, "/api/components/show");
});
