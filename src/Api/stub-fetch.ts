// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { errorText, serviceUnavailable } from "./container-errors.ts";
import { scrubPathForLog } from "./server-timing.ts";

const RETRY_DELAY_MS = 250;

export interface FetchStub {
  fetch(request: Request): Promise<Response>;
}

export interface StubFetchOptions {
  /** False when even a GET must not be sent twice. */
  replayReads?: boolean;
  sleep?: (ms: number) => Promise<void>;
  logWarn?: (message: string) => void;
}

/**
 * Sends a request to a Durable Object. Cloudflare can reset the object while a request is on its way, most often around
 * a deploy, and the call then throws. Uncaught, the user gets a bare "error code: 1101" page.
 *
 * A read is sent once more, to a new stub, because the old one can stay broken. Anything else may already have run, so
 * it is never sent twice: it gets a 503 that the web app can explain and offer to retry.
 */
export async function fetchFromStub(
  getStub: () => FetchStub,
  request: Request,
  {
    replayReads = true,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    logWarn = (message) => console.warn(message),
  }: StubFetchOptions = {}
): Promise<Response> {
  const isRead = request.method === "GET" || request.method === "HEAD";
  const attempts = isRead && replayReads && !request.headers.has("upgrade") ? 2 : 1;

  for (let attempt = 1; ; attempt++) {
    try {
      return await getStub().fetch(request);
    } catch (err) {
      const path = scrubPathForLog(new URL(request.url).pathname);
      logWarn(`[worker] object call ${attempt}/${attempts} failed ${request.method} ${path}: ${errorText(err).slice(0, 300)}`);
      // Asking an overloaded object again makes it worse.
      const overloaded = (err as { overloaded?: boolean } | null)?.overloaded === true;
      if (attempt >= attempts || overloaded) {
        return serviceUnavailable("SERVICE_INTERRUPTED", "The service was interrupted, please retry", 5);
      }
    }
    await sleep(RETRY_DELAY_MS);
  }
}
