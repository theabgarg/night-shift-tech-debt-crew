/**
 * Discord: posts the morning report to one channel, through its webhook.
 *
 * Anyone who has the webhook URL can post to the channel, so no error here contains it.
 */

import { HttpError, isTransientStatus, sleep, withRetry } from "./retry.mjs";

const HOST = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/;
const PATH = "/api/webhooks/";
const TIMEOUT_MS = 10_000;

function isWebhookUrl(text) {
  const url = URL.parse(text);
  return url !== null && url.protocol === "https:" && HOST.test(url.host) && url.pathname.startsWith(PATH);
}

function toError({ status, headers }) {
  if (status === 401 || status === 404) {
    return new HttpError("The Discord webhook no longer exists. Create a new one and put its URL in DISCORD_WEBHOOK_URL", { status });
  }
  const retryAfter = Number(headers.get("retry-after"));
  return new HttpError(`Discord answered ${status}`, {
    status,
    retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : undefined,
  });
}

export function createDiscord({ webhookUrl, fetch = globalThis.fetch, wait = sleep, onRetry }) {
  async function callOnce(request) {
    let response;
    try {
      response = await fetch(webhookUrl, { ...request, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      // The original error can contain the URL, so its text is left out.
      throw new HttpError("Discord could not be reached. Check your internet connection");
    }
    if (!response.ok) throw toError(response);
  }

  async function call(request) {
    if (!isWebhookUrl(webhookUrl)) {
      throw new Error("DISCORD_WEBHOOK_URL isn't a Discord webhook URL. Copy it again from the channel's settings, under Integrations");
    }
    await withRetry(() => callOnce(request), {
      wait,
      onRetry,
      isRetryable: (error) => error instanceof HttpError && isTransientStatus(error.status),
    });
  }

  return {
    /** Throws when the webhook can't be used. Reading its details posts nothing. */
    check: () => call({ method: "GET" }),

    send: (message) =>
      call({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message) }),
  };
}
