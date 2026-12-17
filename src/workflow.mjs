/**
 * The Omega workflow for one SonarQube issue.
 *
 *   scout -> order -> fix -> test -> publisher -> publish -> gate -> verdict -> ready | reject | hold
 *
 * A failed test run goes straight to `verdict`. When `verdict` says "retry", `checker` writes a repair note
 * and the workflow loops back to `fix`, at most twice.
 *
 * Omega saves a checkpoint after every step. The step that was running when the process died runs again on
 * resume, so each step starts from a known commit and looks for work it has already done.
 */

import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
} from "@future-agi/omega-core";
import { agents, checker, publisher, scout } from "./agents.mjs";
import { BRANCH_PREFIX, MAX_ATTEMPTS } from "./config.mjs";

const ISSUE = `Issue {{input.issue.key}}
Rule: {{input.issue.rule}}
Severity: {{input.issue.severity}} {{input.issue.type}}
File: {{input.issue.file}}, line {{input.issue.line}}
Message: {{input.issue.message}}`;

const MAX_DIFF = 20_000;
const OFF_LIMITS = /^\.github\//;
const ENDINGS = ["ready", "reject", "hold"];

const is = (path, equals) => ({ condition: { path: `output.content.${path}`, equals } });
const use = (name, values) => toolStep(name, name, { arguments: values });

const planSteps = [
  inputStep("input"),
  agentStep("scout", scout, { input: `${ISSUE}\n\nCode:\n{{input.excerpt}}` }),
  use("order", { answer: "{{nodes.scout.content}}" }),
  outputStep("final"),
];

const fixSteps = [
  use("fix", {
    issue: "{{input.issue}}",
    base: "{{input.base}}",
    order: "{{nodes.order.content}}",
    previous: "{{nodes.fix.content}}",
    problems: "{{nodes.verdict.content.problems}}",
    note: "{{nodes.checker.content}}",
  }),
  use("test", { fix: "{{nodes.fix.content}}" }),
  agentStep("publisher", publisher, { input: `${ISSUE}\n\nDiff:\n{{nodes.fix.content.diff}}` }),
  use("publish", {
    issue: "{{input.issue}}",
    defaultBranch: "{{input.defaultBranch}}",
    fix: "{{nodes.fix.content}}",
    text: "{{nodes.publisher.content}}",
  }),
  use("gate", { fix: "{{nodes.fix.content}}", pull: "{{nodes.publish.content}}" }),
  use("verdict", {
    fix: "{{nodes.fix.content}}",
    test: "{{nodes.test.content}}",
    gate: "{{nodes.gate.content}}",
  }),
  agentStep("checker", checker, {
    input: `${ISSUE}\n\nWork order: {{nodes.order.content.instructions}}\n\nProblems: {{nodes.verdict.content.problems}}\n\nDiff:\n{{nodes.fix.content.diff}}`,
  }),
  ...ENDINGS.map((name) =>
    use(name, {
      fix: "{{nodes.fix.content}}",
      pull: "{{nodes.publish.content}}",
      verdict: "{{nodes.verdict.content}}",
    }),
  ),
];

const planEdges = [workflowEdge("input", "scout"), workflowEdge("scout", "order")];

const fixEdges = [
  workflowEdge("order", "fix", is("decision", "fix")),
  workflowEdge("order", "final", is("decision", "skip")),
  workflowEdge("fix", "test"),
  workflowEdge("test", "publisher", is("passed", true)),
  workflowEdge("test", "verdict", is("passed", false)),
  workflowEdge("publisher", "publish"),
  workflowEdge("publish", "gate"),
  workflowEdge("gate", "verdict"),
  ...ENDINGS.map((name) => workflowEdge("verdict", name, is("decision", name))),
  workflowEdge("verdict", "checker", is("decision", "retry")),
  // `verdict` ends the loop by not choosing "retry". maxPasses is the ceiling if it ever didn't.
  workflowLoopEdge("checker", "fix", {
    until: { path: "output.content", exists: false },
    maxPasses: MAX_ATTEMPTS,
  }),
  ...ENDINGS.map((name) => workflowEdge(name, "final")),
];

/** A dry run stops after the work order, before anything can be edited. */
export function issueWorkflow({ dryRun }) {
  return defineWorkflow({
    id: dryRun ? "plan-issue" : "fix-issue",
    name: dryRun ? "Plan one issue" : "Fix one issue",
    steps: dryRun ? planSteps : [...planSteps, ...fixSteps],
    edges: dryRun ? [...planEdges, workflowEdge("order", "final")] : [...planEdges, ...fixEdges],
  }).workflow;
}

/** Reads Scout's JSON. Text that isn't JSON is still a usable work order, because the issue goes with it. */
export function readOrder(answer) {
  const json = answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1);
  try {
    const { decision, reason = "", instructions = "" } = JSON.parse(json);
    return { decision: decision === "skip" ? "skip" : "fix", reason, instructions };
  } catch {
    return { decision: "fix", reason: "", instructions: answer };
  }
}

/**
 * The one place that decides. Only passing tests and a passing gate, both for this attempt's commit, make a
 * fix ready. Without a gate result the pull request is held for a person.
 */
export function decide({ fix, test, gate }) {
  const failed = (problems) => ({ decision: fix.attempt < MAX_ATTEMPTS ? "retry" : "reject", problems });
  if (test?.commit !== fix.commit || test.passed !== true) return failed(test?.problems ?? ["No test result"]);
  if (gate?.commit !== fix.commit) return { decision: "hold", problems: ["No gate result for this commit"] };
  if (gate.status === "pass") return { decision: "ready", problems: [] };
  if (gate.status === "fail") return failed(gate.problems);
  return { decision: "hold", problems: gate.problems };
}

function fixPrompt({ issue, order, problems, note }) {
  const parts = [
    "Fix one SonarQube issue in this repository by editing files.",
    `Rule: ${issue.rule}\nFile: ${issue.file}\nLine: ${issue.line ?? "not given"}\nMessage: ${issue.message}`,
    `Work order: ${order.instructions || "Make the smallest change that resolves the issue."}`,
    "Keep the change small and keep behavior the same. Don't weaken or delete tests, don't add suppression comments, and don't touch .github. You can't run commands; the crew runs the tests next.",
  ];
  if (problems?.length) {
    parts.push(`Your earlier change is still in place but was rejected:\n${problems.join("\n")}`);
    if (note) parts.push(`Checker's note: ${note}`);
  }
  return parts.join("\n\n");
}

function pullRequestText(text, issue) {
  const [first, ...rest] = text.trim().split("\n");
  const title = first.replaceAll(/[#*]/g, "").trim().slice(0, 90) || `Fix ${issue.rule} in ${issue.file}`;
  const body = [
    rest.join("\n").trim(),
    `**SonarQube issue:** \`${issue.key}\` (${issue.rule}, ${issue.severity}) in \`${issue.file}\`\n> ${issue.message}`,
    "Opened by the Night Shift crew. Tirion made the change and the test suite passed. This stays a draft until SonarQube's quality gate passes, and only a person merges it.",
  ];
  return { title, body: body.filter(Boolean).join("\n\n") };
}

function lastLines(text, count = 40) {
  return text.trimEnd().split("\n").slice(-count).join("\n").slice(-4000);
}

function closingComment(fix, verdict) {
  const problems = verdict.problems.map((problem) => `    ${problem.replaceAll("\n", "\n    ")}`);
  return [
    `Closed by the Night Shift crew: the fix still failed its checks after ${fix.attempt} attempts.`,
    problems.join("\n"),
  ].join("\n\n");
}

function createSteps({ repo, github, sonar, tirion, runWorker, npmBin, limits }) {
  return {
    order: ({ answer }) => readOrder(answer),

    async fix({ issue, base, order, previous, problems, note }) {
      const attempt = (previous?.attempt ?? 0) + 1;
      const branch = `${BRANCH_PREFIX}${issue.key}`;
      const start = previous?.commit ?? base;
      await repo.checkout(branch, start);
      const { summary, session } = await tirion.edit(fixPrompt({ issue, order, problems, note }), repo.path);
      const made = await repo.commitAll(branch, `fix: ${issue.rule} in ${issue.file} (attempt ${attempt})`);
      const commit = made ?? start;
      return {
        attempt,
        branch,
        commit,
        changed: made !== null,
        files: await repo.changedFiles(base, commit),
        diff: (await repo.diff(base, commit)).slice(0, MAX_DIFF),
        summary: summary.slice(0, 1000),
        session,
      };
    },

    async test({ fix }) {
      const fail = (...problems) => ({ commit: fix.commit, passed: false, problems });
      if (!fix.changed) return fail("Tirion made no change");
      const blocked = fix.files.filter((file) => OFF_LIMITS.test(file));
      if (blocked.length > 0) return fail(`These files are off limits: ${blocked.join(", ")}`);
      await repo.checkout(fix.branch, fix.commit);
      const run = await runWorker({
        name: "tests",
        command: npmBin,
        args: ["test"],
        cwd: repo.path,
        timeoutMs: limits.testTimeoutMs,
      });
      if (run.timedOut) return fail("The tests ran out of time", lastLines(run.stdout));
      if (run.exitCode !== 0) {
        return fail(`The tests failed with exit code ${run.exitCode}`, lastLines(`${run.stdout}\n${run.stderr}`));
      }
      return { commit: fix.commit, passed: true, problems: [] };
    },

    async publish({ issue, defaultBranch, fix, text }) {
      await repo.push(fix.branch, fix.commit);
      const { number, url, reused } = await github.ensureDraft({
        branch: fix.branch,
        base: defaultBranch,
        ...pullRequestText(text, issue),
      });
      return { number, url, reused };
    },

    async gate({ fix, pull }) {
      const result = await sonar.waitForGate({
        pullRequest: pull.number,
        commit: fix.commit,
        timeoutMs: limits.gateTimeoutMs,
        pollMs: limits.gatePollMs,
      });
      return { status: result.status, problems: result.problems, commit: fix.commit };
    },

    verdict: decide,

    async ready({ fix, pull }) {
      await github.markReady(pull.number, fix.commit);
      return { status: "ready", pull, attempts: fix.attempt, problems: [] };
    },

    async reject({ fix, pull, verdict }) {
      if (pull) await github.close(pull.number, closingComment(fix, verdict));
      return { status: "rejected", pull: pull ?? null, attempts: fix.attempt, problems: verdict.problems };
    },

    /** No gate result. The pull request stays a draft for a person to look at. */
    hold: ({ fix, pull, verdict }) => ({
      status: "no_gate_result",
      pull,
      attempts: fix.attempt,
      problems: verdict.problems,
    }),
  };
}

/**
 * Builds a runner. `onFailure` receives the original error of a failed step, because Omega passes on only
 * a masked one.
 */
export function createRunner({ onEvent, onFailure, ...services }) {
  const reporting = (call) => async (input) => {
    try {
      return await call(input);
    } catch (error) {
      onFailure(error);
      throw error;
    }
  };
  const tools = new ToolRegistry();
  for (const [name, execute] of Object.entries(createSteps(services))) {
    tools.register(
      tool({
        name,
        description: `The ${name} step of the crew`,
        inputSchema: { type: "object", properties: {}, additionalProperties: true },
        execute: reporting(execute),
      }),
    );
  }
  const { model } = services.tirion;
  const provider = { ...model, generate: reporting((request) => model.generate(request)) };
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(provider) });
  // Every step is safe to run twice, so Omega needs no journal of tool calls.
  return new AgentWorkflowRunner({ runtime, agents, onEvent, journal: false });
}
