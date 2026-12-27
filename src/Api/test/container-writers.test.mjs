/**
 * Loads the real V1 and V2 Durable Object classes. CI runs these tests without installing packages, so
 * module hooks stand in for the Cloudflare runtime and the container library.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { READY_BUDGET_HEADER } from "../ready-budget.ts";

const stubs = {
  "cloudflare:workers": "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  "@cloudflare/containers": `export class Container {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; this.container = ctx.container; }
    renewActivityTimeout() {}
    startAndWaitForPorts(options) { return this.container.startAndWaitForPorts(options); }
  }`,
};
registerHooks({
  resolve(specifier, context, next) {
    if (stubs[specifier]) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    }
    // The Worker bundle resolves extensionless imports; Node does not.
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const { AccountGoApiContainer, AccountGoApiContainerV2 } = await import("../worker.ts");

function fakeContainer() {
  const container = {
    running: false,
    starts: 0,
    buildChecks: 0,
    images: { base: "image" },
    /** Resolves when the app listens. */
    boot: Promise.resolve(),
    start() {
      container.running = true;
      container.starts++;
    },
    // Same contract as the library: start if needed, wait for the port, reject if the container exits.
    async startAndWaitForPorts() {
      if (!container.running) container.start();
      await container.boot;
    },
    monitor: () => new Promise(() => {}),
    async setInactivityTimeout() {},
    getTcpPort: () => ({
      async fetch(input) {
        await container.boot;
        if (new URL(input.url ?? input).pathname !== "/api/internal/build") return new Response("app-ok");
        container.buildChecks++;
        return Response.json({ sha: "abc" });
      },
    }),
  };
  return container;
}

const writers = [
  ["V1", AccountGoApiContainer],
  ["V2", AccountGoApiContainerV2],
];

function makeWriter(Writer, container) {
  const ctx = { container, waitUntil() {}, blockConcurrencyWhile: (run) => run() };
  return new Writer(ctx, { DatabaseProvider: "Postgres", BUILD_SHA: "abc", INTERNAL_SYNC_KEY: "test-only" });
}

const refresh = (budgetMs) =>
  new Request("https://api.accountgo.dev/api/auth/refresh", {
    method: "POST",
    body: "{}",
    headers: budgetMs === undefined ? {} : { [READY_BUDGET_HEADER]: String(budgetMs) },
  });

test("V1 fails fast when the container exits during boot, and the next request starts it again", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const container = fakeContainer();
  const { promise, reject } = Promise.withResolvers();
  container.boot = promise;
  const writer = makeWriter(AccountGoApiContainer, container);

  const waiting = [writer.fetch(refresh()), writer.fetch(refresh())];
  container.running = false;
  reject(new Error("the container is not running"));
  for (const res of await Promise.all(waiting)) assert.equal(res.status, 503);
  assert.equal(container.starts, 1, "concurrent requests share one start");
  assert.equal(console.error.mock.callCount(), 2, "a real start-up failure is still an error");

  container.boot = Promise.resolve();
  assert.equal((await writer.fetch(refresh())).status, 200);
  assert.equal(container.starts, 2);
});

for (const [name, Writer] of writers) {
  test(`${name}: an expired budget returns a marked 503 quietly, and start-up carries on`, async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    const container = fakeContainer();
    const { promise, resolve } = Promise.withResolvers();
    container.boot = promise;
    const writer = makeWriter(Writer, container);

    const res = await writer.fetch(refresh(10));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-accountgo-not-dispatched"), "1");
    assert.equal(console.error.mock.callCount(), 0);

    resolve();
    assert.equal((await writer.fetch(refresh())).status, 200);
    assert.equal(container.starts, 1);
  });

  test(`${name}: a warm container answers a request whose budget has run out and keeps its build check`, async (t) => {
    t.mock.method(console, "warn", () => {});
    const container = fakeContainer();
    const writer = makeWriter(Writer, container);
    assert.equal((await writer.fetch(refresh())).status, 200);

    // The body takes longer to arrive than the budget lasts.
    const body = new ReadableStream({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    });
    const late = new Request(refresh(1), { body, duplex: "half" });
    assert.equal((await writer.fetch(late)).status, 200);
    assert.equal(writer.restored, true);
    assert.equal(container.buildChecks, 1);
  });
}
