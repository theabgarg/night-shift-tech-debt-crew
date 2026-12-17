/**
 * The words the run log uses for each workflow step and outcome.
 */

const OWNERS = {
  scout: "scout",
  order: "scout",
  fix: "fixer",
  test: "checker",
  gate: "checker",
  verdict: "checker",
  checker: "checker",
};

const STARTS = {
  scout: "Reading the issue",
  fix: "Handing the work order to Tirion",
  test: "Running the test suite",
  publisher: "Writing the pull request text",
  publish: "Pushing the branch and opening a draft PR",
  gate: "Waiting for SonarQube to analyze the PR",
  checker: "Writing a repair note for the Fixer",
  ready: "Marking the PR ready for review",
  reject: "Giving up on this fix",
  hold: "Leaving the PR for a person",
};

const GATES = {
  pass: () => "SonarQube quality gate: PASSED",
  fail: (problem) => `SonarQube quality gate: FAILED. ${problem}`,
  no_result: (problem) => `No quality gate result: ${problem}. Not counted as a pass.`,
};

const FINISHES = {
  order: ({ decision, reason }) => `Work order: ${decision}. ${reason}`.trim(),
  fix: ({ attempt, changed, files }) =>
    `Attempt ${attempt}: ${changed ? `Tirion changed ${files.join(", ")}` : "Tirion made no change"}`,
  test: ({ passed, problems }) => (passed ? "Tests passed" : `Check failed: ${problems[0]}`),
  publish: ({ number, url, reused }) => `Draft PR #${number} ${reused ? "updated" : "opened"}: ${url}`,
  gate: ({ status, problems }) => GATES[status](problems[0] ?? "No details given"),
  verdict: ({ decision }) => `Verdict: ${decision}`,
};

const OUTCOMES = {
  ready: "Ready for review",
  rejected: "Not fixed",
  no_gate_result: "Needs a person, no quality gate result",
  skipped: "Skipped",
  failed: "Couldn't finish",
  planned: "Would fix",
};

export const ownerOf = (step) => OWNERS[step] ?? "publisher";
export const describeStart = (step) => STARTS[step];
export const describeFinished = (step, output) => FINISHES[step]?.(output.content);

export function describeOutcome({ issue, status, pull, problems = [] }) {
  const link = pull ? ` (PR #${pull.number})` : "";
  const reason = problems[0] ? `. ${problems[0]}` : "";
  return `${OUTCOMES[status]}: ${issue.rule} in ${issue.file}${link}${reason}`;
}
