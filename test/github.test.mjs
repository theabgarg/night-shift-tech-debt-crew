import assert from "node:assert/strict";
import { test } from "node:test";
import { createGitHub } from "../src/github.mjs";
import { quietLog } from "./helpers.mjs";

const failure = (status, headers = {}) => Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });
const pull = (data = {}) => ({ number: 3, html_url: "u", state: "open", draft: true, node_id: "N", head: { ref: "night-shift/A", sha: "abc" }, ...data });

function setUp({ pulls = [], create, current = pull() } = {}) {
  const calls = [];
  const record = (name, result) => async (input) => {
    calls.push({ name, input });
    return typeof result === "function" ? result(calls.filter((call) => call.name === name).length) : result;
  };
  const octokit = {
    graphql: async (_query, input) => calls.push({ name: "graphql", input }),
    paginate: async () => pulls,
    rest: {
      pulls: {
        list: record("list", { data: pulls }),
        create: record("create", create ?? { data: pull() }),
        get: record("get", { data: current }),
        update: record("update", {}),
      },
      issues: { createComment: record("comment", {}) },
    },
  };
  const github = createGitHub({ token: "t", owner: "me", repo: "app", log: quietLog(), octokit, wait: async () => {} });
  return { github, count: (name) => calls.filter((call) => call.name === name).length, calls };
}

const fail = (status, headers) => () => {
  throw failure(status, headers);
};

test("the permission check tells a refusal from an invalid branch", async () => {
  assert.equal(await setUp({ create: fail(422) }).github.canOpenPullRequests("trunk"), true);
  for (const status of [401, 403, 404]) {
    assert.equal(await setUp({ create: fail(status) }).github.canOpenPullRequests("trunk"), false);
  }
  await assert.rejects(setUp({ create: fail(500) }).github.canOpenPullRequests("trunk"));
});

const draft = { branch: "night-shift/A", base: "trunk", title: "t", body: "b" };

test("an open PR for the branch is reused", async () => {
  const { github, count } = setUp({ pulls: [pull()] });
  assert.equal((await github.ensureDraft(draft)).reused, true);
  assert.equal(count("create"), 0);
});

test("a closed PR is not replaced by a duplicate", async () => {
  const { github, count } = setUp({ pulls: [pull({ state: "closed" })] });
  await assert.rejects(github.ensureDraft(draft), /already closed/);
  assert.equal(count("create"), 0);
});

test("a new PR is a draft on the configured repo, and server errors are retried", async () => {
  const create = (call) => {
    if (call === 1) throw failure(502);
    return { data: pull() };
  };
  const { github, calls, count } = setUp({ create });
  assert.equal((await github.ensureDraft(draft)).number, 3);
  assert.equal(count("create"), 2);
  const { input } = calls.findLast(({ name }) => name === "create");
  assert.deepEqual([input.owner, input.repo, input.base, input.draft], ["me", "app", "trunk", true]);
});

test("a refusal is not retried, a rate limit is", async () => {
  const refused = setUp({ create: fail(403) });
  await assert.rejects(refused.github.ensureDraft(draft));
  assert.equal(refused.count("create"), 1);
  const limited = setUp({ create: fail(403, { "x-ratelimit-remaining": "0" }) });
  await assert.rejects(limited.github.ensureDraft(draft));
  assert.equal(limited.count("create"), 5);
});

test("a PR is marked ready only at the commit that passed", async () => {
  const moved = setUp();
  await assert.rejects(moved.github.markReady(3, "other"), /no longer points/);
  assert.equal(moved.count("graphql"), 0);
  const draftPull = setUp();
  await draftPull.github.markReady(3, "abc");
  assert.equal(draftPull.count("graphql"), 1);
  const again = setUp({ current: pull({ draft: false }) });
  await again.github.markReady(3, "abc");
  assert.equal(again.count("graphql"), 0);
});

test("closing a closed PR does nothing", async () => {
  const { github, count } = setUp({ current: pull({ state: "closed" }) });
  await github.close(3, "why");
  assert.equal(count("comment") + count("update"), 0);
});

test("only the crew's own PRs are listed", async () => {
  const { github } = setUp({ pulls: [pull(), pull({ head: { ref: "feature" } })] });
  assert.deepEqual((await github.crewPullRequests()).map(({ branch }) => branch), ["night-shift/A"]);
});
