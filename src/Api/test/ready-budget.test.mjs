import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_FALLBACK_DEADLINE_MS,
  AUTH_FALLBACK_MIN_ROUND_MS,
  AUTH_POOL_ATTEMPT_BUDGET_MS,
  READY_BUDGET_HEADER,
  ReadyBudgetExceededError,
  SingleFlight,
  awaitWithinBudget,
  createReadyDeadline,
  parseReadyBudgetMs,
  pollPortUntilReady,
  stripReadyBudgetHeader,
} from "../ready-budget.ts";
import {
  ContainerUnavailableError,
  fetchFromContainer,
  RestoreState,
} from "../container-proxy.ts";
import { isNotDispatchedUnavailable, serviceUnavailable } from "../container-errors.ts";
import {
  AUTH_POOL_HEADER,
  AUTH_POOL_V1_FALLBACK,
  routePublicAuthRequest,
} from "../auth-pool-fallback.ts";
import { CAPACITY_POOL_HEADER } from "../container-capacity.ts";

function fakeClock(start = 0) {
  let nowMs = start;
  return {
    now: () => nowMs,
    advance(ms) {
      nowMs += ms;
    },
    async sleep(ms) {
      nowMs += ms;
    },
  };
}

test("parseReadyBudgetMs ignores missing values and clamps untrusted ones", () => {
  assert.equal(parseReadyBudgetMs(null), undefined);
  assert.equal(parseReadyBudgetMs(""), undefined);
  assert.equal(parseReadyBudgetMs("nope"), undefined);
  assert.equal(parseReadyBudgetMs("4000"), 4000);
  assert.equal(parseReadyBudgetMs("0"), 1);
  assert.equal(parseReadyBudgetMs("-20"), 1);
  assert.equal(parseReadyBudgetMs("999999"), 90_000);
});

test("client-supplied ready budget header is stripped", () => {
  const headers = new Headers({ [READY_BUDGET_HEADER]: "1", "x-keep": "yes" });
  stripReadyBudgetHeader(headers);
  assert.equal(headers.get(READY_BUDGET_HEADER), null);
  assert.equal(headers.get("x-keep"), "yes");
});

test("awaitWithinBudget expires without cancelling the shared work", async () => {
  const clock = fakeClock();
  const deadline = createReadyDeadline(40, clock.now, clock.now());
  let finish;
  const work = new Promise((resolve) => {
    finish = resolve;
  });
  const pending = awaitWithinBudget(work, deadline, clock.sleep);
  await clock.sleep(40);
  await assert.rejects(() => pending, ReadyBudgetExceededError);
  finish("ready");
  assert.equal(await work, "ready");
});

test("a late rejection after budget expiry is handled", async () => {
  const clock = fakeClock();
  const deadline = createReadyDeadline(10, clock.now, clock.now());
  let rejectWork;
  const work = new Promise((_, reject) => {
    rejectWork = reject;
  });
  const pending = awaitWithinBudget(work, deadline, clock.sleep);
  await clock.sleep(10);
  await assert.rejects(() => pending, ReadyBudgetExceededError);
  rejectWork(new Error("late start-up failure"));
  await Promise.resolve();
  await Promise.resolve();
});

test("SingleFlight shares one in-flight start and clears after settle", async () => {
  const flight = new SingleFlight();
  let starts = 0;
  let release;
  const start = () => {
    starts++;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const a = flight.run(start);
  const b = flight.run(start);
  assert.equal(starts, 1);
  release("ok");
  assert.equal(await a, "ok");
  assert.equal(await b, "ok");
  const c = flight.run(async () => {
    starts++;
    return "again";
  });
  assert.equal(await c, "again");
  assert.equal(starts, 2);
});

test("pollPortUntilReady uses a wall-clock deadline even when probes hang", async () => {
  const clock = fakeClock();
  let probes = 0;
  await assert.rejects(
    () =>
      pollPortUntilReady({
        probe: () => {
          probes++;
          return new Promise(() => {});
        },
        deadlineAt: 120,
        pollIntervalMs: 10,
        probeTimeoutMs: 20,
        now: clock.now,
        sleep: clock.sleep,
      }),
    /port 8001 was not accepting connections/
  );
  assert.ok(clock.now() <= 120);
  assert.ok(probes >= 1);
});

function makeBudgetHost({ readyGate, script }) {
  const state = new RestoreState();
  const sent = [];
  const host = {
    sent,
    running: true,
    get restored() {
      return state.restored;
    },
    isRunning: () => host.running,
    async ensureReady() {
      if (readyGate) await readyGate;
    },
    async ensureRestored() {
      state.commit(state.current());
    },
    invalidate() {
      state.invalidate();
    },
    async dispatch(request) {
      sent.push(request.method);
      const next = script.shift();
      return typeof next === "function" ? next() : next;
    },
    log() {},
  };
  state.commit(state.current());
  return host;
}

test("budget expiry before dispatch means zero dispatches, even if start-up later completes", async () => {
  const clock = fakeClock();
  let finishReady;
  const readyGate = new Promise((resolve) => {
    finishReady = resolve;
  });
  const host = makeBudgetHost({
    readyGate,
    script: [new Response("late", { status: 200 })],
  });
  host.running = false;
  const deadline = createReadyDeadline(30, clock.now, clock.now());
  const pending = fetchFromContainer(host, () => new Request("http://app.test/api/auth/refresh", { method: "POST" }), {
    label: "proxy",
    method: "POST",
    requireRestored: true,
    readyDeadline: deadline,
    awaitBudget: (work) => awaitWithinBudget(work, deadline, clock.sleep),
    attempts: 1,
    baseDelayMs: 0,
    sleep: clock.sleep,
  });
  await assert.rejects(() => pending, ReadyBudgetExceededError);
  assert.equal(host.sent.length, 0);
  finishReady();
  await readyGate;
  assert.equal(host.sent.length, 0);
});

test("no budget expiry once the request has been dispatched", async () => {
  const clock = fakeClock();
  const host = makeBudgetHost({
    script: [
      () => {
        clock.advance(50);
        return new Response("Container suddenly disconnected, try again", { status: 500 });
      },
      new Response('{"ok":true}', { status: 200 }),
    ],
  });
  const deadline = createReadyDeadline(20, clock.now, clock.now());
  const res = await fetchFromContainer(
    host,
    () => new Request("http://app.test/api/organizations"),
    {
      label: "proxy",
      method: "GET",
      requireRestored: true,
      readyDeadline: deadline,
      awaitBudget: (work) => awaitWithinBudget(work, deadline, clock.sleep),
      attempts: 2,
      baseDelayMs: 0,
      sleep: clock.sleep,
    }
  );
  assert.equal(res.status, 200);
  assert.equal(host.sent.length, 2);
});

test("V2 cold and V1 warm answers after one V2 budget", async () => {
  const clock = fakeClock();
  const calls = [];
  const req = new Request("https://api.accountgo.dev/api/auth/google/start", { method: "GET" });
  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    now: clock.now,
    sleep: clock.sleep,
    getV2Stub: () => ({
      async fetch(r) {
        calls.push({ pool: "v2", budget: r.headers.get(READY_BUDGET_HEADER) });
        await clock.sleep(AUTH_POOL_ATTEMPT_BUDGET_MS);
        return serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch(r) {
        calls.push({
          pool: "v1",
          budget: r.headers.get(READY_BUDGET_HEADER),
          capacity: r.headers.get(CAPACITY_POOL_HEADER),
        });
        return new Response("v1-ok", { status: 200 });
      },
    }),
    logWarn: () => {},
  });
  assert.deepEqual(
    calls.map((c) => c.pool),
    ["v2", "v1"]
  );
  assert.equal(calls[0].budget, String(AUTH_POOL_ATTEMPT_BUDGET_MS));
  assert.equal(calls[1].budget, String(AUTH_POOL_ATTEMPT_BUDGET_MS));
  assert.equal(calls[1].capacity, null);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "v1-ok");
  assert.equal(res.headers.get(AUTH_POOL_HEADER), AUTH_POOL_V1_FALLBACK);
});

test("both cold with V2 ready first is answered by V2 and the client never sees a 503", async () => {
  const clock = fakeClock();
  let v2Attempts = 0;
  const req = new Request("https://api.accountgo.dev/api/auth/send-otp", {
    method: "POST",
    body: "{}",
  });
  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    now: clock.now,
    sleep: clock.sleep,
    getV2Stub: () => ({
      async fetch() {
        v2Attempts++;
        await clock.sleep(AUTH_POOL_ATTEMPT_BUDGET_MS);
        if (v2Attempts === 1) {
          return serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
        }
        return new Response("v2-ok", { status: 200 });
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        await clock.sleep(AUTH_POOL_ATTEMPT_BUDGET_MS);
        return serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
      },
    }),
    logWarn: () => {},
  });
  assert.equal(v2Attempts, 2);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "v2-ok");
  assert.equal(res.headers.get(AUTH_POOL_HEADER), null);
});

test("both pools never ready stops at the deadline and returns the last 503", async () => {
  const clock = fakeClock();
  let attempts = 0;
  const req = new Request("https://api.accountgo.dev/api/auth/refresh", { method: "POST", body: "{}" });
  const res = await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    now: clock.now,
    sleep: clock.sleep,
    getV2Stub: () => ({
      async fetch() {
        attempts++;
        await clock.sleep(AUTH_POOL_ATTEMPT_BUDGET_MS);
        return serviceUnavailable("SERVICE_STARTING", "v2", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        attempts++;
        await clock.sleep(AUTH_POOL_ATTEMPT_BUDGET_MS);
        return serviceUnavailable("SERVICE_UPDATING", "v1", 5, { notDispatched: true });
      },
    }),
    logWarn: () => {},
  });
  assert.equal(res.status, 503);
  assert.equal(isNotDispatchedUnavailable(res), true);
  assert.ok(clock.now() >= AUTH_FALLBACK_DEADLINE_MS);
  assert.ok(attempts >= 2);
  const body = await res.json();
  assert.ok(body.detail === "v1" || body.detail === "v2");
});

test("instant not-dispatched 503s sleep so a round cannot spin", async () => {
  const clock = fakeClock();
  const sleeps = [];
  let attempts = 0;
  const req = new Request("https://api.accountgo.dev/api/auth/refresh", { method: "POST", body: "{}" });
  await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      await clock.sleep(ms);
    },
    getV2Stub: () => ({
      async fetch() {
        attempts++;
        return serviceUnavailable("SERVICE_STARTING", "v2", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        attempts++;
        if (clock.now() >= AUTH_FALLBACK_MIN_ROUND_MS) {
          return new Response("v1", { status: 200 });
        }
        return serviceUnavailable("SERVICE_STARTING", "v1", 5, { notDispatched: true });
      },
    }),
    logWarn: () => {},
  });
  assert.ok(sleeps.some((ms) => ms > 0));
  assert.ok(clock.now() >= AUTH_FALLBACK_MIN_ROUND_MS);
  assert.ok(attempts >= 2);
});

test("routePublicAuthRequest replaces a client-supplied ready budget header", async () => {
  const seen = [];
  const req = new Request("https://api.accountgo.dev/api/auth/refresh", {
    method: "POST",
    headers: { [READY_BUDGET_HEADER]: "1" },
    body: "{}",
  });
  await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => ({
      async fetch(r) {
        seen.push(r.headers.get(READY_BUDGET_HEADER));
        return new Response("ok", { status: 200 });
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        return new Response("v1", { status: 200 });
      },
    }),
    logWarn: () => {},
  });
  assert.deepEqual(seen, [String(AUTH_POOL_ATTEMPT_BUDGET_MS)]);
});

test("fallback logs one scrubbed line with attempts and wait, never query or body", async () => {
  const logs = [];
  const req = new Request("https://api.accountgo.dev/api/auth/verify-otp?secret=keep-out", {
    method: "POST",
    body: JSON.stringify({ email: "user@example.com", code: "123456" }),
  });
  await routePublicAuthRequest({
    request: req,
    url: new URL(req.url),
    getV2Stub: () => ({
      async fetch() {
        return serviceUnavailable("SERVICE_STARTING", "starting", 5, { notDispatched: true });
      },
    }),
    getV1Stub: () => ({
      async fetch() {
        return new Response("ok", { status: 200 });
      },
    }),
    logWarn: (msg) => logs.push(msg),
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /path=\/api\/auth\/verify-otp/);
  assert.match(logs[0], /code=SERVICE_STARTING/);
  assert.match(logs[0], /attempts=/);
  assert.match(logs[0], /waitedMs=/);
  assert.equal(logs[0].includes("keep-out"), false);
  assert.equal(logs[0].includes("user@example.com"), false);
  assert.equal(logs[0].includes("123456"), false);
});
