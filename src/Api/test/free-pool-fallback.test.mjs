import test from "node:test";
import assert from "node:assert/strict";
import {
  FREE_POOL_HEADER,
  FREE_POOL_V2_FALLBACK,
  StartingPool,
  canUseFreePoolFallback,
  routeFreePoolRequest,
} from "../auth-pool-fallback.ts";
import { CAPACITY_POOL_HEADER } from "../container-capacity.ts";
import { NOT_DISPATCHED_HEADER, serviceUnavailable } from "../container-errors.ts";
import {
  AUTH_FALLBACK_DEADLINE_MS,
  AUTH_POOL_ATTEMPT_BUDGET_MS,
  FREE_POOL_FIRST_BUDGET_MS,
  HEALTH_READY_BUDGET_MS,
  READY_BUDGET_HEADER,
  parseReadyBudgetMs,
  withReadyBudget,
} from "../ready-budget.ts";

const API = "https://api.accountgo.dev";

/**
 * Two containers on a fake clock. Each is ready from `readyAt`; before that it uses up the request's budget and answers
 * a marked 503, as the Durable Objects do.
 */
function setup({ v1ReadyAt = 0, v2ReadyAt = 0, answer = () => Response.json({ ok: true }) } = {}) {
  let nowMs = 0;
  const calls = [];
  const logs = [];
  const now = () => nowMs;
  const v1 = new StartingPool(15_000, now);
  const stub = (pool, readyAt) => () => ({
    async fetch(request) {
      const budget = Number(request.headers.get(READY_BUDGET_HEADER));
      const wait = Math.max(0, readyAt - nowMs);
      calls.push({ pool, budget, at: nowMs, served: wait <= budget, method: request.method, body: await request.text(), capacity: request.headers.get(CAPACITY_POOL_HEADER) });
      nowMs += Math.min(wait, budget);
      return wait <= budget ? answer(pool) : serviceUnavailable("SERVICE_STARTING", "Service is starting up", 5, { notDispatched: true });
    },
  });
  return {
    calls,
    logs,
    v1,
    now,
    advance: (ms) => (nowMs += ms),
    send: (path = "/api/invoices", init) => {
      const request = new Request(API + path, init);
      return routeFreePoolRequest({
        request,
        url: new URL(request.url),
        getV1Stub: stub("v1", v1ReadyAt),
        getV2Stub: stub("v2", v2ReadyAt),
        v1,
        now,
        sleep: async (ms) => void (nowMs += ms),
        logWarn: (message) => logs.push(message),
      });
    },
  };
}

test("a running V1 answers alone, with no fallback header or log", async () => {
  const pools = setup();
  const res = await pools.send();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get(FREE_POOL_HEADER), null);
  assert.deepEqual(pools.calls.map((c) => c.pool), ["v1"]);
  assert.equal(pools.logs.length, 0);
});

test("while V1 starts, V2 answers the same request after a short wait", async () => {
  const pools = setup({ v1ReadyAt: 110_000 });
  const res = await pools.send("/api/invoices?token=keep-out", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "9", [CAPACITY_POOL_HEADER]: "spoofed" },
    body: '{"no":"1"}'.slice(0, 9),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get(FREE_POOL_HEADER), FREE_POOL_V2_FALLBACK);
  assert.deepEqual(pools.calls.map((c) => [c.pool, c.budget, c.method, c.body, c.capacity]), [
    ["v1", FREE_POOL_FIRST_BUDGET_MS, "POST", '{"no":"1"', null],
    ["v2", AUTH_POOL_ATTEMPT_BUDGET_MS, "POST", '{"no":"1"', "paid"],
  ]);
  assert.equal(pools.now(), FREE_POOL_FIRST_BUDGET_MS);
  assert.match(pools.logs[0], /^\[worker\] free fallback path=\/api\/invoices code=SERVICE_STARTING attempts=2 waitedMs=2000$/);
});

test("the next requests skip the wait, and V1 takes over once it is ready", async () => {
  const pools = setup({ v1ReadyAt: 20_000 });
  await pools.send();
  const started = pools.now();
  await Promise.all([pools.send(), pools.send()]);
  assert.equal(pools.now(), started, "requests right after a not-ready answer must not wait for V1");
  assert.deepEqual(pools.calls.map((c) => c.pool), ["v1", "v2", "v2", "v2"]);

  pools.advance(20_000);
  const res = await pools.send();
  assert.equal(pools.calls.at(-1).pool, "v1");
  assert.equal(res.headers.get(FREE_POOL_HEADER), null);
  assert.equal(pools.v1.starting, false);
});

test("with both starting, the first one ready answers", async () => {
  const pools = setup({ v1ReadyAt: 60_000, v2ReadyAt: 7_000 });
  const res = await pools.send();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get(FREE_POOL_HEADER), FREE_POOL_V2_FALLBACK);
  assert.ok(pools.now() <= 12_000, `answered after ${pools.now()} ms`);
  assert.equal(pools.calls.filter((c) => c.served).length, 1, "the app must see the request once");
});

test("a request is never sent twice once it may have reached the app", async () => {
  for (const answer of [
    () => serviceUnavailable("SERVICE_INTERRUPTED", "Restarted while handling the request", 5),
    () => new Response("app error", { status: 503 }),
    () => new Response(null, { status: 401 }),
  ]) {
    const pools = setup({ answer });
    await pools.send("/api/invoices", { method: "DELETE" });
    assert.deepEqual(pools.calls.map((c) => c.pool), ["v1"]);
  }
});

test("when neither starts in time the caller gets a 503 to retry", async () => {
  const pools = setup({ v1ReadyAt: Infinity, v2ReadyAt: Infinity });
  const res = await pools.send();
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  assert.equal(res.headers.get(NOT_DISPATCHED_HEADER), "1");
  assert.ok(pools.now() <= AUTH_FALLBACK_DEADLINE_MS);
});

test("only signed-in requests that can be sent again use the fallback, and /health always tests V1", () => {
  const can = (path, { headers, ...init } = {}, signedIn = { authorization: "Bearer token" }) => {
    const request = new Request(API + path, { ...init, headers: { ...signedIn, ...headers } });
    return canUseFreePoolFallback(request, new URL(request.url));
  };
  const post = (length) => ({ method: "POST", body: "x", headers: length === undefined ? {} : { "content-length": length } });
  assert.equal(can("/api/invoices"), true);
  assert.equal(can("/api/invoices", { method: "DELETE" }), true);
  assert.equal(can("/api/invoices", post("65536")), true);
  assert.equal(can("/api/invoices", post("65537")), false);
  assert.equal(can("/api/invoices", post(undefined)), false);
  assert.equal(can("/api/invoices", post("1e3")), false);
  assert.equal(can("/api/live", { headers: { upgrade: "websocket" } }), false);
  assert.equal(can("/health"), false);

  assert.equal(can("/wp-login.php", {}, {}), false);
  assert.equal(can("/api/invoices", { method: "OPTIONS" }, { "access-control-request-headers": "authorization,content-type" }), true);
  assert.equal(can("/api/invoices", { method: "OPTIONS" }, { "access-control-request-headers": "content-type" }), false);
});

test("the /health budget survives the Durable Object's clamp", () => {
  const request = withReadyBudget(new Request(API + "/health", { headers: { "x-keep": "yes" } }), HEALTH_READY_BUDGET_MS);
  assert.equal(parseReadyBudgetMs(request.headers.get(READY_BUDGET_HEADER)), HEALTH_READY_BUDGET_MS);
  assert.equal(request.headers.get("x-keep"), "yes");
});
