/**
 * Turns a run's events into the status screen, the morning report and its short version for Discord.
 */

const HOUR = 3_600_000;

/** Discord refuses a longer embed description. */
const DISCORD_LIMIT = 4096;
const DISCORD_ITEMS = 5;
const COLORS = { green: 0x2ecc71, amber: 0xf1a90f, red: 0xe74c3c, blue: 0x3498db };

function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, "0")}m`;
}

/** Written while the report is delivered. The watcher can do that after the crew has died, so it isn't working time. */
const isDelivery = ({ who, event }) => who === "discord" || event.startsWith("report_");

/** One entry per stretch the process was alive, from the events on both sides of each restart. */
function findSessions(events) {
  const sessions = [];
  for (const { event, time } of events) {
    const at = Date.parse(time);
    if (event === "run_started" || event === "run_resumed") sessions.push({ from: at, to: at });
    else if (sessions.length > 0) sessions.at(-1).to = at;
  }
  return sessions;
}

export function summarize(events) {
  const outcomes = new Map();
  for (const { event, outcome } of events) {
    if (event === "issue_done") outcomes.set(outcome.issue.key, outcome);
  }
  const having = (status) => [...outcomes.values()].filter((outcome) => outcome.status === status);
  const count = (...names) => events.filter(({ event }) => names.includes(event)).length;
  const work = events.filter((entry) => !isDelivery(entry));
  const sessions = findSessions(work);
  return {
    elapsedMs: work.length > 0 ? Date.parse(work.at(-1).time) - Date.parse(work[0].time) : 0,
    longestMs: Math.max(0, ...sessions.map(({ from, to }) => to - from)),
    restarts: Math.max(0, sessions.length - 1),
    downMs: sessions.slice(1).reduce((sum, { from }, index) => sum + from - sessions[index].to, 0),
    completed: count("run_completed") > 0,
    ready: having("ready"),
    held: having("no_gate_result"),
    rejected: having("rejected"),
    failed: having("failed"),
    skipped: having("skipped"),
    gateFailures: events.filter(({ event, message }) => event === "gate_done" && message.includes("FAILED")).length,
    limitHits: count("usage_limit"),
    emptyWaits: count("queue_empty"),
    errors: count("step_failed", "queue_error", "connection_lost", "api_error", "run_crashed"),
  };
}

function runStatus(summary, isAlive) {
  if (summary.completed) return "COMPLETED";
  return isAlive ? "RUNNING" : "STOPPED";
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const bullets = (items) => items.map((item) => `- ${item}`);

function outcomeLine({ issue, pull, attempts, problems = [] }) {
  const link = pull ? `[PR #${pull.number}](${pull.url}) ` : "";
  const tries = attempts > 1 ? ` (${attempts} attempts)` : "";
  const reason = problems[0] ? `: ${problems[0].split("\n")[0].slice(0, 200)}` : "";
  return `- ${link}\`${issue.rule}\` in \`${issue.file}\`${tries}${reason}`;
}

function section(title, outcomes) {
  return outcomes.length === 0 ? [] : [`## ${title}`, "", ...outcomes.map(outcomeLine), ""];
}

function peopleTasks(summary, status) {
  const unfixed = summary.rejected.length + summary.failed.length + summary.skipped.length;
  return [
    status === "STOPPED" && "The run stopped early. Continue it with `npm run resume`.",
    summary.ready.length > 0 && `Review and merge ${plural(summary.ready.length, "pull request")}.`,
    summary.held.length > 0 && `Check ${plural(summary.held.length, "draft")} that SonarQube gave no result for.`,
    unfixed > 0 && `Look at ${plural(unfixed, "issue")} the crew didn't fix.`,
  ].filter(Boolean);
}

function nightFacts(summary) {
  const short = summary.longestMs < 6 * HOUR ? " (under 6 hours)" : "";
  const times = (count) => plural(count, "time");
  return [
    `Longest stretch without a stop: ${duration(summary.longestMs)}${short}`,
    summary.restarts > 0 && `Restarted ${times(summary.restarts)}, off for ${duration(summary.downMs)} in all`,
    summary.gateFailures > 0 && `SonarQube turned down ${plural(summary.gateFailures, "attempt")}`,
    summary.limitHits > 0 && `Waited for the model's usage limit ${times(summary.limitHits)}`,
    summary.emptyWaits > 0 && `Found the queue empty and waited ${times(summary.emptyWaits)}`,
    summary.errors > 0 && `Hit ${plural(summary.errors, "error")}, all in the log`,
  ].filter(Boolean);
}

export function renderReport(runId, events, isAlive) {
  const summary = summarize(events);
  const status = runStatus(summary, isAlive);
  const fixes = plural(summary.ready.length, "fix", "fixes");
  const tasks = peopleTasks(summary, status);
  return [
    "# Morning report",
    "",
    `Good morning. ${fixes} passed the tests and SonarQube while you slept.`,
    "",
    `**Run:** ${runId}, ${status}, ${duration(summary.elapsedMs)} from first to last log entry`,
    "",
    "## Needs you",
    "",
    ...bullets(tasks.length > 0 ? tasks : ["Nothing."]),
    "",
    ...section("Ready for review", summary.ready),
    ...section("No quality gate result", summary.held),
    ...section("Tried and not fixed", [...summary.rejected, ...summary.failed]),
    ...section("Skipped", summary.skipped),
    "## The night",
    "",
    ...bullets(nightFacts(summary)),
    "",
  ].join("\n");
}

/** The first lines of the Discord message. Bad news comes first. */
function handover({ ready, restarts }, status) {
  const passed = `${plural(ready.length, "fix", "fixes")} passed the tests and SonarQube`;
  const openings = {
    COMPLETED:
      ready.length > 0
        ? `Morning! ${passed} while you slept. Your turn: I'm off to bed.`
        : "Morning. The shift is finished, and I'll be straight with you: no fixes are ready.",
    STOPPED: `The shift stopped early. ${ready.length > 0 ? `Before that, ${passed}.` : "No fixes are ready."}`,
    RUNNING: `Still on shift, so this isn't the final word. ${ready.length > 0 ? `So far, ${passed}.` : "No fixes are ready yet."}`,
  };
  const unplugged = `The crew was unplugged ${plural(restarts, "time")} and picked up from its last saved step.`;
  return restarts > 0 ? [openings[status], unplugged] : [openings[status]];
}

function handoverColor({ ready }, status) {
  if (status === "STOPPED") return COLORS.red;
  if (status === "RUNNING") return COLORS.blue;
  return ready.length > 0 ? COLORS.green : COLORS.amber;
}

const boldHeading = (title) => `**${title}**`;

function shortSection(title, lines) {
  if (lines.length === 0) return [];
  const more = lines.length - DISCORD_ITEMS;
  const rest = more > 0 ? [`- and ${more} more in the full report`] : [];
  return ["", boldHeading(title), ...lines.slice(0, DISCORD_ITEMS), ...rest];
}

/** Drops whole lines from the end until the text fits, because half a line could be a broken link. */
function fitLines(lines, limit) {
  const text = lines.join("\n");
  if (text.length <= limit) return text;
  const ending = "The rest is in the full report.";
  const kept = [...lines];
  const isTooLong = () => [...kept, "", ending].join("\n").length > limit;
  // A heading whose items were all dropped goes too.
  const endsEmpty = () => kept.at(-1) === "" || kept.at(-1).startsWith("**");
  while (kept.length > 0 && (isTooLong() || endsEmpty())) kept.pop();
  return [...kept, "", ending].join("\n");
}

/** The short version of the report, as the message a Discord webhook takes. */
export function renderDiscordReport(runId, events, isAlive) {
  const summary = summarize(events);
  const status = runStatus(summary, isAlive);
  const lines = [
    ...handover(summary, status),
    ...shortSection("Needs you", bullets(peopleTasks(summary, status))),
    ...shortSection("Ready for review", summary.ready.map(outcomeLine)),
    ...shortSection("No gate result", summary.held.map(outcomeLine)),
    ...shortSection("Tried and not fixed", [...summary.rejected, ...summary.failed].map(outcomeLine)),
    ...shortSection("Skipped", summary.skipped.map(outcomeLine)),
    ...shortSection("The night", bullets(nightFacts(summary))),
  ];
  return {
    username: "Night Shift",
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: "Morning report",
        description: fitLines(lines, DISCORD_LIMIT),
        color: handoverColor(summary, status),
        footer: { text: `${runId}, ${status}, ${duration(summary.elapsedMs)} from first to last log entry` },
      },
    ],
  };
}

export function renderStatus(runId, events, isAlive) {
  const summary = summarize(events);
  const counts = ["ready", "held", "rejected", "failed", "skipped"].map((name) => `${summary[name].length} ${name}`);
  return [
    `Run:      ${runId}`,
    `Status:   ${runStatus(summary, isAlive)}`,
    `Elapsed:  ${duration(summary.elapsedMs)}`,
    `Issues:   ${counts.join(", ")}`,
    "",
    "Last entries:",
    ...events.slice(-5).map(({ time, who, message }) => `  ${time}  ${who}  ${message}`),
  ].join("\n");
}
