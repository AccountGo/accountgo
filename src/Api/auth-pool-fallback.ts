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

async function readUnavailableCode(res: Response): Promise<string> {
  try {
    const parsed = (await res.json()) as { code?: unknown } | null;
    if (parsed && typeof parsed.code === "string" && parsed.code.length > 0) {
      return parsed.code;
    }
  } catch {
    // Body may not be JSON; fall back to unknown code.
  }
  return "UNKNOWN";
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

/**
 * Routes a public pre-workspace auth request to the V2 paid pool when `auth_capacity` is enabled.
 * Replays once on V1 ONLY when V2 returns a 503 carrying `x-accountgo-not-dispatched: 1`.
 * Bodies over the auth cap return 413 before either pool is called.
 */
export async function routePublicAuthRequest(opts: RoutePublicAuthOptions): Promise<Response> {
  const {
    request,
    url,
    getV2Stub,
    getV1Stub,
    maxFallbackBodyBytes = MAX_AUTH_FALLBACK_BODY_BYTES,
    logWarn = (msg) => console.warn(msg),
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

  const v2Stub = getV2Stub();
  const v2Headers = new Headers(request.headers);
  v2Headers.set(CAPACITY_POOL_HEADER, "paid");

  const v2Init: RequestInit = {
    method: request.method,
    headers: v2Headers,
    body,
    redirect: "manual",
  };

  let v2Res: Response;
  try {
    v2Res = await v2Stub.fetch(new Request(request.url, v2Init));
  } catch (err) {
    // Per Cloudflare Durable Objects semantics, a thrown stub.fetch() error (e.g. network
    // connection lost, DO reset/eviction, or overloaded) does NOT guarantee the DO's fetch()
    // never dispatched the request to the container. Because auth endpoints (verify-otp,
    // assertion/complete, refresh) are not idempotent, do not replay on V1.
    logWarn(
      `[worker] auth V2 stub error path=${scrubPathForLog(url.pathname)}: ${errorText(err)}`
    );
    return serviceUnavailable(
      "SERVICE_INTERRUPTED",
      "Upstream authentication error, please retry",
      5
    );
  }

  if (!isNotDispatchedUnavailable(v2Res)) {
    return v2Res;
  }

  const v2Code = await readUnavailableCode(v2Res);
  logWarn(`[worker] auth fallback to V1 path=${scrubPathForLog(url.pathname)} code=${v2Code}`);

  const v1Headers = new Headers(request.headers);
  v1Headers.delete(CAPACITY_POOL_HEADER);
  const v1Request = new Request(request.url, {
    method: request.method,
    headers: v1Headers,
    body,
    redirect: "manual",
  });

  const v1Res = await getV1Stub().fetch(v1Request);
  return withFallbackHeader(v1Res);
}
