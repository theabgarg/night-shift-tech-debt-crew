/**
 * The night loop: picks issues, runs the Omega workflow for each one, and keeps going for six hours from
 * the original start, across restarts.
 */

import { BRANCH_PREFIX } from "./config.mjs";
import { sleep } from "./retry.mjs";
import { describeFinished, describeOutcome, describeStart, ownerOf } from "./messages.mjs";
import { createRunner, issueWorkflow } from "./workflow.mjs";

const minutes = (ms) => `${Math.max(1, Math.round(ms / 60_000))} min`;

export function createCrew({ run, log, limits, now = Date.now, wait = sleep, ...services }) {
  const { repo, github, sonar } = services;
  const state = run.loadState();
  const workflow = issueWorkflow({ dryRun: state.dryRun });
  const endsAt = Date.parse(state.startedAt) + limits.runMs;
  const timeIsUp = () => now() >= endsAt;
  let lastFailure = null;
  let finishedSteps = [];

  function logStep(step, phase, message) {
    if (message) log.event(ownerOf(step), `${step}_${phase}`, message, { issue: state.current.issue.key, step });
  }

  /** Omega waits for this handler, so a step is on disk, then in the log, before the next one starts. */
  function onEvent({ kind, nodeId, step, checkpoint }) {
    if (kind === "workflow.step.started") logStep(nodeId, "started", describeStart(nodeId));
    if (kind === "workflow.step.finished") finishedSteps.push(step);
    if (kind !== "workflow.checkpointed" || checkpoint.phase !== "after_superstep") return;
    // The last checkpoint has nothing left to run. Keeping the one before it lets a resume read the outcome.
    if (checkpoint.nextNodeIds.length > 0) run.saveCheckpoint(state.current.issue.key, checkpoint);
    for (const done of finishedSteps) logStep(done.nodeId, "done", describeFinished(done.nodeId, done.output));
    finishedSteps = [];
  }

  const runner = createRunner({
    ...services,
    limits,
    onEvent,
    onFailure: (error) => {
      lastFailure = error;
    },
  });

  async function pause(ms, event, message) {
    const waitMs = state.dryRun ? ms : Math.min(ms, Math.max(endsAt - now(), 0));
    log.event("crew", event, `${message} Waiting ${minutes(waitMs)}.`, { waitMs });
    await wait(waitMs);
  }

  async function resumeFrom(checkpoint, input) {
    try {
      return await runner.resume(workflow, { input }, { checkpoint });
    } catch (error) {
      // Omega refused the checkpoint itself. Every step can safely start over.
      run.clearCheckpoint();
      throw new Error(`The saved step can't be used (${error.message}), so this issue starts over`, { cause: error });
    }
  }

  async function runWorkflow() {
    const { issue, base, excerpt, defaultBranch } = state.current;
    lastFailure = null;
    finishedSteps = [];
    const input = { issue, base, excerpt, defaultBranch };
    const checkpoint = run.loadCheckpoint(issue.key);
    const result = checkpoint ? await resumeFrom(checkpoint, input) : await runner.run(workflow, { input });
    if (result.status === "succeeded") return result.output.content;
    throw lastFailure ?? new Error(`Omega ended the workflow as ${result.status}`);
  }

  /** Waits before another try. Returns false when this issue has had its tries, or the night is over. */
  async function waitAfter(error) {
    if (error.kind === "usage_limit" || error.kind === "connection") {
      if (timeIsUp()) return false;
      const isLimit = error.kind === "usage_limit";
      const waitMs = isLimit ? (error.waitMs ?? limits.usageLimitWaitMs) : limits.connectionWaitMs;
      await pause(waitMs, isLimit ? "usage_limit" : "connection_lost", `${error.message}.`);
      return !timeIsUp();
    }
    const waitMs = limits.stepRetryWaitsMs[state.current.failures];
    if (waitMs === undefined) return false;
    state.current.failures += 1;
    run.saveState(state);
    log.event("crew", "step_failed", `${error.message}. Trying this step again in ${Math.round(waitMs / 1000)}s.`, {
      issue: state.current.issue.key,
    });
    await wait(waitMs);
    return true;
  }

  /** The draft an unfinished issue leaves behind, so the report can link it. */
  function openPull() {
    const saved = run.loadCheckpoint(state.current.issue.key);
    return saved?.state.nodes?.publish?.content ?? null;
  }

  async function workOnCurrent() {
    for (;;) {
      try {
        const content = await runWorkflow();
        if (content.status) return content;
        const status = content.decision === "skip" ? "skipped" : "planned";
        return { status, problems: [content.reason || content.instructions] };
      } catch (error) {
        if (!(await waitAfter(error))) return { status: "failed", pull: openPull(), problems: [error.message] };
      }
    }
  }

  function record(issue, outcome) {
    const entry = { ...outcome, issue };
    // Logged first: if the process dies in between, a resume logs it again and the report counts it once.
    log.event("crew", "issue_done", describeOutcome(entry), { outcome: entry });
    state.handled[issue.key] = outcome.status;
    state.current = null;
    run.saveState(state);
    run.clearCheckpoint();
  }

  let defaultBranch;
  let published;

  async function takeNextIssue() {
    defaultBranch ??= await github.defaultBranch();
    published ??= new Set((await github.crewPullRequests()).map((pull) => pull.branch));
    const isNew = ({ key }) => !state.handled[key] && !published.has(`${BRANCH_PREFIX}${key}`);
    const queue = (await sonar.openIssues()).filter(isNew);
    for (const issue of queue.filter(({ file }) => file.startsWith(".github/"))) {
      record(issue, { status: "skipped", problems: ["The crew doesn't edit CI configuration."] });
    }
    const issue = queue.find(isNew);
    if (!issue) return false;
    const base = await repo.fetchBase(defaultBranch);
    const excerpt = await repo.excerpt(base, issue.file, issue.line);
    state.current = { issue, base, excerpt, defaultBranch, failures: 0 };
    run.saveState(state);
    const where = `${issue.severity} ${issue.rule} in ${issue.file}:${issue.line ?? "?"}`;
    log.event("scout", "issue_picked", `Picked ${where} (${queue.length} in the queue)`, { issue: issue.key });
    return true;
  }

  /** An error here is logged as an error. It never ends the run and never counts as an empty queue. */
  async function tryNextIssue() {
    try {
      return (await takeNextIssue()) ? "found" : "empty";
    } catch (error) {
      if (state.dryRun) throw error;
      await pause(limits.connectionWaitMs, "queue_error", `Couldn't read the queue: ${error.message}.`);
      return "error";
    }
  }

  function stopReason() {
    const worked = Object.values(state.handled).filter((status) => status !== "skipped").length;
    if (state.maxIssues !== null && worked >= state.maxIssues) return `Reached --max-issues ${state.maxIssues}`;
    if (!state.dryRun && timeIsUp()) return "The six hours are up";
    return null;
  }

  async function workUntilDone() {
    for (;;) {
      if (state.current) record(state.current.issue, await workOnCurrent());
      const reason = stopReason();
      if (reason) return reason;
      const next = await tryNextIssue();
      if (next === "empty" && state.dryRun) return "No more issues";
      if (next === "empty") await pause(limits.emptyQueueWaitMs, "queue_empty", "No open issues left to work on.");
    }
  }

  return {
    async work() {
      const reason = await workUntilDone();
      if (!state.dryRun) await repo.returnTo(defaultBranch ?? (await github.defaultBranch()));
      log.event("crew", "run_completed", `${reason}. Night shift over.`, { reason });
      state.finished = true;
      run.saveState(state);
    },
  };
}
