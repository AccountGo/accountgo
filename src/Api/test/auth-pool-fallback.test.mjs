import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTH_POOL_HEADER,
  AUTH_POOL_V1_FALLBACK,
  routePublicAuthRequest,
} from "../auth-pool-fallback.ts";
import { CAPACITY_POOL_HEADER } from "../container-capacity.ts";
import {
  NOT_DISPATCHED_HEADER,
  isNotDispatchedUnavailable,
  serviceUnavailable,
  stripInternalResponseHeaders,
} from "../container-errors.ts";
import { MAX_AUTH_REQUEST_BODY_BYTES, containerFailureResponse } from "../container-proxy.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("V2 pre-dispatch 503 replays once on V1 with identical method, body, and headers minus pool header", async () => {
  const v2Calls = [];
  const v1Calls = [];
  const logs = [];
  const body = JSON.stringify({ email: "user@example.com", code: "123456" });
  const req = new Request("https://api.accountgo.dev/api/auth/verify-otp?secret=keep-out", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-custom": "keep-me",
      [CAPACITY_POOL_HEADER]: "paid",
    },
    body,
  });

  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => ({
      async fetch(r) {
        v2Calls.push({
          method: r.method,
          pool: r.headers.get(CAPACITY_POOL_HEADER),
          body: await r.text(),
        });
        return serviceUnavailable("SERVICE_STARTING", "Service is starting up", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch(r) {
        v1Calls.push({
          url: r.url,
          method: r.method,
          custom: r.headers.get("x-custom"),
          contentType: r.headers.get("content-type"),
          pool: r.headers.get(CAPACITY_POOL_HEADER),
          body: await r.text(),
        });
        return new Response(JSON.stringify({ accessToken: "v1-ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    }),
    logWarn: (msg) => logs.push(msg),
  });

  assert.equal(v2Calls.length, 1);
  assert.equal(v2Calls[0].pool, "paid");
  assert.equal(v2Calls[0].body, body);

  assert.equal(v1Calls.length, 1);
  assert.equal(v1Calls[0].method, "POST");
  assert.equal(v1Calls[0].url, req.url);
  assert.equal(v1Calls[0].custom, "keep-me");
  assert.equal(v1Calls[0].contentType, "application/json");
  assert.equal(v1Calls[0].pool, null);
  assert.equal(v1Calls[0].body, body);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get(AUTH_POOL_HEADER), AUTH_POOL_V1_FALLBACK);
  assert.equal(res.headers.get(NOT_DISPATCHED_HEADER), null);
  assert.deepEqual(await res.json(), { accessToken: "v1-ok" });

  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[worker\] auth fallback path=\/api\/auth\/verify-otp code=SERVICE_STARTING attempts=\d+ waitedMs=\d+$/);
  assert.ok(!logs[0].includes("keep-out"));
  assert.ok(!logs[0].includes("user@example.com"));
  assert.ok(!logs[0].includes("123456"));
});

test("V2 kind-2 503, SERVICE_MISCONFIGURED, app 503, 500, and 401 are returned as-is without calling V1", async () => {
  const cases = [
    {
      name: "kind-2 503 (SERVICE_INTERRUPTED, no header)",
      response: () => serviceUnavailable("SERVICE_INTERRUPTED", "Restarted mid-request", 5),
      expectedStatus: 503,
    },
    {
      name: "SERVICE_MISCONFIGURED 503",
      response: () => serviceUnavailable("SERVICE_MISCONFIGURED", "Bad config", 60),
      expectedStatus: 503,
    },
    {
      name: "app-generated 503",
      response: () => new Response(JSON.stringify({ error: "db down" }), { status: 503 }),
      expectedStatus: 503,
    },
    {
      name: "app 500",
      response: () => new Response("internal error", { status: 500 }),
      expectedStatus: 500,
    },
    {
      name: "app 401",
      response: () => new Response("unauthorized", { status: 401 }),
      expectedStatus: 401,
    },
  ];

  for (const tc of cases) {
    let v1Called = 0;
    const req = new Request("https://api.accountgo.dev/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: "tok-1" }),
    });

    const res = await routePublicAuthRequest({
      request: req,
      url: new URL(req.url),
      getV2Stub: () => ({ async fetch() { return tc.response(); } }),
      getV1Stub: () => ({
        async fetch() {
          v1Called++;
          return new Response("should not happen", { status: 200 });
        },
      }),
      logWarn: () => {},
    });

    assert.equal(v1Called, 0, `${tc.name}: V1 must not be called`);
    assert.equal(res.status, tc.expectedStatus, tc.name);
    assert.equal(res.headers.get(AUTH_POOL_HEADER), null, tc.name);
    assert.equal(res.headers.get(NOT_DISPATCHED_HEADER), null, tc.name);
  }
});

test("V2 stub.fetch throwing returns 503 SERVICE_INTERRUPTED without replaying on V1", async () => {
  let v1Called = 0;
  const logs = [];
  const req = new Request("https://api.accountgo.dev/api/auth/mfa/webauthn/assertion/complete", {
    method: "POST",
    body: JSON.stringify({ assertion: "data" }),
  });

  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => ({
      async fetch() {
        throw new Error("Durable Object network connection lost");
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        v1Called++;
        return new Response("ok", { status: 200 });
      },
    }),
    logWarn: (m) => logs.push(m),
  });

  assert.equal(v1Called, 0);
  assert.equal(res.status, 503);
  assert.equal(isNotDispatchedUnavailable(res), false);
  const payload = await res.json();
  assert.equal(payload.code, "SERVICE_INTERRUPTED");
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("path=/api/auth/mfa/webauthn/assertion/complete"));
});

async function assertStubThrow(opts) {
  const logs = [];
  const req = new Request("https://api.accountgo.dev/api/auth/verify-otp?secret=keep-out", {
    method: "POST",
    body: JSON.stringify({ email: "user@example.com", code: "123456" }),
  });
  let v1Calls = 0;
  let v2Calls = 0;
  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => {
      if (opts.v2GetterThrows) throw new Error("V2 stub unavailable");
      return {
        async fetch() {
          v2Calls++;
          if (opts.v2FetchThrows) throw new Error("V2 Durable Object reset");
          return serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
        },
      };
    },
    getV1Stub: () => {
      if (opts.v1GetterThrows) throw new Error("V1 stub unavailable");
      return {
        async fetch() {
          v1Calls++;
          if (opts.v1FetchThrows) throw new Error("V1 Durable Object reset");
          return new Response("should not succeed", { status: 200 });
        },
      };
    },
    logWarn: (m) => logs.push(m),
  });
  assert.equal(res.status, 503);
  assert.equal(isNotDispatchedUnavailable(res), false);
  const payload = await res.json();
  assert.equal(payload.code, "SERVICE_INTERRUPTED");
  assert.equal(res.headers.get("Retry-After"), "5");
  assert.equal(logs.length, 1);
  assert.ok(logs[0].includes("path=/api/auth/verify-otp"));
  assert.equal(logs[0].includes("keep-out"), false);
  assert.equal(logs[0].includes("user@example.com"), false);
  assert.equal(logs[0].includes("123456"), false);
  return { v1Calls, v2Calls };
}

test("V1 stub.fetch throwing returns unmarked SERVICE_INTERRUPTED and does not replay", async () => {
  const calls = await assertStubThrow({ v1FetchThrows: true });
  assert.equal(calls.v2Calls, 1);
  assert.equal(calls.v1Calls, 1);
});

test("a marked 503 whose body cannot be read still moves on to the other pool", async () => {
  const unreadable = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("Network connection lost"));
        },
      }),
      { status: 503, headers: { [NOT_DISPATCHED_HEADER]: "1" } }
    );
  const run = (getV1Stub) => {
    let nowMs = 0;
    const request = new Request("https://api.accountgo.dev/api/auth/refresh", { method: "POST", body: "{}" });
    return routePublicAuthRequest({
      request,
      url: new URL(request.url),
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      getV2Stub: () => ({ fetch: async () => unreadable() }),
      getV1Stub,
      logWarn: () => {},
    });
  };

  const answered = await run(() => ({ fetch: async () => new Response("v1-ok") }));
  assert.equal(await answered.text(), "v1-ok");

  const exhausted = await run(() => ({ fetch: async () => unreadable() }));
  assert.equal(exhausted.status, 503);
  assert.equal(exhausted.headers.get("Retry-After"), "5");
  assert.equal((await exhausted.json()).code, "SERVICE_STARTING");
});

test("a stub getter throwing returns unmarked SERVICE_INTERRUPTED and does not call the other pool again", async () => {
  const v2Getter = await assertStubThrow({ v2GetterThrows: true });
  assert.equal(v2Getter.v2Calls, 0);
  assert.equal(v2Getter.v1Calls, 0);

  const v1Getter = await assertStubThrow({ v1GetterThrows: true });
  assert.equal(v1Getter.v2Calls, 1);
  assert.equal(v1Getter.v1Calls, 0);
});

test("body over the 64 KiB cap returns 413 and calls neither pool (Content-Length and chunked)", async () => {
  const oversized = "x".repeat(MAX_AUTH_REQUEST_BODY_BYTES + 1);

  async function assertRejected(req) {
    let v1Called = 0;
    let v2Called = 0;
    const res = await routePublicAuthRequest({
      request: req,
      url: new URL(req.url),
      getV2Stub: () => ({
        async fetch() {
          v2Called++;
          return new Response("v2", { status: 200 });
        },
      }),
      getV1Stub: () => ({
        async fetch() {
          v1Called++;
          return new Response("v1", { status: 200 });
        },
      }),
      logWarn: () => {},
    });
    assert.equal(v2Called, 0);
    assert.equal(v1Called, 0);
    assert.equal(res.status, 413);
  }

  await assertRejected(
    new Request("https://api.accountgo.dev/api/auth/verify-otp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(oversized.length),
      },
      body: oversized,
    })
  );

  const chunkA = new Uint8Array(40 * 1024).fill(65);
  const chunkB = new Uint8Array(30 * 1024).fill(66);
  await assertRejected(
    new Request("https://api.accountgo.dev/api/auth/verify-otp", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(chunkA);
          controller.enqueue(chunkB);
          controller.close();
        },
      }),
      duplex: "half",
    })
  );
});

test("auth body at exactly 64 KiB is accepted and can still fall back", async () => {
  const body = "x".repeat(MAX_AUTH_REQUEST_BODY_BYTES);
  let v2BodyLen = 0;
  let v1BodyLen = 0;
  const req = new Request("https://api.accountgo.dev/api/auth/refresh", {
    method: "POST",
    body,
  });
  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => ({
      async fetch(r) {
        v2BodyLen = (await r.arrayBuffer()).byteLength;
        return serviceUnavailable("SERVICE_STARTING", "Starting", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch(r) {
        v1BodyLen = (await r.arrayBuffer()).byteLength;
        return new Response("v1", { status: 200 });
      },
    }),
    logWarn: () => {},
  });
  assert.equal(v2BodyLen, MAX_AUTH_REQUEST_BODY_BYTES);
  assert.equal(v1BodyLen, MAX_AUTH_REQUEST_BODY_BYTES);
  assert.equal(res.status, 200);
});

test("internal x-accountgo-not-dispatched header is stripped at Worker exit from V1 marked 503s and un-replayed V2 marked 503s", async () => {
  // Marked 503 from V1 (e.g. a cold V1 on a non-auth route)
  const v1Marked = containerFailureResponse(new Error("not running"), false);
  assert.equal(v1Marked.headers.get(NOT_DISPATCHED_HEADER), "1");
  const v1ClientRes = stripInternalResponseHeaders(v1Marked);
  assert.equal(v1ClientRes.status, 503);
  assert.equal(v1ClientRes.headers.get(NOT_DISPATCHED_HEADER), null);
  assert.equal(v1ClientRes.headers.get("Retry-After"), "5");

  // Un-replayed marked 503 from V2 (e.g. over-cap request) stripped at Worker exit
  const v2Marked = serviceUnavailable("SERVICE_STARTING", "V2 starting", 5, { notDispatched: true });
  assert.equal(v2Marked.headers.get(NOT_DISPATCHED_HEADER), "1");
  const v2ClientRes = stripInternalResponseHeaders(v2Marked);
  assert.equal(v2ClientRes.status, 503);
  assert.equal(v2ClientRes.headers.get(NOT_DISPATCHED_HEADER), null);

  // Fallback where V1 itself returns a marked 503: after Worker exit strip, client gets auth-pool header without not-dispatched
  const req = new Request("https://api.accountgo.dev/api/auth/google/start", { method: "GET" });
  let nowMs = 0;
  const fallbackRes = stripInternalResponseHeaders(
    await routePublicAuthRequest({
      request: req,
      url: new URL(req.url),
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      getV2Stub: () => ({
        async fetch() {
          return serviceUnavailable("SERVICE_STARTING", "V2 starting", 5, { notDispatched: true });
        },
      }),
      getV1Stub: () => ({
        async fetch() {
          return containerFailureResponse(new Error("not running"), false);
        },
      }),
      logWarn: () => {},
    })
  );
  assert.equal(fallbackRes.status, 503);
  assert.equal(fallbackRes.headers.get(AUTH_POOL_HEADER), AUTH_POOL_V1_FALLBACK);
  assert.equal(fallbackRes.headers.get(NOT_DISPATCHED_HEADER), null);

  // Worker outer fetch wraps handleWorkerFetch with stripInternalResponseHeaders so every route strips it in one place
  const workerSource = fs.readFileSync(path.join(__dirname, "..", "worker.ts"), "utf8");
  assert.ok(
    workerSource.includes("return stripInternalResponseHeaders(await handleWorkerFetch(withoutReadyBudgetHeader(request), env, ctx));"),
    "expected worker.ts fetch() to drop a client budget and strip internal headers at its single exit point"
  );
});

test("not-dispatched header is set only on pre-dispatch 503 helpers and never on SERVICE_MISCONFIGURED or post-dispatch paths", () => {
  const preStart = serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
  assert.equal(preStart.headers.get(NOT_DISPATCHED_HEADER), "1");
  assert.equal(isNotDispatchedUnavailable(preStart), true);

  const preUpdating = serviceUnavailable("SERVICE_UPDATING", "updating", 5, { notDispatched: true });
  assert.equal(isNotDispatchedUnavailable(preUpdating), true);

  // SERVICE_MISCONFIGURED must never be marked not-dispatched even if requested.
  const misconfigured = serviceUnavailable("SERVICE_MISCONFIGURED", "bad cfg", 60, { notDispatched: true });
  assert.equal(misconfigured.headers.get(NOT_DISPATCHED_HEADER), null);
  assert.equal(isNotDispatchedUnavailable(misconfigured), false);

  const postInterrupted = serviceUnavailable("SERVICE_INTERRUPTED", "interrupted", 5);
  assert.equal(postInterrupted.headers.get(NOT_DISPATCHED_HEADER), null);
  assert.equal(isNotDispatchedUnavailable(postInterrupted), false);

  const notReachedRes = containerFailureResponse(new Error("not running"), false);
  assert.equal(isNotDispatchedUnavailable(notReachedRes), true);

  const maybeReachedRes = containerFailureResponse(new Error("connection reset"), true);
  assert.equal(isNotDispatchedUnavailable(maybeReachedRes), false);
});
