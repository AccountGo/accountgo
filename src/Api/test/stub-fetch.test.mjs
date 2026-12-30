import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOT_DISPATCHED_HEADER } from "../container-errors.ts";
import { fetchFromStub } from "../stub-fetch.ts";

const API = "https://api.accountgo.dev";
const RESET = "Durable Object reset because its code was updated.";

/** Each new stub takes the next outcome: an error to throw, or a body to answer with. */
function setup(...outcomes) {
  const calls = [];
  const logs = [];
  const waits = [];
  let stubs = 0;
  return {
    calls,
    logs,
    waits,
    stubs: () => stubs,
    send: (path, init, options) =>
      fetchFromStub(
        () => {
          const outcome = outcomes[stubs++];
          return {
            async fetch(request) {
              calls.push({ method: request.method, body: await request.text(), workspace: request.headers.get("x-workspace") });
              if (outcome instanceof Error) throw outcome;
              return new Response(outcome);
            },
          };
        },
        new Request(API + path, init),
        { sleep: async (ms) => void waits.push(ms), logWarn: (message) => logs.push(message), ...options }
      ),
  };
}

async function assertInterrupted(res) {
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  // The request may have run, so nothing may treat it as never sent.
  assert.equal(res.headers.get(NOT_DISPATCHED_HEADER), null);
  assert.equal((await res.json()).code, "SERVICE_INTERRUPTED");
}

test("a working object is asked once, with no log or wait", async () => {
  const s = setup("ok");
  assert.equal(await (await s.send("/health")).text(), "ok");
  assert.equal(s.calls.length, 1);
  assert.deepEqual([s.logs, s.waits], [[], []]);
});

for (const method of ["GET", "HEAD"]) {
  test(`a ${method} that meets a reset is sent once more, to a new stub`, async () => {
    const s = setup(new Error(RESET), "ok");
    const res = await s.send("/api/Sales/SalesInvoices", { method, headers: { "x-workspace": "demo" } });
    assert.equal(res.status, 200);
    assert.equal(s.stubs(), 2);
    assert.deepEqual(s.calls.map((c) => [c.method, c.workspace]), [[method, "demo"], [method, "demo"]]);
    assert.equal(s.waits.length, 1);
    assert.match(s.logs[0], /reset because its code was updated/);
  });
}

test("a read that fails twice answers a retryable 503", async () => {
  const s = setup(new Error(RESET), new Error("Network connection lost."), "never used");
  await assertInterrupted(await s.send("/health"));
  assert.equal(s.calls.length, 2);
  assert.equal(s.logs.length, 2);
});

for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  test(`a ${method} is never sent twice`, async () => {
    const s = setup(new Error(RESET), "never used");
    await assertInterrupted(await s.send("/api/Sales/SaveSalesInvoice", { method, body: "{}" }));
    assert.deepEqual(s.calls.map((c) => c.body), ["{}"]);
    assert.deepEqual(s.waits, []);
  });
}

test("a read is not sent again when the caller says so, or when it opens a connection", async () => {
  const admin = setup(new Error(RESET), "never used");
  await assertInterrupted(await admin.send("/restart-container", undefined, { replayReads: false }));
  assert.equal(admin.calls.length, 1);

  const upgrade = setup(new Error(RESET), "never used");
  await assertInterrupted(await upgrade.send("/live", { headers: { upgrade: "websocket" } }));
  assert.equal(upgrade.calls.length, 1);
});

test("an overloaded object is not asked again", async () => {
  const s = setup(Object.assign(new Error("Durable Object is overloaded."), { overloaded: true }), "never used");
  await assertInterrupted(await s.send("/health"));
  assert.equal(s.calls.length, 1);
});

test("a stub that can't be created is handled the same way", async () => {
  let tries = 0;
  const res = await fetchFromStub(
    () => {
      if (++tries === 1) throw new Error("Network connection lost.");
      return { fetch: async () => new Response("ok") };
    },
    new Request(API + "/health"),
    { sleep: async () => {}, logWarn: () => {} }
  );
  assert.equal(await res.text(), "ok");
});

test("the log names the path without identifiers or the query", async () => {
  const s = setup(new Error(RESET), "ok");
  await s.send("/api/Sales/SalesInvoice/12345?token=secret");
  assert.doesNotMatch(s.logs[0], /12345|secret/);
});

test("the Worker sends every request to an object through a guarded call", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(dir, "..", "worker.ts"), "utf8");
  const worker = source.slice(source.indexOf("async function handleWorkerFetch"));
  // The one direct call is the capture warm-up, which handles its own failure.
  assert.deepEqual(worker.match(/\S*\.fetch\(\w+/g), ["stub.fetch(warmupRequest"]);
  assert.equal(worker.match(/fetchFromStub\(/g).length, 4);
});
