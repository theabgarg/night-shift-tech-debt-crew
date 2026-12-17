/**
 * Retry with exponential backoff, shared by the SonarQube and GitHub clients.
 */

import { setTimeout as delay } from "node:timers/promises";

const MAX_WAIT_MS = 60_000;

export const sleep = (ms) => delay(ms);

/** A failed HTTP call. `status` is 0 when no response arrived. */
export class HttpError extends Error {
  constructor(message, { status = 0, retryAfterMs } = {}) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isTransientStatus(status) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export async function withRetry(call, { isRetryable, onRetry, wait = sleep, attempts = 5, baseMs = 1000 }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      const waitMs = Math.min(error.retryAfterMs ?? baseMs * 2 ** (attempt - 1), MAX_WAIT_MS);
      onRetry?.({ error, attempt, waitMs });
      await wait(waitMs);
    }
  }
}
