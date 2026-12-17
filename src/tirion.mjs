/**
 * Tirion, used in two ways:
 *   - as the Fixer, the only thing that edits the target repo
 *   - as the model behind the Omega agents, with every tool turned off
 *
 * Both run `tirion --prompt` with the model Tirion is set up with.
 */

const READ_AND_EDIT = ["read_slice", "grep", "glob", "apply_patch", "write_file"];
const USAGE_LIMIT =
  /quota|stated reset|usage.?limit|limit reached|rate.?limit|too many requests|spend.?limit|credit.?balance/i;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

export const MODEL_ID = "tirion";

/** `kind` is usage_limit, connection, timeout, permission or failed. */
export class TirionError extends Error {
  constructor(kind, message, waitMs) {
    super(message);
    this.kind = kind;
    this.waitMs = waitMs;
  }
}

/** Reads "resets in 2h 14m" as milliseconds. */
export function parseResetWait(text) {
  const match = /resets? in ([\d\sa-z,]+)/i.exec(text);
  if (!match) return undefined;
  const parts = [...match[1].matchAll(/(\d{1,6})\s?([dhms])/gi)];
  const total = parts.reduce((sum, [, amount, unit]) => sum + Number(amount) * UNIT_MS[unit.toLowerCase()], 0);
  return total > 0 ? total : undefined;
}

function parseResult(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function classify(run, result, message) {
  if (result?.exit_classification === "connection_lost") return "connection";
  if (USAGE_LIMIT.test(message)) return "usage_limit";
  if (run.timedOut || result?.exit_classification === "cancelled") return "timeout";
  if (result?.exit_classification === "permission_fail") return "permission";
  return "failed";
}

/** Returns the result of a completed run. Anything else throws, so unfinished work never looks done. */
export function readRun(run) {
  const result = parseResult(run.stdout);
  if (run.exitCode === 0 && result?.outcome?.status === "completed") return result;
  const message = [result?.error, result?.outcome?.reason, run.stderr.trim()].filter(Boolean).join(" | ");
  const kind = classify(run, result, message);
  const detail = message.slice(0, 400) || `exit code ${run.exitCode}`;
  throw new TirionError(kind, `Tirion ${kind.replace("_", " ")}: ${detail}`, parseResetWait(message));
}

function textOf(content) {
  if (typeof content === "string") return content;
  return content.map((part) => part.text ?? "").join("\n");
}

export function createTirion({ bin, runWorker, agentFolder, limits, vortex = false }) {
  async function prompt({ name, text, cwd, timeoutMs, flags }) {
    const args = [
      ...["--prompt", "-", "--format", "result-json", "--quiet"],
      ...["--access", "workspace", "--prompt-permission-mode", "fail-on-ask"],
      ...["--no-subagents", "--no-memory-auto-save"],
      ...["--timeout", String(Math.round(timeoutMs / 1000))],
      ...flags,
    ];
    // Tirion stops itself at --timeout. The worker's limit is a little later, in case it can't.
    return readRun(
      await runWorker({ name, command: bin, args, stdin: text, cwd, timeoutMs: timeoutMs + 30_000 }),
    );
  }

  return {
    /** Edits files in the target repo. No shell, no web and no GitHub access. */
    async edit(text, cwd) {
      const tools = vortex ? [...READ_AND_EDIT, "vortex_*"] : READ_AND_EDIT;
      const result = await prompt({
        name: "tirion-fixer",
        text,
        cwd,
        timeoutMs: limits.fixTimeoutMs,
        flags: ["--mode", "build", "--max-model-requests", "40", ...tools.flatMap((tool) => ["--allow-tool", tool])],
      });
      return { summary: result.final_text ?? "", session: result.session_id ?? null };
    },

    /** The Omega model provider. It answers in text only. */
    model: {
      id: MODEL_ID,
      supports: ["text"],
      async generate({ messages }) {
        const text = messages.map((message) => `[${message.role}]\n${textOf(message.content)}`).join("\n\n");
        const result = await prompt({
          name: "tirion-agent",
          text,
          cwd: agentFolder,
          timeoutMs: limits.agentTimeoutMs,
          flags: ["--mode", "ask", "--ephemeral", "--max-model-requests", "2", "--deny-tool", "*"],
        });
        if (!result.final_text?.trim()) throw new TirionError("failed", "Tirion gave an empty answer");
        return { content: result.final_text.trim() };
      },
    },
  };
}
