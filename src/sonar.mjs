/**
 * SonarQube Cloud: the issue queue and the quality gate of a pull request.
 *
 * A failed call always throws. It is never reported as "no issues" or as a passing gate.
 */

import { HttpError, isTransientStatus, sleep, withRetry } from "./retry.mjs";

const BASE_URL = "https://sonarcloud.io/api";
const PAGE_SIZE = 100;
const MAX_RESULTS = 10_000; // SonarQube refuses to page past this.
const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

function severityRank(issue) {
  const rank = SEVERITIES.indexOf(issue.severity);
  return rank === -1 ? SEVERITIES.length : rank;
}

function toIssue(raw) {
  return {
    key: raw.key,
    rule: raw.rule,
    severity: raw.severity,
    type: raw.type,
    message: raw.message,
    file: raw.component.slice(raw.component.indexOf(":") + 1),
    line: raw.line ?? null,
  };
}

async function readJson(response) {
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new HttpError(`SonarQube answered ${response.status}`, {
      status: response.status,
      retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : undefined,
    });
  }
  try {
    return await response.json();
  } catch {
    throw new HttpError("SonarQube sent a response that isn't JSON");
  }
}

export function createSonar({ token, project, log, fetch = globalThis.fetch, wait = sleep, now = Date.now }) {
  async function callOnce(path, params) {
    let response;
    try {
      response = await fetch(`${BASE_URL}${path}?${new URLSearchParams(params)}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new HttpError(`SonarQube could not be reached: ${error.message}`);
    }
    return readJson(response);
  }

  function get(path, params) {
    return withRetry(() => callOnce(path, params), {
      wait,
      isRetryable: (error) => error instanceof HttpError && isTransientStatus(error.status),
      onRetry: ({ error, waitMs }) =>
        log.event("sonar", "api_retry", `${error.message}. Trying again in ${Math.round(waitMs / 1000)}s.`),
    });
  }

  async function allIssues(filter) {
    const issues = new Map();
    for (let page = 1; (page - 1) * PAGE_SIZE < MAX_RESULTS; page += 1) {
      const data = await get("/issues/search", {
        componentKeys: project,
        resolved: "false",
        ps: PAGE_SIZE,
        p: page,
        ...filter,
      });
      if (!Array.isArray(data.issues)) throw new HttpError("SonarQube sent no issue list");
      for (const raw of data.issues) issues.set(raw.key, toIssue(raw));
      const total = data.paging?.total ?? data.total ?? 0;
      if (data.issues.length === 0 || page * PAGE_SIZE >= total) break;
    }
    return [...issues.values()].sort((a, b) => severityRank(a) - severityRank(b));
  }

  /** The gate for one commit of a pull request, or why there is none yet. */
  async function readGate(pullRequest, commit) {
    const { pullRequests } = await get("/project_pull_requests/list", { project });
    const analysis = pullRequests?.find((entry) => entry.key === String(pullRequest));
    if (!analysis) return { status: "pending", reason: "SonarQube hasn't analyzed this pull request" };
    if (analysis.commit?.sha !== commit) {
      return { status: "pending", reason: "SonarQube hasn't analyzed the latest commit" };
    }
    const { projectStatus } = await get("/qualitygates/project_status", {
      projectKey: project,
      pullRequest,
    });
    if (projectStatus?.status === "OK") return { status: "pass", problems: [] };
    if (projectStatus?.status !== "ERROR") {
      return { status: "pending", reason: "SonarQube analyzed the commit but computed no quality gate" };
    }
    const failed = (projectStatus.conditions ?? [])
      .filter((condition) => condition.status === "ERROR")
      .map((c) => `Quality gate: ${c.metricKey} is ${c.actualValue}, limit ${c.errorThreshold}`);
    const issues = await allIssues({ pullRequest });
    const found = issues.slice(0, 20).map((i) => `${i.file}:${i.line ?? "?"} ${i.rule} ${i.message}`);
    return { status: "fail", problems: [...failed, ...found] };
  }

  return {
    openIssues: () => allIssues({}),

    /** Throws when the project doesn't exist. An issue search answers "no issues" for an unknown project. */
    checkProject: () => get("/components/show", { component: project }),

    /** Waits for the gate of exactly this commit. Running out of time is `no_result`, never a pass. */
    async waitForGate({ pullRequest, commit, timeoutMs, pollMs }) {
      const deadline = now() + timeoutMs;
      let reason = "";
      for (;;) {
        try {
          const gate = await readGate(pullRequest, commit);
          if (gate.status !== "pending") return gate;
          reason = gate.reason;
        } catch (error) {
          reason = error.message;
          log.event("sonar", "api_error", `Couldn't read the gate for PR #${pullRequest}: ${reason}`);
        }
        if (now() >= deadline) return { status: "no_result", problems: [reason] };
        await wait(pollMs);
      }
    },
  };
}
