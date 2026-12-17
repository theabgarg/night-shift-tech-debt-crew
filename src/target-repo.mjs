/**
 * Git work in the target repo.
 *
 * Files are only reset or cleaned on the crew's own branches, so a person's uncommitted work is never lost.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BRANCH_PREFIX, SetupError } from "./config.mjs";

const run = promisify(execFile);
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|WEBHOOK|API_?KEY|PRIVATE_?KEY/i;

/** The environment without secrets, set up so git fails instead of asking a question. */
export function gitEnvironment(env = process.env) {
  const safe = Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
  return { ...safe, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
}

function assertCrewBranch(branch) {
  if (!branch.startsWith(BRANCH_PREFIX)) throw new Error(`Refusing to change ${branch}: not a crew branch`);
}

export function createTargetRepo({ path, gitBin, exec = run }) {
  async function git(...args) {
    try {
      const { stdout } = await exec(gitBin, args, {
        cwd: path,
        env: gitEnvironment(),
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120_000,
      });
      return stdout.trimEnd();
    } catch (error) {
      const detail = (error.stderr || error.message).trim().slice(0, 400);
      throw new Error(`git ${args[0]} failed: ${detail}`, { cause: error });
    }
  }

  const currentBranch = () => git("rev-parse", "--abbrev-ref", "HEAD");
  const isDirty = async () => (await git("status", "--porcelain")) !== "";

  /** Drops a half-finished edit, but only one the crew made. */
  async function discardCrewEdit() {
    if (!(await isDirty())) return false;
    const branch = await currentBranch();
    if (!branch.startsWith(BRANCH_PREFIX)) {
      throw new SetupError(`${path} has uncommitted changes on ${branch}. Commit or move them first.`);
    }
    await git("reset", "--hard", "HEAD");
    await git("clean", "-fd");
    return true;
  }

  return {
    path,
    currentBranch,
    isDirty,
    discardCrewEdit,

    /** "owner/repo" of origin, or null when origin isn't on GitHub. */
    async originSlug() {
      const url = await git("remote", "get-url", "origin");
      const match = /github\.com[:/]([^/]+\/[^/]+)$/.exec(url.replace(/\.git$/, ""));
      return match ? match[1] : null;
    },

    /** Fetches and returns the newest commit of the default branch. */
    async fetchBase(defaultBranch) {
      await git("fetch", "--quiet", "origin", defaultBranch);
      return git("rev-parse", "FETCH_HEAD");
    },

    /** Puts a clean checkout of `commit` on the crew branch, whatever state a crash left behind. */
    async checkout(branch, commit) {
      assertCrewBranch(branch);
      await discardCrewEdit();
      await git("checkout", "--quiet", "-B", branch, commit);
    },

    /** Commits every edit on the crew branch. Returns the new commit, or null when nothing changed. */
    async commitAll(branch, message) {
      assertCrewBranch(branch);
      if ((await currentBranch()) !== branch) throw new Error(`Expected to be on ${branch}`);
      await git("add", "-A");
      if (!(await isDirty())) return null;
      await git("commit", "--quiet", "-m", message);
      return git("rev-parse", "HEAD");
    },

    /** Whether git has a name and email to commit with. */
    async hasIdentity() {
      try {
        await git("var", "GIT_COMMITTER_IDENT");
        return true;
      } catch {
        return false;
      }
    },

    /** Asks the server whether a crew branch could be pushed. Nothing is sent. */
    async checkPush() {
      await git("push", "--dry-run", "--no-verify", "--quiet", "origin", `HEAD:refs/heads/${BRANCH_PREFIX}check`);
    },

    async changedFiles(base, commit) {
      const output = await git("diff", "--name-only", "--no-renames", base, commit);
      return output === "" ? [] : output.split("\n");
    },

    diff: (base, commit) => git("diff", base, commit),

    /** Pushes one commit to its crew branch. Pushing the same commit again changes nothing. */
    async push(branch, commit) {
      assertCrewBranch(branch);
      const ref = `refs/heads/${branch}`;
      const remote = (await git("ls-remote", "origin", ref)).split("\t")[0];
      if (remote === commit) return;
      await git("push", "--quiet", `--force-with-lease=${ref}:${remote}`, "origin", `${commit}:${ref}`);
    },

    /** Numbered lines around an issue, or an empty string when the file can't be read. */
    async excerpt(commit, file, line, around = 25) {
      let text;
      try {
        text = await git("show", `${commit}:${file}`);
      } catch {
        return "";
      }
      const first = Math.max((line ?? 1) - around, 1);
      const lines = text.split("\n").slice(first - 1, first + around * 2);
      return lines.map((content, index) => `${first + index}: ${content}`).join("\n");
    },

    async returnTo(defaultBranch) {
      await discardCrewEdit();
      await git("checkout", "--quiet", defaultBranch);
    },
  };
}
