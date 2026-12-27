import test from "node:test";
import assert from "node:assert/strict";
import {
  LIBRARY_FAILURE_PREFIXES,
  BuildMismatchError,
  NOT_DISPATCHED_HEADER,
  StartupInterruptedError,
  failureReach,
  isNotDispatchedUnavailable,
  isStartupTransient,
  libraryFailureText,
} from "../container-errors.ts";
import { ContainerConfigError } from "../container-env.ts";
import { ReadyBudgetExceededError } from "../ready-budget.ts";
import {
  ContainerUnavailableError,
  PayloadTooLargeError,
  RestoreState,
  bufferRequest,
  containerFailureResponse,
  fetchFromContainer,
  isInvoiceLogoRoute,
  isDocumentCaptureUploadRoute,
  maxRequestBodyBytesForRoute,
  payloadTooLargeResponse,
  shouldInvalidateAfter,
  toRequest,
  turnstileActionForRoute,
  watchContainerExit,
  MAX_LOGO_REQUEST_BYTES,
  MAX_DOCUMENT_CAPTURE_REQUEST_BYTES,
  MAX_DOCUMENT_CAPTURE_ACCEPT_BYTES,
  MAX_DOCUMENT_CAPTURE_LINK_BYTES,
  MAX_ASSISTANT_RUN_STREAM_BODY_BYTES,
  MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES,
  MAX_DOCUMENT_LIBRARY_ACTION_BYTES,
  MAX_AUTH_REQUEST_BODY_BYTES,
  isDocumentLibraryUploadRoute,
  readTurnstileAuthBody,
} from "../container-proxy.ts";

const ATTEMPTS = 4;

/**
 * Mirrors the V1/V2 writers: ensureReady starts a new (empty) instance when none is running, ensureRestored
 * restores into the current instance, dispatch replays `script` (a Response, an Error to throw, or a function).
 */
function makeHost(script, { running = true, restored = true } = {}) {
  const state = new RestoreState();
  const events = [];
  const sent = [];
  let instance = running ? 1 : 0;
  let restoredInstance = 0;
  const host = {
    state,
    events,
    sent,
    running,
    get restored() {
      return state.restored;
    },
    isRunning: () => host.running,
    async ensureReady() {
      events.push("ready");
      if (!host.running) {
        host.invalidate("container is starting");
        host.running = true;
        instance += 1;
      }
    },
    async ensureRestored() {
      events.push("restore");
      const token = state.current();
      restoredInstance = instance;
      assert.ok(state.commit(token));
    },
    invalidate() {
      state.invalidate();
    },
    async dispatch(request) {
      const body = request.body ? new Uint8Array(await request.arrayBuffer()) : null;
      events.push(`dispatch ${request.method}`);
      sent.push({ method: request.method, url: request.url, body, instance, restoredInstance });
      const next = script.shift();
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next() : next;
    },
    log() {},
  };
  if (restored) {
    restoredInstance = instance;
    state.commit(state.current());
  }
  return host;
}

const ok = () => new Response('{"ok":true}', { status: 200 });
const library500 = (text) => new Response(text, { status: 500 });

function run(host, request, extra = {}) {
  return bufferRequest(request.url, request, new Headers(request.headers)).then((buffered) =>
    fetchFromContainer(host, () => toRequest(buffered), {
      label: `proxy ${request.method}`,
      method: request.method,
      requireRestored: true,
      attempts: ATTEMPTS,
      baseDelayMs: 0,
      sleep: async () => {},
      ...extra,
    })
  );
}

const get = () => new Request("http://app.test/api/organizations");
const post = (body = '{"amount":12.5}') =>
  new Request("http://app.test/api/Sales/invoices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

test("library 500 bodies with each prefix are transient; an app 500 is not", async () => {
  for (const prefix of LIBRARY_FAILURE_PREFIXES) {
    const res = library500(`${prefix}: The container is not running, consider calling start()`);
    assert.ok(await libraryFailureText(res), prefix);
    // The original body is still readable after classification.
    assert.match(await res.text(), new RegExp(`^${prefix}`));
  }
  assert.equal(await libraryFailureText(library500('{"title":"Internal Server Error","status":500}')), null);
  assert.equal(await libraryFailureText(new Response("Error proxying request to container", { status: 502 })), null);
});

test("an app 500 is passed through unchanged and not retried", async () => {
  const body = '{"title":"Internal Server Error","status":500,"detail":"boom"}';
  const host = makeHost([new Response(body, { status: 500, headers: { "x-app": "1" } })]);
  const res = await run(host, get());
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("x-app"), "1");
  assert.equal(await res.text(), body);
  assert.equal(host.sent.length, 1);
  assert.ok(host.restored, "an app error does not invalidate the restore");
});

test("failure reach: only start/not-running/not-ready/refused failures prove the app never saw the request", () => {
  assert.equal(failureReach("Failed to start container: Container did not start after 8000ms"), "not-reached");
  assert.equal(
    failureReach("Error proxying request to container: The container is not running, consider calling start()"),
    "not-reached"
  );
  assert.equal(failureReach(new Error("connect ECONNREFUSED 127.0.0.1:8001")), "not-reached");
  assert.equal(failureReach("Container suddenly disconnected, try again"), "maybe-reached");
  assert.equal(failureReach("Error proxying request to container: Network connection lost."), "maybe-reached");
  assert.equal(failureReach(new Error("Error proxying request to container: The container just exited")), "maybe-reached");
});

test("transient failure on GET is retried and succeeds", async () => {
  const host = makeHost([library500("Container suddenly disconnected, try again"), ok()]);
  const res = await run(host, get());
  assert.equal(res.status, 200);
  assert.equal(host.sent.length, 2);
});

test('POST "Error proxying" (may have reached the app) returns 503 without a second send', async () => {
  for (const failure of [
    library500("Error proxying request to container: Network connection lost."),
    library500("Container suddenly disconnected, try again"),
    new Error("Error proxying request to container: The container just exited"),
  ]) {
    const host = makeHost([failure, ok()]);
    const err = await run(host, post()).then(
      () => assert.fail("expected ContainerUnavailableError"),
      (e) => e
    );
    assert.ok(err instanceof ContainerUnavailableError);
    assert.equal(err.reach, "maybe-reached");
    assert.equal(host.sent.length, 1, "no second send");
    const res = containerFailureResponse(err, err.reach === "maybe-reached");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("Retry-After"), "5");
  }
});

test('POST "Failed to start container" is retried with the same body bytes', async () => {
  const body = '{"amount":12.5,"memo":"café"}';
  const host = makeHost([library500("Failed to start container: Container did not start"), ok()]);
  const res = await run(host, post(body));
  assert.equal(res.status, 200);
  assert.equal(host.sent.length, 2);
  const expected = new TextEncoder().encode(body);
  assert.deepEqual(host.sent[0].body, expected);
  assert.deepEqual(host.sent[1].body, expected);
});

test("transient failure while the container keeps running: no restore runs and the GET retry succeeds", async () => {
  const host = makeHost([library500("Container suddenly disconnected, try again"), ok()]);
  const res = await run(host, get());
  assert.equal(res.status, 200);
  assert.ok(host.restored, "the running container keeps its restore");
  assert.deepEqual(host.events, ["dispatch GET", "ready", "dispatch GET"]);
  assert.equal(host.sent[1].instance, host.sent[0].instance);
});

test("failure where the container stops: restored is false and the retry runs readiness + restore first", async () => {
  let restoredAfterFailure;
  const host = makeHost([
    () => {
      host.running = false;
      return library500(
        "Error proxying request to container: The container is not running, consider calling start()"
      );
    },
    ok(),
  ]);
  const realReady = host.ensureReady;
  host.ensureReady = async () => {
    restoredAfterFailure ??= host.restored;
    await realReady();
  };
  const res = await run(host, get());
  assert.equal(res.status, 200);
  assert.equal(restoredAfterFailure, false);
  assert.deepEqual(host.events, ["dispatch GET", "ready", "restore", "dispatch GET"]);
  assert.equal(host.sent[1].instance, 2, "served by the new container");
  assert.equal(host.sent[1].restoredInstance, 2, "only after it was restored");
  assert.ok(host.restored);
});

test("when retries run out the caller gets 503 with Retry-After, never the library 500", async () => {
  const failures = Array.from({ length: ATTEMPTS }, () =>
    library500("Error proxying request to container: The container is not running, consider calling start()")
  );
  const host = makeHost(failures);
  const err = await run(host, get()).then(
    () => assert.fail("expected ContainerUnavailableError"),
    (e) => e
  );
  assert.ok(err instanceof ContainerUnavailableError);
  assert.equal(host.sent.length, ATTEMPTS);
  const res = containerFailureResponse(err, err.reach === "maybe-reached");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), "5");
  assert.equal(res.headers.get("content-type"), "application/problem+json");
});

test("readiness and the ready timing still run on retries (Server-Timing ready segment)", async () => {
  const host = makeHost([library500("Container suddenly disconnected, try again"), ok()]);
  const readyTiming = { readyMs: 0 };
  host.ensureReady = (
    (inner) => async () => {
      await new Promise((r) => setTimeout(r, 5));
      await inner();
    }
  )(host.ensureReady);
  await run(host, get(), { readyTiming });
  assert.ok(readyTiming.readyMs > 0);
});

test("refresh after a rollout replaced the container waits for the D1 restore (incident case)", async () => {
  // A restored container; then the runtime stops it for a version rollout. The library reports that only
  // through onError, so before this change the DO kept restored=true and served the next refresh from a
  // fresh, empty container (401 -> signed out).
  let exit;
  const container = {
    running: true,
    monitor: () => new Promise((_, reject) => (exit = reject)),
  };
  const host = makeHost([() => new Response('{"accessToken":"redacted"}', { status: 200 })]);
  Object.defineProperty(host, "running", {
    get: () => container.running,
    set: (v) => (container.running = v),
  });
  // Registered for the restore that makeHost committed, as initialize() does.
  watchContainerExit(container, host.state, host.state.current(), () => {});
  assert.ok(host.restored);
  container.running = false;
  exit(new Error("Runtime signalled the container to exit due to a new version rollout: 0"));
  await new Promise((r) => setImmediate(r));
  assert.equal(host.restored, false, "the exit invalidates the restore");

  const refresh = new Request("http://app.test/api/auth/refresh", { method: "POST", body: "" });
  const res = await run(host, refresh);
  assert.equal(res.status, 200);
  assert.deepEqual(host.events, ["ready", "restore", "dispatch POST"]);
  const [sent] = host.sent;
  assert.equal(sent.instance, 2, "served by the replacement container");
  assert.equal(sent.restoredInstance, sent.instance, "only after it was restored");
});

test("refresh whose response was lost returns 503 (session kept) and is not resent", async () => {
  // The client keeps the session on 5xx and retries with the same cookie; the server's rotation grace
  // accepts the previous token if the rotation did commit.
  const host = makeHost([library500("Container suddenly disconnected, try again"), ok()]);
  const refresh = new Request("http://app.test/api/auth/refresh", { method: "POST", body: "" });
  const err = await run(host, refresh).then(
    () => assert.fail("expected ContainerUnavailableError"),
    (e) => e
  );
  const res = containerFailureResponse(err, err.reach === "maybe-reached");
  assert.ok(res.status >= 500, "never a 401");
  assert.equal(res.status, 503);
  assert.equal(host.sent.length, 1);
  assert.ok(host.restored, "same container still running: no re-restore under in-flight requests");

  // The client's retry reaches the same, still-restored container.
  const retry = await run(host, new Request("http://app.test/api/auth/refresh", { method: "POST", body: "" }));
  assert.equal(retry.status, 200);
  assert.deepEqual(host.events, ["dispatch POST", "dispatch POST"]);
});

test("a restore interrupted by an invalidation does not commit", () => {
  const state = new RestoreState();
  const token = state.current();
  state.invalidate();
  assert.equal(state.commit(token), false);
  assert.equal(state.restored, false);
  const next = state.current();
  assert.equal(state.commit(next), true);
  assert.equal(state.restored, true);
});

test("an interrupted start-up is retryable by type, not by its message", () => {
  const err = new StartupInterruptedError();
  assert.doesNotMatch(err.message, /not running/i);
  assert.equal(isStartupTransient(err), true);
  assert.equal(isStartupTransient(new Error("Build check failed with status 500")), false);
  assert.equal(isStartupTransient(new Error("The container is not running")), true);
});

test("a monitor that settles while the container is still running does not invalidate", async () => {
  const state = new RestoreState();
  const token = state.current();
  state.commit(token);
  const container = { running: true, monitor: () => Promise.reject(new Error("monitor already attached")) };
  watchContainerExit(container, state, token, () => {});
  await new Promise((r) => setImmediate(r));
  assert.equal(state.restored, true);
});

test("bufferRequest keeps GET bodiless and lets a POST body be sent twice", async () => {
  const g = await bufferRequest("http://app.test/a", get(), new Headers());
  assert.equal(g.body, null);
  const p = await bufferRequest("http://app.test/b", post("abc"), new Headers({ "content-type": "text/plain" }));
  assert.equal(await toRequest(p).text(), "abc");
  assert.equal(await toRequest(p).text(), "abc");
  assert.equal(toRequest(p).headers.get("content-type"), "text/plain");
});

test("isInvoiceLogoRoute and maxRequestBodyBytesForRoute handle variants, percent-encoding, and methods", () => {
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/logo"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/logo/"), true);
  assert.equal(isInvoiceLogoRoute("/API/INVOICE-BRANDING/LOGO"), true);
  assert.equal(isInvoiceLogoRoute("/api//invoice-branding///logo/"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/%6cogo"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice%2dbranding/logo"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/%4c%4f%47%4f"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/logo%2f"), true);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/logo/image"), false);
  assert.equal(isInvoiceLogoRoute("/api/invoice-branding/settings"), false);

  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/logo", "PUT"), MAX_LOGO_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/%6cogo", "PUT"), MAX_LOGO_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice%2dbranding/logo", "POST"), MAX_LOGO_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/%4c%4f%47%4f/", "put"), MAX_LOGO_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/logo", "GET"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/logo", "DELETE"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/other", "PUT"), undefined);
});

test("canonical /api/auth paths limit every method except GET and HEAD, including DELETE and OPTIONS", () => {
  assert.equal(MAX_AUTH_REQUEST_BODY_BYTES, 64 * 1024);
  const limited = [
    ["/api/auth/verify-otp", "POST"],
    ["/api/auth/refresh", "PUT"],
    ["/api/auth/oauth/revoke", "DELETE"],
    ["/api/auth/google/start", "OPTIONS"],
    ["/API/Auth/Send-Otp/", "post"],
    ["/api//auth//signup", "PATCH"],
    ["/api/auth/%76erify-otp", "POST"],
    ["/api/auth/verify%2dotp", "DELETE"],
    ["/api/%61uth/refresh", "OPTIONS"],
  ];
  for (const [path, method] of limited) {
    assert.equal(
      maxRequestBodyBytesForRoute(path, method),
      MAX_AUTH_REQUEST_BODY_BYTES,
      `${method} ${path}`
    );
  }
  assert.equal(maxRequestBodyBytesForRoute("/api/auth/verify-otp", "GET"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/auth/verify-otp", "HEAD"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/auth/google/start", "get"), undefined);
  // Non-auth DELETE and OPTIONS stay unlimited.
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/cap_abc", "DELETE"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/sales/invoices", "OPTIONS"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/logo", "DELETE"), undefined);
});

test("bufferRequest accepts an auth body at 64 KiB and rejects one byte over, with or without Content-Length", async () => {
  const limit = MAX_AUTH_REQUEST_BODY_BYTES;
  const exact = new Request("http://app.test/api/auth/refresh", {
    method: "POST",
    body: new Uint8Array(limit),
  });
  const buffered = await bufferRequest(exact.url, exact, new Headers(exact.headers), {
    maxBytes: maxRequestBodyBytesForRoute("/api/auth/refresh", "POST"),
  });
  assert.equal(buffered.body?.byteLength, limit);

  const declaredOver = new Request("http://app.test/api/auth/refresh", {
    method: "POST",
    headers: { "content-length": String(limit + 1) },
    body: new Uint8Array(limit + 1),
  });
  await assert.rejects(
    () =>
      bufferRequest(declaredOver.url, declaredOver, new Headers(declaredOver.headers), {
        maxBytes: maxRequestBodyBytesForRoute("/api/auth/refresh", "POST"),
      }),
    (error) => error instanceof PayloadTooLargeError && error.maxBytes === limit
  );

  const chunkedOver = new Request("http://app.test/API/Auth/Verify-Otp", {
    method: "DELETE",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
    duplex: "half",
  });
  await assert.rejects(
    () =>
      bufferRequest(chunkedOver.url, chunkedOver, new Headers(chunkedOver.headers), {
        maxBytes: maxRequestBodyBytesForRoute("/api/auth/%76erify-otp", "DELETE"),
      }),
    (error) => error instanceof PayloadTooLargeError && error.maxBytes === limit
  );
});

test("readTurnstileAuthBody accepts 64 KiB and rejects one byte over without needing the token check", async () => {
  const limit = MAX_AUTH_REQUEST_BODY_BYTES;
  const exactPayload = "x".repeat(limit);
  const exact = new Request("https://api.accountgo.dev/api/auth/send-otp", {
    method: "POST",
    headers: { "content-length": String(limit) },
    body: exactPayload,
  });
  const exactRead = await readTurnstileAuthBody(exact);
  assert.equal(exactRead.ok, true);
  assert.equal(exactRead.bodyText.length, limit);

  const declaredOver = new Request("https://api.accountgo.dev/api/auth/signup", {
    method: "POST",
    headers: { "content-length": String(limit + 1) },
    body: "y".repeat(limit + 1),
  });
  const declaredRead = await readTurnstileAuthBody(declaredOver);
  assert.equal(declaredRead.ok, false);
  assert.equal(declaredRead.response.status, 413);

  const chunkedOver = new Request("https://api.accountgo.dev/api/auth/verify%2dotp", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
    duplex: "half",
  });
  const chunkedRead = await readTurnstileAuthBody(chunkedOver);
  assert.equal(chunkedRead.ok, false);
  assert.equal(chunkedRead.response.status, 413);

  const invalidJson = new Request("https://api.accountgo.dev/api/auth/send-otp", {
    method: "POST",
    body: "{not-json",
  });
  const invalidRead = await readTurnstileAuthBody(invalidJson);
  assert.equal(invalidRead.ok, true);
  assert.equal(invalidRead.bodyText, "{not-json");
});

test("document capture and assistant routes have canonical method-specific request bounds", () => {
  assert.equal(isDocumentCaptureUploadRoute("/api/document-captures"), true);
  assert.equal(isDocumentCaptureUploadRoute("/API//DOCUMENT-CAPTURES/"), true);
  assert.equal(isDocumentCaptureUploadRoute("/api/document%2dcaptures"), true);
  assert.equal(isDocumentCaptureUploadRoute("/api/document-captures/cap_abc"), false);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures", "POST"), MAX_DOCUMENT_CAPTURE_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/document%2dcaptures", "post"), MAX_DOCUMENT_CAPTURE_REQUEST_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures/cap_abc/accept", "POST"), MAX_DOCUMENT_CAPTURE_ACCEPT_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures/cap_abc/link", "POST"), MAX_DOCUMENT_CAPTURE_LINK_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures/cap_abc/links", "POST"), MAX_DOCUMENT_CAPTURE_LINK_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures/cap_abc/reject", "POST"), MAX_DOCUMENT_CAPTURE_LINK_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/ai/chat/run-stream", "POST"), MAX_ASSISTANT_RUN_STREAM_BODY_BYTES);
  assert.equal(MAX_ASSISTANT_RUN_STREAM_BODY_BYTES, 64 * 1024);
  assert.equal(maxRequestBodyBytesForRoute("/api/document-captures", "PUT"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/unrelated", "POST"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/invoice-branding/logo", "PUT"), MAX_LOGO_REQUEST_BYTES);
});

test("documents library routes have an upload bound and a small bound for every other write", () => {
  assert.equal(MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES, 15 * 1024 * 1024 + 256 * 1024);
  assert.equal(isDocumentLibraryUploadRoute("/api/documents"), true);
  assert.equal(isDocumentLibraryUploadRoute("/API//Documents/"), true);
  assert.equal(isDocumentLibraryUploadRoute("/api/%64ocuments"), true);
  assert.equal(isDocumentLibraryUploadRoute("/api/documents/cap_abc"), false);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents", "POST"), MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/%64ocuments/", "post"), MAX_DOCUMENT_LIBRARY_UPLOAD_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/cap_abc", "PATCH"), MAX_DOCUMENT_LIBRARY_ACTION_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/cap_abc/links", "POST"), MAX_DOCUMENT_LIBRARY_ACTION_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/cap_abc/archive", "POST"), MAX_DOCUMENT_LIBRARY_ACTION_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/exports", "POST"), MAX_DOCUMENT_LIBRARY_ACTION_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents", "PUT"), MAX_DOCUMENT_LIBRARY_ACTION_BYTES);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents", "GET"), undefined);
  assert.equal(maxRequestBodyBytesForRoute("/api/documents/cap_abc", "DELETE"), undefined);
});

test("bufferRequest accepts a documents upload at the exact bound and rejects one byte over, with or without a length", async () => {
  const limit = maxRequestBodyBytesForRoute("/api/documents", "POST");
  const exact = new Request("http://app.test/api/documents", { method: "POST", body: new Uint8Array(limit) });
  const buffered = await bufferRequest(exact.url, exact, new Headers(exact.headers), { maxBytes: limit });
  assert.equal(buffered.body?.byteLength, limit);

  const declaredOver = new Request("http://app.test/api/documents", {
    method: "POST", headers: { "content-length": String(limit + 1) }, body: new Uint8Array(limit + 1),
  });
  await assert.rejects(
    () => bufferRequest(declaredOver.url, declaredOver, new Headers(declaredOver.headers), { maxBytes: limit }),
    (error) => error instanceof PayloadTooLargeError && error.maxBytes === limit,
  );

  const chunkedOver = new Request("http://app.test/api/documents", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
    duplex: "half",
  });
  await assert.rejects(
    () => bufferRequest(chunkedOver.url, chunkedOver, new Headers(chunkedOver.headers), { maxBytes: limit }),
    (error) => error instanceof PayloadTooLargeError && error.maxBytes === limit,
  );
  assert.equal(payloadTooLargeResponse(new PayloadTooLargeError("too large", limit)).status, 413);
});

test("bufferRequest rejects an unknown-length streamed capture upload over the route limit", async () => {
  const limit = MAX_DOCUMENT_CAPTURE_REQUEST_BYTES;
  const request = new Request("http://app.test/api/document-captures", {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
    duplex: "half",
  });
  await assert.rejects(
    () => bufferRequest(request.url, request, request.headers, { maxBytes: limit }),
    (error) => error instanceof PayloadTooLargeError && error.maxBytes === limit,
  );
});

test("run-stream buffers the largest supported assistant message and rejects one byte over", async () => {
  const limit = MAX_ASSISTANT_RUN_STREAM_BODY_BYTES;
  const validPayload = JSON.stringify({
    message: "\\".repeat(8000),
    sessionId: "session_1234567890",
    contextVariables: { pageRoute: "/org/acme/purchases/bills/123", pageTitle: "Purchase bill review", sessionId: "session_1234567890" },
  });
  const validBytes = new TextEncoder().encode(validPayload);
  assert.ok(validBytes.byteLength < limit, `valid client payload is ${validBytes.byteLength} bytes`);
  const validRequest = new Request("http://app.test/api/ai/chat/run-stream", {
    method: "POST", headers: { "content-type": "application/json" }, body: validPayload,
  });
  const validBuffered = await bufferRequest(validRequest.url, validRequest, new Headers(validRequest.headers), {
    maxBytes: maxRequestBodyBytesForRoute(new URL(validRequest.url).pathname, "POST"),
  });
  assert.equal(validBuffered.body?.byteLength, validBytes.byteLength);

  await assert.rejects(
    () => {
      const overRequest = new Request("http://app.test/api/ai/chat/run-stream", {
        method: "POST", headers: { "content-type": "application/json" },
        body: new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array(limit)); controller.enqueue(new Uint8Array(1)); controller.close(); },
        }), duplex: "half",
      });
      return bufferRequest(overRequest.url, overRequest, new Headers(overRequest.headers), {
        maxBytes: maxRequestBodyBytesForRoute(new URL(overRequest.url).pathname, "POST"),
      });
    },
    PayloadTooLargeError,
  );
});

test("turnstileActionForRoute matches mixed-case, trailing-slash, and percent-encoded auth POST routes", () => {
  assert.equal(turnstileActionForRoute("/api/auth/send-otp", "POST"), "login");
  assert.equal(turnstileActionForRoute("/api/auth/SEND-OTP", "POST"), "login");
  assert.equal(turnstileActionForRoute("/API/Auth/Send-Otp/", "post"), "login");
  assert.equal(turnstileActionForRoute("//api//auth//SEND-OTP", "POST"), "login");
  assert.equal(turnstileActionForRoute("/api/auth/%73end-otp", "POST"), "login");
  assert.equal(turnstileActionForRoute("/api/auth/send%2dotp", "POST"), "login");

  assert.equal(turnstileActionForRoute("/api/auth/signup", "POST"), "signup");
  assert.equal(turnstileActionForRoute("/api/auth/SIGNUP", "POST"), "signup");
  assert.equal(turnstileActionForRoute("/API/Auth/SignUp/", "POST"), "signup");
  assert.equal(turnstileActionForRoute("/api/auth/%73ignup", "POST"), "signup");

  assert.equal(turnstileActionForRoute("/api/auth/verify-otp", "POST"), "verify_otp");
  assert.equal(turnstileActionForRoute("/api/auth/VERIFY-OTP", "POST"), "verify_otp");
  assert.equal(turnstileActionForRoute("/API/Auth/Verify-Otp/", "POST"), "verify_otp");
  assert.equal(turnstileActionForRoute("/api/auth/verify%2dotp", "POST"), "verify_otp");

  assert.equal(turnstileActionForRoute("/api/auth/send-otp", "GET"), undefined);
  assert.equal(turnstileActionForRoute("/api/auth/send-otp", "OPTIONS"), undefined);
  assert.equal(turnstileActionForRoute("/api/auth/refresh", "POST"), undefined);
});

test("bufferRequest rejects percent-encoded logo route when body exceeds limit", async () => {
  const req = new Request("http://app.test/api/invoice-branding/%6cogo", {
    method: "PUT",
    headers: { "content-length": "4194304" },
    body: new Uint8Array(4 * 1024 * 1024),
    duplex: "half",
  });
  const maxBytes = maxRequestBodyBytesForRoute("/api/invoice-branding/%6cogo", "PUT");
  assert.equal(maxBytes, MAX_LOGO_REQUEST_BYTES);

  await assert.rejects(
    async () => {
      await bufferRequest(req.url, req, new Headers(req.headers), { maxBytes });
    },
    (err) => {
      assert.ok(err instanceof PayloadTooLargeError);
      assert.equal(err.maxBytes, MAX_LOGO_REQUEST_BYTES);
      return true;
    }
  );
});

test("bufferRequest rejects declared Content-Length over limit with PayloadTooLargeError", async () => {
  const req = new Request("http://app.test/api/invoice-branding/logo", {
    method: "PUT",
    headers: { "content-length": "1000" },
    body: "hello world",
  });
  await assert.rejects(
    async () => {
      await bufferRequest(req.url, req, new Headers(req.headers), { maxBytes: 100 });
    },
    (err) => {
      assert.ok(err instanceof PayloadTooLargeError);
      assert.equal(err.maxBytes, 100);
      assert.match(err.message, /100 bytes/);
      return true;
    }
  );
});

test("bufferRequest cancels stream and rejects actual stream length over limit", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(60));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request("http://app.test/api/invoice-branding/logo", {
    method: "PUT",
    headers: {},
    body: stream,
    duplex: "half",
  });

  await assert.rejects(
    async () => {
      await bufferRequest(req.url, req, new Headers(req.headers), { maxBytes: 100 });
    },
    (err) => {
      assert.ok(err instanceof PayloadTooLargeError);
      assert.equal(err.maxBytes, 100);
      return true;
    }
  );
  assert.equal(cancelled, true);
});

test("payloadTooLargeResponse returns 413 application/problem+json", async () => {
  const err = new PayloadTooLargeError("Request body exceeds maximum allowed size of 100 bytes", 100);
  const res = payloadTooLargeResponse(err);
  assert.equal(res.status, 413);
  assert.equal(res.headers.get("content-type"), "application/problem+json");
  const json = await res.json();
  assert.equal(json.status, 413);
  assert.equal(json.title, "Payload Too Large");
  assert.match(json.detail, /100 bytes/);
});

async function readCode(res) {
  const body = await res.json();
  return body.code;
}

test("containerFailureResponse maps every failure row without reading a build-check reach", async () => {
  const versionTimestamp = new Date().toISOString();

  const tooLarge = containerFailureResponse(
    new PayloadTooLargeError("too large", 64),
    false,
    versionTimestamp
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get(NOT_DISPATCHED_HEADER), null);

  const reached = containerFailureResponse(new Error("socket hang up"), true, versionTimestamp);
  assert.equal(reached.status, 503);
  assert.equal(await readCode(reached), "SERVICE_INTERRUPTED");
  assert.equal(isNotDispatchedUnavailable(reached), false);

  const reachedMismatch = containerFailureResponse(
    new BuildMismatchError("mismatch"),
    true,
    versionTimestamp
  );
  assert.equal(await readCode(reachedMismatch), "SERVICE_INTERRUPTED");
  assert.equal(isNotDispatchedUnavailable(reachedMismatch), false);

  const misconfigured = containerFailureResponse(
    new ContainerConfigError("DatabaseProvider must be Postgres"),
    false,
    versionTimestamp
  );
  assert.equal(misconfigured.status, 503);
  assert.equal(await readCode(misconfigured), "SERVICE_MISCONFIGURED");
  assert.equal(misconfigured.headers.get("Retry-After"), "60");
  assert.equal(isNotDispatchedUnavailable(misconfigured), false);

  const mismatch = containerFailureResponse(
    new BuildMismatchError("Container build version mismatch, reloading..."),
    false,
    versionTimestamp
  );
  assert.equal(await readCode(mismatch), "SERVICE_UPDATING");
  assert.equal(isNotDispatchedUnavailable(mismatch), true);

  const startup = containerFailureResponse(
    new Error("Build check failed with status 500"),
    false,
    versionTimestamp
  );
  assert.equal(startup.status, 503);
  assert.equal(await readCode(startup), "SERVICE_UPDATING");
  assert.equal(isNotDispatchedUnavailable(startup), true);

  const interrupted = containerFailureResponse(new StartupInterruptedError(), false, versionTimestamp);
  assert.equal(isNotDispatchedUnavailable(interrupted), true);

  // A maybe-reached build-check error describes the check, not the user request.
  const buildCheckMaybe = containerFailureResponse(
    new ContainerUnavailableError("connection reset", "maybe-reached"),
    false,
    versionTimestamp
  );
  assert.equal(await readCode(buildCheckMaybe), "SERVICE_UPDATING");
  assert.equal(isNotDispatchedUnavailable(buildCheckMaybe), true);
});

test("build-check and readiness failures never dispatch the user request", async () => {
  const cases = [
    new BuildMismatchError("mismatch"),
    new StartupInterruptedError(),
    new Error("Build check failed with status 500"),
    new ContainerUnavailableError("connection reset", "maybe-reached"),
  ];
  for (const failure of cases) {
    const host = makeHost([], { running: true, restored: false });
    host.ensureRestored = async () => {
      host.events.push("restore");
      throw failure;
    };
    const reach = { mayHaveReached: false };
    await assert.rejects(() => run(host, post(), { reach }), (err) => err === failure);
    assert.equal(host.sent.length, 0, String(failure));
    assert.equal(reach.mayHaveReached, false, String(failure));
    const res = containerFailureResponse(failure, reach.mayHaveReached);
    assert.equal(res.status, failure instanceof PayloadTooLargeError ? 413 : 503);
  }

  const readyHost = makeHost([], { running: false, restored: false });
  readyHost.ensureReady = async () => {
    readyHost.events.push("ready");
    throw new Error("container failed to become ready");
  };
  const readyReach = { mayHaveReached: false };
  await assert.rejects(() => run(readyHost, post(), { reach: readyReach }));
  assert.equal(readyHost.sent.length, 0);
  assert.equal(readyReach.mayHaveReached, false);
});

test("a GET whose first attempt may have reached the app stays reached if a later readiness check fails", async () => {
  const host = makeHost([library500("Container suddenly disconnected, try again")]);
  const originalReady = host.ensureReady.bind(host);
  host.ensureReady = async () => {
    if (host.sent.length > 0) {
      host.events.push("ready");
      throw new Error("The container is not running");
    }
    await originalReady();
  };
  const reach = { mayHaveReached: false };
  const err = await run(host, get(), { reach }).then(
    () => assert.fail("expected ContainerUnavailableError"),
    (e) => e
  );
  assert.ok(err instanceof ContainerUnavailableError);
  assert.equal(host.sent.length, 1);
  assert.equal(reach.mayHaveReached, true);
  const res = containerFailureResponse(err, reach.mayHaveReached);
  assert.equal(await readCode(res), "SERVICE_INTERRUPTED");
  assert.equal(isNotDispatchedUnavailable(res), false);
});

test("only an unexplained proxy failure costs a running container its build check", () => {
  for (const err of [
    new PayloadTooLargeError("too large", 1),
    new ContainerUnavailableError("not running", "not-reached"),
    new BuildMismatchError("mismatch"),
    new ReadyBudgetExceededError(),
  ]) {
    assert.equal(shouldInvalidateAfter(err), false, err.name);
  }
  assert.equal(shouldInvalidateAfter(new Error("unexpected")), true);
});
