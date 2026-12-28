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
  FREE_POOL_FIRST_BUDGET_MS,
  READY_BUDGET_HEADER,
} from "./ready-budget.ts";
import { scrubPathForLog } from "./server-timing.ts";

/** Response header added when a pre-dispatch V2 503 fell back to V1 for an auth request. */
export const AUTH_POOL_HEADER = "x-accountgo-auth-pool";
export const AUTH_POOL_V1_FALLBACK = "v1-fallback";
/** Response header added when V2 answered a request that belongs on V1, because V1 was still starting. */
export const FREE_POOL_HEADER = "x-accountgo-free-pool";
export const FREE_POOL_V2_FALLBACK = "v2-fallback";

export interface FetchStub {
  fetch(request: Request): Promise<Response>;
}

export interface PoolFallbackOptions {
  request: Request;
  url: URL;
  getV2Stub: () => FetchStub;
  getV1Stub: () => FetchStub;
  logWarn?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type Pool = "v1" | "v2";

interface PoolPlan {
  /** Used in logs and in the message for a stub failure. */
  name: "auth" | "free";
  order: readonly [Pool, Pool];
  /** The pool this traffic doesn't normally use; its answers are logged and carry the header. */
  fallback: Pool;
  fallbackHeader: readonly [name: string, value: string];
  /** Readiness budget for the very first attempt. */
  firstBudgetMs: number;
  /** Called after every attempt, with whether that pool's container was ready. */
  onAttempt?: (pool: Pool, ready: boolean) => void;
}

/**
 * Remembers, per Worker isolate, that V1 was still starting, so the next requests go straight to V2 instead of
 * each spending the first budget on V1 again. After the window one request tries V1 first again.
 */
export class StartingPool {
  private until = -Infinity;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(windowMs = 15_000, now: () => number = Date.now) {
    this.windowMs = windowMs;
    this.now = now;
  }

  get starting(): boolean {
    return this.now() < this.until;
  }

  record(ready: boolean): void {
    this.until = ready ? -Infinity : this.now() + this.windowMs;
  }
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

function withFallbackHeader(res: Response, [name, value]: PoolPlan["fallbackHeader"]): Response {
  if (res.status === 101) return res;
  const headers = new Headers(res.headers);
  headers.set(name, value);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function poolRequest(
  request: Request,
  body: ArrayBuffer | null,
  pool: Pool,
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
 * Routes a public pre-workspace auth request to the V2 paid pool when `auth_capacity` is enabled, and to V1 while V2
 * is starting. Bodies over the auth cap return 413 first.
 */
export async function routePublicAuthRequest(opts: PoolFallbackOptions): Promise<Response> {
  return routeWithFallback(opts, {
    name: "auth",
    order: ["v2", "v1"],
    fallback: "v1",
    fallbackHeader: [AUTH_POOL_HEADER, AUTH_POOL_V1_FALLBACK],
    firstBudgetMs: AUTH_POOL_ATTEMPT_BUDGET_MS,
  });
}

/** The request, or the browser's CORS check before it, comes from someone who is signed in. */
function isFromSignedInUser(request: Request): boolean {
  if (request.headers.has("authorization")) return true;
  return (
    request.method === "OPTIONS" &&
    /\bauthorization\b/i.test(request.headers.get("access-control-request-headers") ?? "")
  );
}

/**
 * Whether a free-pool request may be answered by V2 while V1 starts. Only for signed-in users, so scanners that find
 * the API asleep don't also start the bigger container. The body must be small enough to keep for a second attempt.
 * /health stays on V1: it is how a deploy and a person check that V1 itself works.
 */
export function canUseFreePoolFallback(request: Request, url: URL): boolean {
  if (url.pathname === "/health" || request.headers.has("upgrade") || !isFromSignedInUser(request)) return false;
  if (request.body === null) return true;
  const length = request.headers.get("content-length");
  return length !== null && /^\d+$/.test(length) && Number(length) <= MAX_AUTH_REQUEST_BODY_BYTES;
}

/**
 * Routes a free-pool request to V1, and to V2 while V1 is starting. V1 is small and can take minutes to start after a
 * long idle; sign-in has usually started V2 by then. Both use the same database, so either gives the same answer.
 */
export async function routeFreePoolRequest(opts: PoolFallbackOptions & { v1: StartingPool }): Promise<Response> {
  const { v1 } = opts;
  return routeWithFallback(opts, {
    name: "free",
    order: v1.starting ? ["v2", "v1"] : ["v1", "v2"],
    fallback: "v2",
    fallbackHeader: [FREE_POOL_HEADER, FREE_POOL_V2_FALLBACK],
    firstBudgetMs: v1.starting ? AUTH_POOL_ATTEMPT_BUDGET_MS : FREE_POOL_FIRST_BUDGET_MS,
    onAttempt: (pool, ready) => {
      if (pool === "v1") v1.record(ready);
    },
  });
}

/**
 * Alternates the two pools with a short readiness budget until one answers or the deadline passes.
 * Continues only after a marked not-dispatched 503, so the app never sees a request twice.
 */
async function routeWithFallback(opts: PoolFallbackOptions, plan: PoolPlan): Promise<Response> {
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
  let usedFallback = false;
  let last = { code: "UNKNOWN", response: startingUp() };
  let lastFromFallback = false;

  const finishFallbackLog = () => {
    if (!usedFallback) return;
    logWarn(
      `[worker] ${plan.name} fallback path=${scrubPathForLog(url.pathname)} code=${last.code} attempts=${attempts} waitedMs=${Math.max(0, now() - startedAt)}`
    );
  };

  while (now() < deadlineAt) {
    const roundStarted = now();
    for (const pool of plan.order) {
      const remaining = deadlineAt - now();
      if (remaining <= 0) break;
      const budgetMs = Math.min(attempts === 0 ? plan.firstBudgetMs : AUTH_POOL_ATTEMPT_BUDGET_MS, remaining);
      let res: Response;
      try {
        const stub = pool === "v2" ? getV2Stub() : getV1Stub();
        res = await stub.fetch(poolRequest(request, body, pool, budgetMs));
      } catch (err) {
        // Getting or calling a stub can throw after the request may already be running.
        // Do not replay on the other pool.
        logWarn(
          `[worker] ${plan.name} ${pool.toUpperCase()} stub error path=${scrubPathForLog(url.pathname)}: ${errorText(err)}`
        );
        return serviceUnavailable(
          "SERVICE_INTERRUPTED",
          plan.name === "auth" ? "Upstream authentication error, please retry" : "The service was interrupted, please retry",
          5
        );
      }
      attempts++;
      if (pool === plan.fallback) usedFallback = true;
      const ready = !isNotDispatchedUnavailable(res);
      plan.onAttempt?.(pool, ready);
      if (ready) {
        finishFallbackLog();
        return pool === plan.fallback ? withFallbackHeader(res, plan.fallbackHeader) : res;
      }
      last = await readUnavailable(res);
      lastFromFallback = pool === plan.fallback;
    }

    const waitMs = Math.min(roundStarted + AUTH_FALLBACK_MIN_ROUND_MS, deadlineAt) - now();
    if (waitMs > 0) await sleep(waitMs);
  }

  finishFallbackLog();
  return lastFromFallback ? withFallbackHeader(last.response, plan.fallbackHeader) : last.response;
}
