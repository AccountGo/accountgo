// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Container request dispatch shared by the V1 and V2 writers.
 *
 * Invariant: a request is only dispatched while `restored` is true, and `restored` is only true for the
 * container instance the start-up (build) check ran against:
 * - RestoreState hands out a token when the check starts and accepts the commit only if nothing
 *   invalidated it in between.
 * - Starting a container, a container exit (watchContainerExit), onStop/onError and a transient
 *   failure that leaves the container not running invalidate. A failure on a container that is still
 *   running keeps its check.
 * - dispatch() is a raw port fetch that never starts a container, so the only way to get a new
 *   instance is the host's ensureReady(), which invalidates before starting one.
 * - fetchFromContainer() checks `restored && running` synchronously right before each dispatch and runs
 *   readiness + the check first when either is false.
 */
import {
  BuildMismatchError,
  errorText,
  failureReach,
  isTransientContainerError,
  libraryFailureText,
  serviceUnavailable,
  startupCode,
  type FailureReach,
} from "./container-errors.ts";
import { ContainerConfigError } from "./container-env.ts";
import { shouldEnsurePortsReadyOnAttempt, type ReadyTiming } from "./ports-ready.ts";
import {
  ReadyBudgetExceededError,
  type ReadyDeadline,
} from "./ready-budget.ts";

export class RestoreState {
  private epoch = 0;
  private restoredEpoch = -1;

  get restored(): boolean {
    return this.restoredEpoch === this.epoch;
  }

  /** Token for a restore that is about to start. */
  current(): number {
    return this.epoch;
  }

  /** Returns true when this cleared a completed restore. */
  invalidate(): boolean {
    const wasRestored = this.restored;
    this.epoch++;
    return wasRestored;
  }

  invalidateIf(token: number): void {
    if (token === this.epoch) this.epoch++;
  }

  /** Marks the restore for `token` complete; false when something invalidated it meanwhile. */
  commit(token: number): boolean {
    if (token !== this.epoch) return false;
    this.restoredEpoch = token;
    return true;
  }
}

/**
 * Invalidates `token` when the running container exits for any reason. The library reports some exits
 * (such as a version rollout) only through onError and never calls onStop. A monitor that settles while
 * the container is still running is not an exit and is only logged, so it can never force a restore loop.
 */
export function watchContainerExit(
  container: { readonly running: boolean; monitor(): Promise<void> } | undefined,
  state: RestoreState,
  token: number,
  log: (message: string) => void
): void {
  const settled = (why: string) => {
    if (state.current() !== token) return;
    if (container?.running) {
      log(`container monitor settled while running (${why}); not treated as an exit`);
      return;
    }
    state.invalidateIf(token);
    log(`container exited (${why}); restore required before the next request`);
  };
  let exited: Promise<void>;
  try {
    if (!container) throw new Error("no container");
    exited = container.monitor();
  } catch (err) {
    settled(errorText(err));
    return;
  }
  void exited.then(
    () => settled("exited"),
    (err: unknown) => settled(errorText(err))
  );
}

export interface ContainerHost {
  readonly restored: boolean;
  isRunning(): boolean;
  /** Start the container if needed and wait for the port; invalidates before starting a new instance. */
  ensureReady(): Promise<void>;
  /** Build check (single-flight). Throws the writer's start-up errors. */
  ensureRestored(readyTiming?: ReadyTiming): Promise<void>;
  invalidate(reason: string): void;
  /** Port fetch that never starts a container. */
  dispatch(request: Request): Promise<Response>;
  log(message: string): void;
}

export class ContainerUnavailableError extends Error {
  readonly reach: FailureReach;

  constructor(message: string, reach: FailureReach) {
    super(message);
    this.name = "ContainerUnavailableError";
    this.reach = reach;
  }
}

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(message: string, maxBytes: number) {
    super(message);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export function unavailableResponse(
  err: ContainerUnavailableError,
  versionTimestamp?: string
): Response {
  const notReached = err.reach === "not-reached";
  return serviceUnavailable(
    notReached
      ? startupCode({ versionTimestamp })
      : "SERVICE_INTERRUPTED",
    notReached
      ? "Service is starting up, please retry in a few seconds"
      : "The service restarted while handling this request, please retry",
    5,
    { notDispatched: notReached }
  );
}

export type RequestReach = { mayHaveReached: boolean };

/**
 * Maps a writer failure to the client response.
 * `mayHaveReached` is about the user's request, not a build-check GET: a maybe-reached
 * build check must still be treated as not having reached the app.
 */
export function containerFailureResponse(
  err: unknown,
  mayHaveReached: boolean,
  versionTimestamp?: string
): Response {
  if (err instanceof PayloadTooLargeError) {
    return payloadTooLargeResponse(err);
  }
  if (mayHaveReached) {
    return serviceUnavailable(
      "SERVICE_INTERRUPTED",
      "The service restarted while handling this request, please retry",
      5
    );
  }
  if (err instanceof ContainerConfigError) {
    return serviceUnavailable(
      "SERVICE_MISCONFIGURED",
      "Service is not configured, please try again later",
      60
    );
  }
  if (err instanceof BuildMismatchError) {
    return serviceUnavailable("SERVICE_UPDATING", err.message, 5, { notDispatched: true });
  }
  return serviceUnavailable(
    startupCode({ versionTimestamp }),
    "Service is starting up, please retry in a few seconds",
    5,
    { notDispatched: true }
  );
}

export function payloadTooLargeResponse(err: PayloadTooLargeError): Response {
  return new Response(
    JSON.stringify({
      title: "Payload Too Large",
      status: 413,
      detail: err.message,
    }),
    {
      status: 413,
      headers: { "content-type": "application/problem+json" },
    }
  );
}

/** Shared cap for every canonical `/api/auth` body except GET and HEAD. */
export const MAX_AUTH_REQUEST_BODY_BYTES = 64 * 1024;

export const MAX_LOGO_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_LOGO_REQUEST_BYTES = 2 * 1024 * 1024 + 64 * 1024; // 2 MiB file + 64 KiB multipart overhead
export const MAX_DOCUMENT_CAPTURE_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_CAPTURE_REQUEST_BYTES = MAX_DOCUMENT_CAPTURE_FILE_BYTES + 64 * 1024;
export const MAX_DOCUMENT_CAPTURE_ACCEPT_BYTES = 256 * 1024;
export const MAX_DOCUMENT_CAPTURE_LINK_BYTES = 4 * 1024;
// Stored documents (library): the largest file any plan allows plus bounded multipart overhead (title, notes, link fields).
export const MAX_DOCUMENT_LIBRARY_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES = MAX_DOCUMENT_LIBRARY_FILE_BYTES + 256 * 1024;
// Every other write under /api/documents carries small JSON (metadata, link, export request).
export const MAX_DOCUMENT_LIBRARY_ACTION_BYTES = 4 * 1024;
// An 8,000-character message can expand to 48 KiB when JSON escapes each UTF-16 code unit.
export const MAX_ASSISTANT_RUN_STREAM_BODY_BYTES = 64 * 1024;

export function canonicalizePath(pathname: string): string {
  let path = pathname.split(/[?#]/)[0];
  for (let i = 0; i < 3; i++) {
    if (!path.includes("%")) break;
    try {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    } catch {
      path = path.replace(/%(?![0-9a-fA-F]{2})/g, "%25");
      try {
        path = decodeURIComponent(path);
      } catch {
        break;
      }
    }
  }
  return path.replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isInvoiceLogoRoute(pathname: string): boolean {
  const raw = pathname.split(/[?#]/)[0].replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase();
  const canonical = canonicalizePath(pathname);
  return raw === "/api/invoice-branding/logo" || canonical === "/api/invoice-branding/logo";
}

function canonicalSegments(pathname: string): string[] {
  return canonicalizePath(pathname).split("/").filter(Boolean);
}

export function isDocumentCaptureUploadRoute(pathname: string): boolean {
  const segments = canonicalSegments(pathname);
  return segments.length === 2 && segments[0] === "api" && segments[1] === "document-captures";
}

export function isDocumentLibraryUploadRoute(pathname: string): boolean {
  const segments = canonicalSegments(pathname);
  return segments.length === 2 && segments[0] === "api" && segments[1] === "documents";
}

export function isDocumentCaptureCapabilitiesRoute(pathname: string): boolean {
  const segments = canonicalSegments(pathname);
  return (
    segments.length === 3 &&
    segments[0] === "api" &&
    segments[1] === "document-captures" &&
    segments[2] === "capabilities"
  );
}

/** True only when a scan panel explicitly opts into warming the paid capture pool via GET .../capabilities?warmup=1. */
export function isDocumentCaptureWarmupRequest(
  pathname: string,
  method: string,
  search: string
): boolean {
  if (method.toUpperCase() !== "GET") return false;
  if (!isDocumentCaptureCapabilitiesRoute(pathname)) return false;
  return new URLSearchParams(search).get("warmup") === "1";
}

const TURNSTILE_AUTH_ACTIONS: Record<string, string> = {
  "/api/auth/send-otp": "login",
  "/api/auth/signup": "signup",
  "/api/auth/verify-otp": "verify_otp",
};

export function turnstileActionForRoute(pathname: string, method = "POST"): string | undefined {
  if (method.toUpperCase() !== "POST") {
    return undefined;
  }
  const raw = pathname.split(/[?#]/)[0].replace(/\/+/g, "/").replace(/\/+$/, "").toLowerCase();
  const canonical = canonicalizePath(pathname);
  return TURNSTILE_AUTH_ACTIONS[raw] ?? TURNSTILE_AUTH_ACTIONS[canonical];
}

export function isAuthApiPath(pathname: string): boolean {
  const segments = canonicalSegments(pathname);
  return segments[0] === "api" && segments[1] === "auth";
}

export function maxRequestBodyBytesForRoute(pathname: string, method?: string): number | undefined {
  const m = method?.toUpperCase();
  // Auth DELETE and OPTIONS can carry a body, so this check runs before the method early-exit.
  if (isAuthApiPath(pathname)) {
    if (m === "GET" || m === "HEAD") return undefined;
    return MAX_AUTH_REQUEST_BODY_BYTES;
  }
  if (method) {
    if (m === "GET" || m === "HEAD" || m === "DELETE" || m === "OPTIONS") {
      return undefined;
    }
  }
  if (isInvoiceLogoRoute(pathname)) {
    return MAX_LOGO_REQUEST_BYTES;
  }
  const segments = canonicalSegments(pathname);
  if (m === "POST" && isDocumentCaptureUploadRoute(pathname)) {
    return MAX_DOCUMENT_CAPTURE_REQUEST_BYTES;
  }
  if (m === "POST" && segments[0] === "api" && segments[1] === "document-captures") {
    const action = segments.at(-1);
    if (action === "accept") return MAX_DOCUMENT_CAPTURE_ACCEPT_BYTES;
    if (action === "link" || action === "links" || action === "reject") return MAX_DOCUMENT_CAPTURE_LINK_BYTES;
  }
  if (segments[0] === "api" && segments[1] === "documents") {
    if (m === "POST" && isDocumentLibraryUploadRoute(pathname)) return MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES;
    return MAX_DOCUMENT_LIBRARY_ACTION_BYTES;
  }
  if (m === "POST" && segments.length === 4 && segments[0] === "api" && segments[1] === "ai"
      && segments[2] === "chat" && segments[3] === "run-stream") {
    return MAX_ASSISTANT_RUN_STREAM_BODY_BYTES;
  }
  return undefined;
}

export type BufferedRequest = {
  url: string;
  method: string;
  headers: Headers;
  body: ArrayBuffer | null;
};

export async function readBodyWithLimit(
  bodyStream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<ArrayBuffer> {
  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw new PayloadTooLargeError(
            `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
            maxBytes
          );
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    throw err;
  }
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
}

/** Reads the body once so every attempt can resend the same bytes. */
export async function bufferRequest(
  url: string,
  request: Request,
  headers: Headers,
  options?: { maxBytes?: number }
): Promise<BufferedRequest> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || request.body === null) {
    return { url, method, headers, body: null };
  }

  const maxBytes = options?.maxBytes;
  if (maxBytes !== undefined) {
    const contentLength = headers.get("content-length") || request.headers.get("content-length");
    if (contentLength) {
      const parsed = parseInt(contentLength, 10);
      if (!isNaN(parsed) && parsed > maxBytes) {
        if (request.body) {
          try {
            await request.body.cancel();
          } catch {}
        }
        throw new PayloadTooLargeError(
          `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
          maxBytes
        );
      }
    }

    const body = await readBodyWithLimit(request.body, maxBytes);
    return { url, method, headers, body };
  }

  const body = await request.arrayBuffer();
  return { url, method, headers, body };
}

export type TurnstileBodyRead =
  | { ok: true; bodyText: string }
  | { ok: false; response: Response };

/**
 * Reads a Turnstile-gated auth body with the shared auth cap.
 * Oversized bodies return 413. Other read errors propagate so the caller can keep
 * today's fallback-to-header behaviour.
 */
export async function readTurnstileAuthBody(
  request: Request,
  maxBytes = MAX_AUTH_REQUEST_BODY_BYTES
): Promise<TurnstileBodyRead> {
  try {
    const buffered = await bufferRequest(request.url, request, new Headers(request.headers), {
      maxBytes,
    });
    const bodyText = buffered.body ? new TextDecoder().decode(buffered.body) : "";
    return { ok: true, bodyText };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, response: payloadTooLargeResponse(err) };
    }
    throw err;
  }
}

export function toRequest(buffered: BufferedRequest): Request {
  return new Request(buffered.url, {
    method: buffered.method,
    headers: new Headers(buffered.headers),
    body: buffered.body,
    redirect: "manual",
  });
}

export type FetchFromContainerOptions = {
  label: string;
  method: string;
  /** Proxied app requests; internal build-check / restore calls run before the restore commits. */
  requireRestored: boolean;
  /** Resend after a failure that may have reached the app. Defaults to GET/HEAD only. */
  replayable?: boolean;
  readyTiming?: ReadyTiming;
  /** Sticky across attempts: true once the user's request may have reached the app. */
  reach?: RequestReach;
  /** Pre-dispatch budget. Ignored once the user's request may have reached the app. */
  readyDeadline?: ReadyDeadline;
  awaitBudget?: <T>(work: Promise<T>) => Promise<T>;
  attempts: number;
  baseDelayMs: number;
  sleep: (ms: number) => Promise<void>;
};

/**
 * Sends `build()` to the container. After a library 500 or a thrown transient error (invalidating the
 * restore only if the container is no longer running), retries when the request is replayable or provably never reached the app. Otherwise, and when
 * attempts run out, throws ContainerUnavailableError. App responses (including app 500s) pass through.
 */
export async function fetchFromContainer(
  host: ContainerHost,
  build: () => Request,
  opts: FetchFromContainerOptions
): Promise<Response> {
  const method = opts.method.toUpperCase();
  const replayable = opts.replayable ?? (method === "GET" || method === "HEAD");
  let mayHaveReached = opts.reach?.mayHaveReached === true;
  const markReached = () => {
    mayHaveReached = true;
    if (opts.reach) opts.reach.mayHaveReached = true;
  };
  const budgetActive = () => Boolean(opts.readyDeadline) && !mayHaveReached;
  const waitBudget = async <T>(work: Promise<T>): Promise<T> => {
    if (!budgetActive() || !opts.awaitBudget) return work;
    return opts.awaitBudget(work);
  };
  const assertBudget = () => {
    if (budgetActive() && opts.readyDeadline?.expired()) {
      throw new ReadyBudgetExceededError();
    }
  };

  for (let attempt = 1; ; attempt++) {
    let failure: unknown;
    let dispatched = false;
    try {
      assertBudget();
      if (shouldEnsurePortsReadyOnAttempt(attempt, host.isRunning(), host.restored)) {
        const readyStarted = Date.now();
        await waitBudget(host.ensureReady());
        if (opts.readyTiming) opts.readyTiming.readyMs += Date.now() - readyStarted;
      }
    } catch (err) {
      if (err instanceof ReadyBudgetExceededError) throw err;
      if (!isTransientContainerError(err)) throw err;
      failure = err;
    }

    if (failure === undefined && opts.requireRestored && !host.restored) {
      assertBudget();
      await waitBudget(host.ensureRestored(opts.readyTiming));
    }

    if (failure === undefined && opts.requireRestored && !(host.restored && host.isRunning())) {
      failure = new Error("The container is not ready: it changed before the restore finished");
    }

    if (failure === undefined) {
      assertBudget();
      dispatched = true;
      try {
        const res = await host.dispatch(build());
        const libraryFailure = await libraryFailureText(res);
        if (libraryFailure === null) {
          markReached();
          return res;
        }
        failure = libraryFailure;
        // Library 500s are not app responses. Only a maybe-reached proxy failure counts.
        if (failureReach(libraryFailure) === "maybe-reached") markReached();
      } catch (err) {
        if (!isTransientContainerError(err)) {
          markReached();
          throw err;
        }
        failure = err;
        if (failureReach(err) === "maybe-reached") markReached();
      }
    }

    // Only a container that is gone loses its check; real exits and new starts invalidate on their own.
    if (!host.isRunning()) host.invalidate(`${opts.label} failed: container is not running`);
    const attemptReach: FailureReach = dispatched ? failureReach(failure) : "not-reached";
    const stickyReach: FailureReach = mayHaveReached ? "maybe-reached" : attemptReach;
    const retry = attempt < opts.attempts && (replayable || stickyReach === "not-reached");
    host.log(
      `${opts.label} attempt ${attempt}/${opts.attempts} failed transient=true reach=${stickyReach}${
        retry ? "" : " giving up"
      }: ${errorText(failure).slice(0, 300)}`
    );
    if (!retry) {
      throw new ContainerUnavailableError(errorText(failure), stickyReach);
    }
    const delay = opts.baseDelayMs * attempt;
    if (budgetActive() && opts.readyDeadline) {
      const remaining = opts.readyDeadline.remainingMs();
      if (remaining <= 0) throw new ReadyBudgetExceededError();
      await opts.sleep(Math.min(delay, remaining));
      assertBudget();
    } else {
      await opts.sleep(delay);
    }
  }
}
