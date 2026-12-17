/**
 * GitHub: the crew's pull requests, on one repository, with GITHUB_TOKEN.
 */

import { Octokit } from "@octokit/rest";
import { BRANCH_PREFIX } from "./config.mjs";
import { isTransientStatus, sleep, withRetry } from "./retry.mjs";

const PROBE_BRANCH = "night-shift-permission-probe-does-not-exist";
const MARK_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

function isRetryable(error) {
  const headers = error.response?.headers ?? {};
  const rateLimited =
    error.status === 403 && (headers["x-ratelimit-remaining"] === "0" || headers["retry-after"] !== undefined);
  return rateLimited || (error.status !== undefined && isTransientStatus(error.status));
}

const summary = (pull) => ({ number: pull.number, url: pull.html_url, branch: pull.head.ref, state: pull.state });

/** Octokit prints every failed request. The crew reports errors itself, and the permission check expects one. */
const createOctokit = (token) =>
  new Octokit({ auth: token, log: { debug() {}, info() {}, warn: console.warn, error() {} } });

export function createGitHub({ token, owner, repo, log, octokit = createOctokit(token), wait = sleep }) {
  const target = { owner, repo };
  const call = (request) =>
    withRetry(request, {
      wait,
      isRetryable,
      onRetry: ({ error, waitMs }) =>
        log.event("github", "api_retry", `GitHub: ${error.message}. Trying again in ${Math.round(waitMs / 1000)}s.`),
    });

  async function findPull(branch) {
    const { data } = await call(() =>
      octokit.rest.pulls.list({ ...target, head: `${owner}:${branch}`, state: "all", per_page: 10 }),
    );
    return data.find((pull) => pull.state === "open") ?? data[0];
  }

  async function getPull(number) {
    const { data } = await call(() => octokit.rest.pulls.get({ ...target, pull_number: number }));
    return data;
  }

  return {
    async defaultBranch() {
      const { data } = await call(() => octokit.rest.repos.get(target));
      return data.default_branch;
    },

    /**
     * Asks for a pull request from a branch that doesn't exist. GitHub checks permission first, so a token
     * that may open pull requests gets 422 and one that may not gets 403 or 404. Nothing is created.
     */
    async canOpenPullRequests(base) {
      try {
        await octokit.rest.pulls.create({ ...target, head: PROBE_BRANCH, base, title: "Permission check" });
        return false;
      } catch (error) {
        if (error.status === 422) return true;
        if (error.status === 401 || error.status === 403 || error.status === 404) return false;
        throw error;
      }
    },

    /** Every pull request the crew has opened, whatever its state. */
    async crewPullRequests() {
      const pulls = await call(() =>
        octokit.paginate(octokit.rest.pulls.list, { ...target, state: "all", per_page: 100 }),
      );
      return pulls.filter((pull) => pull.head.ref.startsWith(BRANCH_PREFIX)).map(summary);
    },

    /** Opens a draft, or returns the one this branch already has. */
    async ensureDraft({ branch, base, title, body }) {
      const existing = await findPull(branch);
      if (existing?.state === "open") return { ...summary(existing), reused: true };
      if (existing) throw new Error(`PR #${existing.number} for ${branch} was already closed`);
      const { data } = await call(() =>
        octokit.rest.pulls.create({ ...target, head: branch, base, title, body, draft: true }),
      );
      return { ...summary(data), reused: false };
    },

    /** Marks the draft ready, but only while it still points at the commit SonarQube passed. */
    async markReady(number, commit) {
      const pull = await getPull(number);
      if (pull.state !== "open") throw new Error(`PR #${number} is closed`);
      if (pull.head.sha !== commit) throw new Error(`PR #${number} no longer points at the checked commit`);
      if (pull.draft) await call(() => octokit.graphql(MARK_READY, { id: pull.node_id }));
    },

    async close(number, comment) {
      const pull = await getPull(number);
      if (pull.state !== "open") return;
      await call(() => octokit.rest.issues.createComment({ ...target, issue_number: number, body: comment }));
      await call(() => octokit.rest.pulls.update({ ...target, pull_number: number, state: "closed" }));
    },
  };
}
