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
  defaultSleep,
} from "./ready-budget.ts";
import { scrubPathForLog } from "./server-timing.ts";

/** Response header added when a pre-dispatch V2 503 fell back to V1. */
export const AUTH_POOL_HEADER = "x-accountgo-auth-pool";
export const AUTH_POOL_V1_FALLBACK = "v1-fallback";

/** Maximum request body buffered for public auth routing. Same cap as every `/api/auth` write. */
export const MAX_AUTH_FALLBACK_BODY_BYTES = MAX_AUTH_REQUEST_BODY_BYTES;

export interface FetchStub {
  fetch(request: Request): Promise<Response>;
}

export interface RoutePublicAuthOptions {
  request: Request;
  url: URL;
  getV2Stub: () => FetchStub;
  getV1Stub: () => FetchStub;
  maxFallbackBodyBytes?: number;
  logWarn?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

async function readAuthBody(
  request: Request,
  maxBytes: number
): Promise<ArrayBuffer | null> {
  const buffered = await bufferRequest(request.url, request, new Headers(request.headers), {
    maxBytes,
  });
  return buffered.body;
}

async function readUnavailableCode(res: Response): Promise<{ code: string; response: Response }> {
  const text = await res.text();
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
  headers.delete(READY_BUDGET_HEADER);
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
    maxFallbackBodyBytes = MAX_AUTH_FALLBACK_BODY_BYTES,
    logWarn = (msg) => console.warn(msg),
    now = Date.now,
    sleep = defaultSleep,
  } = opts;

  let body: ArrayBuffer | null;
  try {
    body = await readAuthBody(request, maxFallbackBodyBytes);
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
  let lastCode = "UNKNOWN";
  let lastUnavailable: Response | null = null;
  let lastFromV1 = false;

  const finishFallbackLog = () => {
    if (!usedV1) return;
    logWarn(
      `[worker] auth fallback path=${scrubPathForLog(url.pathname)} code=${lastCode} attempts=${attempts} waitedMs=${Math.max(0, now() - startedAt)}`
    );
  };

  while (now() < deadlineAt) {
    const roundStarted = now();
    for (const pool of ["v2", "v1"] as const) {
      if (lastUnavailable && now() >= deadlineAt) break;
      const remaining = deadlineAt - now();
      if (remaining <= 0) break;
      const budgetMs = Math.max(1, Math.min(AUTH_POOL_ATTEMPT_BUDGET_MS, remaining));
      let res: Response;
      if (pool === "v2") {
        const v2Stub = getV2Stub();
        try {
          res = await v2Stub.fetch(poolRequest(request, body, pool, budgetMs));
        } catch (err) {
          // A thrown stub.fetch() does not prove the DO never dispatched. Do not replay.
          logWarn(
            `[worker] auth V2 stub error path=${scrubPathForLog(url.pathname)}: ${errorText(err)}`
          );
          return serviceUnavailable(
            "SERVICE_INTERRUPTED",
            "Upstream authentication error, please retry",
            5
          );
        }
      } else {
        res = await getV1Stub().fetch(poolRequest(request, body, pool, budgetMs));
      }
      attempts++;
      if (pool === "v1") usedV1 = true;
      if (!isNotDispatchedUnavailable(res)) {
        finishFallbackLog();
        return pool === "v1" ? withFallbackHeader(res) : res;
      }
      const unavailable = await readUnavailableCode(res);
      lastCode = unavailable.code;
      lastUnavailable = unavailable.response;
      lastFromV1 = pool === "v1";
    }

    if (now() >= deadlineAt) break;
    const roundElapsed = now() - roundStarted;
    if (roundElapsed < AUTH_FALLBACK_MIN_ROUND_MS) {
      const waitMs = Math.min(
        AUTH_FALLBACK_MIN_ROUND_MS - roundElapsed,
        Math.max(0, deadlineAt - now())
      );
      if (waitMs > 0) await sleep(waitMs);
    }
  }

  finishFallbackLog();
  if (!lastUnavailable) {
    return serviceUnavailable(
      "SERVICE_STARTING",
      "Service is starting up, please retry in a few seconds",
      5,
      { notDispatched: true }
    );
  }
  return lastFromV1 ? withFallbackHeader(lastUnavailable) : lastUnavailable;
}
