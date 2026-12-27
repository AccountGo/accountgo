// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { CAPACITY_POOL_HEADER } from "./container-capacity.ts";
import {
  errorText,
  isNotDispatchedUnavailable,
  serviceUnavailable,
} from "./container-errors.ts";
import {
  MAX_AUTH_REQUEST_BODY_BYTES,
  PayloadTooLargeError,
  bufferRequest,
  payloadTooLargeResponse,
} from "./container-proxy.ts";
import {
  AUTH_FALLBACK_DEADLINE_MS,
  AUTH_FALLBACK_MIN_ROUND_MS,
  AUTH_POOL_ATTEMPT_BUDGET_MS,
  READY_BUDGET_HEADER,
} from "./ready-budget.ts";
import { scrubPathForLog } from "./server-timing.ts";

/** Response header added when a pre-dispatch V2 503 fell back to V1. */
export const AUTH_POOL_HEADER = "x-accountgo-auth-pool";
export const AUTH_POOL_V1_FALLBACK = "v1-fallback";

export interface FetchStub {
  fetch(request: Request): Promise<Response>;
}

export interface RoutePublicAuthOptions {
  request: Request;
  url: URL;
  getV2Stub: () => FetchStub;
  getV1Stub: () => FetchStub;
  logWarn?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const startingUp = (): Response =>
  serviceUnavailable("SERVICE_STARTING", "Service is starting up, please retry in a few seconds", 5, {
    notDispatched: true,
  });

/**
 * Reads a marked 503 for its code and in case it is the final answer. The marker already proves the
 * request was never sent, so an unreadable body loses only the code.
 */
async function readUnavailable(res: Response): Promise<{ code: string; response: Response }> {
  const text = await res.text().catch(() => null);
  if (text === null) return { code: "UNKNOWN", response: startingUp() };
  let code = "UNKNOWN";
  try {
    const parsed = JSON.parse(text) as { code?: unknown } | null;
    if (parsed && typeof parsed.code === "string" && parsed.code.length > 0) {
      code = parsed.code;
    }
  } catch {
    // Body may not be JSON; fall back to unknown code.
  }
  return {
    code,
    response: new Response(text, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    }),
  };
}

function withFallbackHeader(res: Response): Response {
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  headers.set(AUTH_POOL_HEADER, AUTH_POOL_V1_FALLBACK);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function poolRequest(
  request: Request,
  body: ArrayBuffer | null,
  pool: "v2" | "v1",
  budgetMs: number
): Request {
  const headers = new Headers(request.headers);
  headers.set(READY_BUDGET_HEADER, String(budgetMs));
  if (pool === "v2") {
    headers.set(CAPACITY_POOL_HEADER, "paid");
  } else {
    headers.delete(CAPACITY_POOL_HEADER);
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
    redirect: "manual",
  });
}

/**
 * Routes a public pre-workspace auth request to the V2 paid pool when `auth_capacity` is enabled.
 * Alternates V2 and V1 with a short readiness budget until one answers or the deadline passes.
 * Continues only after a marked not-dispatched 503. Bodies over the auth cap return 413 first.
 */
export async function routePublicAuthRequest(opts: RoutePublicAuthOptions): Promise<Response> {
  const {
    request,
    url,
    getV2Stub,
    getV1Stub,
    logWarn = (msg) => console.warn(msg),
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = opts;

  let body: ArrayBuffer | null;
  try {
    ({ body } = await bufferRequest(request.url, request, request.headers, {
      maxBytes: MAX_AUTH_REQUEST_BODY_BYTES,
    }));
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return payloadTooLargeResponse(err);
    }
    throw err;
  }

  const startedAt = now();
  const deadlineAt = startedAt + AUTH_FALLBACK_DEADLINE_MS;
  let attempts = 0;
  let usedV1 = false;
  let last = { code: "UNKNOWN", response: startingUp() };
  let lastFromV1 = false;

  const finishFallbackLog = () => {
    if (!usedV1) return;
    logWarn(
      `[worker] auth fallback path=${scrubPathForLog(url.pathname)} code=${last.code} attempts=${attempts} waitedMs=${Math.max(0, now() - startedAt)}`
    );
  };

  while (now() < deadlineAt) {
    const roundStarted = now();
    for (const pool of ["v2", "v1"] as const) {
      const remaining = deadlineAt - now();
      if (remaining <= 0) break;
      const budgetMs = Math.min(AUTH_POOL_ATTEMPT_BUDGET_MS, remaining);
      let res: Response;
      try {
        const stub = pool === "v2" ? getV2Stub() : getV1Stub();
        res = await stub.fetch(poolRequest(request, body, pool, budgetMs));
      } catch (err) {
        // Getting or calling a stub can throw after the request may already be running.
        // Do not replay on the other pool.
        logWarn(
          `[worker] auth ${pool === "v2" ? "V2" : "V1"} stub error path=${scrubPathForLog(url.pathname)}: ${errorText(err)}`
        );
        return serviceUnavailable(
          "SERVICE_INTERRUPTED",
          "Upstream authentication error, please retry",
          5
        );
      }
      attempts++;
      if (pool === "v1") usedV1 = true;
      if (!isNotDispatchedUnavailable(res)) {
        finishFallbackLog();
        return pool === "v1" ? withFallbackHeader(res) : res;
      }
      last = await readUnavailable(res);
      lastFromV1 = pool === "v1";
    }

    const waitMs = Math.min(roundStarted + AUTH_FALLBACK_MIN_ROUND_MS, deadlineAt) - now();
    if (waitMs > 0) await sleep(waitMs);
  }

  finishFallbackLog();
  return lastFromV1 ? withFallbackHeader(last.response) : last.response;
}
