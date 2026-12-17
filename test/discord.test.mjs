import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { readSettings } from "../src/config.mjs";
import { deliverReport } from "../src/deliver-report.mjs";
import { createDiscord } from "../src/discord.mjs";
import { describeCheck, hasFailed, runChecks } from "../src/preflight.mjs";
import { renderDiscordReport, renderReport } from "../src/report.mjs";
import { createLog, readEvents } from "../src/run-log.mjs";
import { createSetup } from "../src/setup.mjs";
import { makeIssue, quietLog, tempFolder } from "./helpers.mjs";

const SECRET = "s3cret-webhook-token";
const WEBHOOK = `https://discord.com/api/webhooks/123/${SECRET}`;
const REPORT = "morning-report.md";

const at = (time, event, data = {}) => ({ time: `2026-12-18T${time}:00.000Z`, who: "crew", event, message: event, ...data });
const pullOf = (number) => ({ number, url: `https://example.invalid/pull/${number}` });
const done = (key, status, data = {}) => at("01:00", "issue_done", { outcome: { issue: makeIssue(key), status, ...data } });
const night = (outcomes, end = "run_completed") => [at("00:00", "run_started"), ...outcomes, at("07:00", end)];
const readyFixes = (count) => Array.from({ length: count }, (_, index) => done(`R${index}`, "ready", { pull: pullOf(index + 1) }));

const embedOf = (events) => renderDiscordReport("test-run", events, false).embeds[0];
const linesOf = (events) => embedOf(events).description.split("\n");

const HEADING = /^\*\*(?:Needs you|Ready for review|No gate result|Tried and not fixed|Skipped|The night)/;

/** Everything before the first section. */
function openingOf(events) {
  const lines = linesOf(events);
  return lines.slice(0, lines.findIndex((line) => HEADING.test(line))).join("\n");
}

/** The lines under one bold heading, or null when the section is left out. */
function sectionOf(events, title) {
  const lines = linesOf(events);
  const start = lines.findIndex((line) => line.startsWith(`**${title}`));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => HEADING.test(line));
  return rest.slice(0, end === -1 ? rest.length : end).filter(Boolean);
}

const channels = (color) => ({ red: color >> 16, green: (color >> 8) & 255, blue: color & 255 });

/** A Discord client with a fake network. `answers` are used in order, and the last one repeats. */
function setUp({ webhookUrl = WEBHOOK, answers = [[204]] } = {}) {
  const calls = [];
  const waits = [];
  const retries = [];
  const discord = createDiscord({
    webhookUrl,
    fetch: async (url, request) => {
      const answer = answers[Math.min(calls.length, answers.length - 1)];
      calls.push({ url: String(url), request });
      if (answer instanceof Error) throw answer;
      const [status, headers] = answer;
      return new Response(null, { status, headers });
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    onRetry: (retry) => retries.push(retry),
  });
  return { discord, calls, waits, retries };
}

async function errorOf(action) {
  try {
    await action();
  } catch (error) {
    return error;
  }
  return assert.fail("Expected an error");
}

/** Looks at the message, the stack, the cause and every other property. */
const hidesSecret = (value) => assert.ok(!inspect(value, { depth: 10 }).includes(SECRET), "the webhook URL leaked");

test("a night with fixes opens with their number, in green", () => {
  const events = night(readyFixes(2));
  assert.match(openingOf(events), /\b(?:2|two)\b/i);
  assert.match(openingOf(events), /fix/i);
  assert.doesNotMatch(openingOf(events), /stopped/i);
  assert.ok(sectionOf(events, "Ready for review").some((line) => line.includes("[PR #1](https://example.invalid/pull/1)")));
  const { red, green, blue } = channels(embedOf(events).color);
  assert.ok(green > red && green > blue);
});

test("a finished night without fixes says so plainly, in amber", () => {
  const events = night([done("A", "rejected", { problems: ["The tests failed"], attempts: 3 })]);
  assert.match(openingOf(events), /\b(?:no|none|nothing|zero|0)\b|n't/i);
  assert.doesNotMatch(openingOf(events), /stopped early/i);
  assert.match(sectionOf(events, "Tried and not fixed").join("\n"), /The tests failed/);
  assert.equal(sectionOf(events, "Ready for review"), null);
  const { red, green, blue } = channels(embedOf(events).color);
  assert.ok(red > blue && green > blue && green > red / 2);
});

test("a night that stopped early says so first, in red, even with fixes ready", () => {
  const events = night(readyFixes(1), "run_crashed");
  assert.match(linesOf(events)[0], /stop|early|cut short/i);
  assert.equal(sectionOf(events, "Ready for review").length, 1);
  const { red, green, blue } = channels(embedOf(events).color);
  assert.ok(red > blue && green < red / 2);
});

test("restarts are told with their number, and only when there were any", () => {
  const events = [
    at("00:00", "run_started"),
    at("01:00", "run_resumed"),
    ...readyFixes(1),
    at("02:00", "run_resumed"),
    at("07:00", "run_completed"),
  ];
  const { description } = embedOf(events);
  const line = description.split("\n").find((text) => /unplugged/i.test(text));
  assert.match(line ?? "", /\b2\b|\btwo\b|\btwice\b/i);
  assert.match(description, /last saved step/i);
  assert.doesNotMatch(embedOf(night(readyFixes(1))).description, /unplugged/i);
});

test("the message is a complete Discord payload that can't mention anyone", () => {
  const events = night([done("A", "failed", { problems: ["@everyone look"] })]);
  const { username, allowed_mentions: mentions, embeds } = renderDiscordReport("test-run", events, false);
  assert.equal(username, "Night Shift");
  assert.deepEqual(mentions, { parse: [] });
  assert.equal(embeds.length, 1);
  assert.ok(embeds[0].title && embeds[0].footer.text);
});

test("only sections with something in them appear, under bold headings", () => {
  const few = night(readyFixes(1));
  for (const title of ["No gate result", "Tried and not fixed", "Skipped"]) assert.equal(sectionOf(few, title), null);
  const all = night([
    ...readyFixes(1),
    done("H", "no_gate_result", { pull: pullOf(8), problems: ["never analyzed"] }),
    done("J", "rejected"),
    done("F", "failed"),
    done("S", "skipped", { problems: ["too risky"] }),
  ]);
  assert.match(sectionOf(all, "Needs you").join("\n"), /Review and merge 1 pull request/);
  assert.match(sectionOf(all, "No gate result").join("\n"), /PR #8.*never analyzed/);
  assert.equal(sectionOf(all, "Tried and not fixed").length, 2);
  assert.match(sectionOf(all, "Skipped").join("\n"), /too risky/);
  assert.match(sectionOf(all, "The night").join("\n"), /Longest stretch/);
  assert.ok(linesOf(all).every((line) => !line.startsWith("#")));
});

test("a section lists five items and counts the rest", () => {
  const ready = sectionOf(night(readyFixes(7)), "Ready for review");
  assert.equal(ready.length, 6);
  assert.ok(ready.slice(0, 5).every((line) => line.includes("[PR #")));
  assert.equal(ready[5], "- and 2 more in the full report");
  assert.equal(sectionOf(night(readyFixes(5)), "Ready for review").length, 5);
});

test("a long night fits Discord's limit without a line cut in half", () => {
  const statuses = ["ready", "no_gate_result", "rejected", "skipped"];
  // Many lengths, so the limit falls on many different places in a line.
  for (let length = 100; length < 190; length += 1) {
    const outcomes = statuses.flatMap((status) =>
      Array.from({ length: 6 }, (_, index) =>
        at("01:00", "issue_done", {
          outcome: {
            issue: makeIssue(`${status}${index}`, `src/${"f".repeat(150)}.js`),
            status,
            pull: pullOf(index + 1),
            problems: [`${"x".repeat(length)} end.`],
          },
        }),
      ),
    );
    const { description } = embedOf(night(outcomes));
    const lines = description.split("\n");
    const items = lines.filter((line) => line.includes("[PR"));
    assert.ok(description.length <= 4096, `${description.length} characters`);
    assert.ok(description.length > 3000, "more was dropped than needed");
    assert.ok(items.length > 0 && items.every((line) => line.endsWith(" end.")));
    assert.match(lines.at(-1), /full report/i);
    assert.doesNotMatch(lines.at(-1), /^- and \d+ more/);
  }
});

test("sending posts JSON, and checking only reads", async () => {
  const { discord, calls } = setUp();
  await discord.send({ username: "Night Shift" });
  await discord.check();
  const [sent, checked] = calls;
  assert.deepEqual([sent.url, checked.url], [WEBHOOK, WEBHOOK]);
  assert.equal(sent.request.method, "POST");
  assert.match(new Headers(sent.request.headers).get("content-type"), /application\/json/);
  assert.deepEqual(JSON.parse(sent.request.body), { username: "Night Shift" });
  assert.equal(checked.request.method ?? "GET", "GET");
  assert.equal(checked.request.body, undefined);
  for (const { request } of calls) {
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
  }
});

test("a rate limit is retried after the time Discord asks for", async () => {
  const { discord, calls, waits, retries } = setUp({ answers: [[429, { "retry-after": "7" }], [204]] });
  await discord.send({});
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [7000]);
  assert.equal(retries.length, 1);
  hidesSecret(retries);
});

test("a deleted webhook is not retried, and the error says to create a new one", async () => {
  for (const status of [401, 404]) {
    for (const action of ["send", "check"]) {
      const { discord, calls, waits } = setUp({ answers: [[status]] });
      const error = await errorOf(() => discord[action]({}));
      assert.match(error.message, /no longer exists/);
      assert.match(error.message, /create a new one/i);
      assert.equal(error.status, status);
      assert.deepEqual([calls.length, waits.length], [1, 0]);
      hidesSecret(error);
    }
  }
});

test("a network failure is retried, then reported without the original text", async () => {
  const { discord, calls, retries } = setUp({ answers: [new TypeError(`connect failed: ${WEBHOOK}`)] });
  const error = await errorOf(() => discord.send({}));
  assert.equal(error.status, 0);
  assert.doesNotMatch(error.message, /connect failed/);
  assert.ok(calls.length > 1);
  hidesSecret(error);
  hidesSecret(retries);
});

test("only Discord webhook URLs are used, and a wrong one isn't repeated in the error", async () => {
  const path = `/api/webhooks/123/${SECRET}`;
  const bad = [
    `not a url ${SECRET}`,
    `http://discord.com${path}`,
    `https://example.invalid${path}`,
    `https://discord.com.example.invalid${path}`,
    `https://notdiscord.com${path}`,
    `https://other.discord.com${path}`,
    `https://discord.com@example.invalid${path}`,
    `https://discord.com/channels/123/${SECRET}`,
  ];
  for (const webhookUrl of bad) {
    const { discord, calls } = setUp({ webhookUrl });
    for (const action of ["send", "check"]) {
      const error = await errorOf(() => discord[action]({}));
      assert.match(error.message, /DISCORD_WEBHOOK_URL isn't a Discord webhook URL/);
      hidesSecret(error);
    }
    assert.equal(calls.length, 0);
  }
  for (const host of ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com", "ptb.discordapp.com", "canary.discordapp.com"]) {
    const { discord, calls } = setUp({ webhookUrl: `https://${host}${path}` });
    await discord.check();
    assert.equal(calls.length, 1);
  }
});

/** A finished run on disk, with a real log that has no secrets to hide, so any leak shows. */
function makeRun() {
  const run = { id: "test-run", folder: tempFolder() };
  const log = createLog(run.folder, { echo: () => {} });
  log.event("crew", "run_started", "Night shift started.");
  log.event("crew", "run_completed", "Done.");
  const reportEvents = () => readEvents(run.folder).filter(({ event }) => event.startsWith("report_"));
  return { run, log, before: readEvents(run.folder), reportEvents };
}

const namesOf = (events) => events.map(({ event }) => event);

test("without Discord the report is still written", async () => {
  const { run, log, before, reportEvents } = makeRun();
  await deliverReport({ run, log, discord: null });
  assert.equal(readFileSync(join(run.folder, REPORT), "utf8"), renderReport(run.id, before, false));
  assert.deepEqual(namesOf(reportEvents()), ["report_written"]);
  assert.equal(reportEvents()[0].who, "crew");
});

test("with Discord the report is written, then sent", async () => {
  const { run, log, before, reportEvents } = makeRun();
  const { discord, calls } = setUp();
  await deliverReport({ run, log, discord });
  assert.ok(existsSync(join(run.folder, REPORT)));
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].request.body), renderDiscordReport(run.id, before, false));
  assert.deepEqual(namesOf(reportEvents()), ["report_written", "report_sent"]);
});

test("a failed delivery is logged without the webhook URL and never throws", async () => {
  for (const answer of [[404], [400], new TypeError(`connect failed: ${WEBHOOK}`)]) {
    const { run, log, reportEvents } = makeRun();
    await deliverReport({ run, log, discord: setUp({ answers: [answer] }).discord });
    assert.ok(existsSync(join(run.folder, REPORT)));
    assert.deepEqual(namesOf(reportEvents()), ["report_written", "report_failed"]);
    assert.ok(reportEvents().every(({ who }) => who === "crew"));
    for (const file of ["events.jsonl", "night-shift.log", REPORT]) hidesSecret(readFileSync(join(run.folder, file), "utf8"));
  }
});

test("a report that can't be written is logged, and is still sent", async () => {
  const { run, log, reportEvents } = makeRun();
  mkdirSync(join(run.folder, REPORT)); // A folder in the file's place makes the write fail.
  const { discord, calls } = setUp();
  await deliverReport({ run, log, discord });
  assert.equal(calls.length, 1);
  assert.deepEqual(namesOf(reportEvents()), ["report_failed", "report_sent"]);
});

test("events that can't be read are logged, and nothing is sent", async () => {
  const run = { id: "test-run", folder: tempFolder() };
  mkdirSync(join(run.folder, "events.jsonl"));
  const log = quietLog();
  const { discord, calls } = setUp();
  await deliverReport({ run, log, discord });
  assert.deepEqual(namesOf(log.events), ["report_failed"]);
  assert.equal(calls.length, 0);
});

test("a log that can't be written doesn't make the delivery throw", async (t) => {
  t.mock.method(console, "error", () => {});
  const { run } = makeRun();
  const event = () => {
    throw new Error("disk full");
  };
  await deliverReport({ run, log: { event }, discord: setUp().discord });
  assert.ok(existsSync(join(run.folder, REPORT)));
});

/** Only what the Discord check needs. Checks that need other settings are skipped. */
const checkDiscord = async ({ discord, discordWebhookUrl = WEBHOOK, dryRun = false }) => {
  const results = await runChecks({
    resume: false,
    dryRun,
    missing: [],
    programProblems: [],
    config: { discordWebhookUrl },
    discord,
  });
  return { results, result: results.find(({ name }) => name === "Discord") };
};

test("a Discord problem is a warning, so it can't stop the night", async () => {
  const { results, result } = await checkDiscord({ discord: setUp({ answers: [[404]] }).discord });
  assert.equal(result.status, "warning");
  assert.match(describeCheck(result), /no longer exists/);
  assert.equal(hasFailed(results), false);
  hidesSecret(results);
});

test("a working webhook passes the check, and nothing is posted", async () => {
  const { discord, calls } = setUp({ answers: [[200]] });
  const { result } = await checkDiscord({ discord });
  assert.equal(result.status, "ok");
  assert.deepEqual(calls.map(({ request }) => request.method ?? "GET"), ["GET"]);
});

test("Discord isn't checked without the setting or in a dry run", async () => {
  const { discord, calls } = setUp();
  const unset = { resume: false, dryRun: false, missing: [], programProblems: [], config: {}, discord: null };
  assert.ok((await runChecks(unset)).every(({ name }) => name !== "Discord"));
  assert.equal((await checkDiscord({ discord, dryRun: true })).result, undefined);
  assert.equal(calls.length, 0);
});

test("the setting is optional, and an empty one means no Discord", () => {
  assert.equal(readSettings({ DISCORD_WEBHOOK_URL: WEBHOOK }).config.discordWebhookUrl, WEBHOOK);
  const empty = readSettings({ DISCORD_WEBHOOK_URL: "" });
  assert.equal(empty.config.discordWebhookUrl, undefined);
  assert.ok(!empty.missing.includes("DISCORD_WEBHOOK_URL"));
  assert.equal(createSetup({ DISCORD_WEBHOOK_URL: "" }).discord, null);
  assert.equal(typeof createSetup({ DISCORD_WEBHOOK_URL: WEBHOOK }).discord.check, "function");
});

/** The setting is always empty and the folder has no .env, so this can't send anything. */
function runMorningReport(...args) {
  const script = fileURLToPath(new URL("../src/morning-report.mjs", import.meta.url));
  const env = { ...process.env, DISCORD_WEBHOOK_URL: "" };
  return spawnSync(process.execPath, [script, ...args], { cwd: tempFolder(), env, encoding: "utf8" });
}

test("the morning-report command explains a missing setting or a wrong option without a stack trace", () => {
  for (const [option, message] of [["--send", /DISCORD_WEBHOOK_URL/], ["--wat", /--send/]]) {
    const { status, stderr } = runMorningReport(option);
    assert.equal(status, 1);
    assert.match(stderr, message);
    assert.doesNotMatch(stderr, /^\s+at /m);
  }
});
