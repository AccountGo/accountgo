/**
 * Cloudflare can replace the V1 Durable Object at any time, and its container can go with it. The object that takes
 * over must start the container again when it was in use, and only then. Loads the real class; module hooks stand in
 * for the Cloudflare runtime and the container library.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stubs = {
  "cloudflare:workers": "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
  // Same contract as the library: an alarm that finds no container removes itself, and a start schedules the next one.
  "@cloudflare/containers": `export class Container {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; this.container = ctx.container; }
    renewActivityTimeout() {}
    async startAndWaitForPorts() {
      if (!this.container.running) {
        await this.ctx.storage.setAlarm(1);
        this.container.start();
      }
      await this.container.boot;
    }
    async alarm() { if (!this.container.running) await this.ctx.storage.deleteAlarm(); }
    async stop() { this.container.running = false; }
    async onActivityExpired() { await this.stop(); }
    onError(error) { throw error; }
  }`,
};
registerHooks({
  resolve(specifier, context, next) {
    if (stubs[specifier]) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    }
    return next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const { AccountGoApiContainer } = await import("../worker.ts");

const MINUTE = 60_000;

/** One Durable Object: its storage outlives the instances that `instance()` creates. */
function durableObject() {
  const rows = new Map();
  const object = { alarm: null, puts: 0, starts: 0, boot: Promise.resolve(), container: null };
  const storage = {
    async get(key) {
      return structuredClone(rows.get(key));
    },
    async put(key, value) {
      object.puts++;
      rows.set(key, structuredClone(value));
    },
    async delete(key) {
      return rows.delete(key);
    },
    async setAlarm(time) {
      object.alarm = time;
    },
    async deleteAlarm() {
      object.alarm = null;
    },
  };
  object.instance = ({ running = false, version = "v1" } = {}) => {
    const container = {
      running,
      get boot() {
        return object.boot;
      },
      start() {
        container.running = true;
        object.starts++;
      },
      monitor: () => new Promise(() => {}),
      getTcpPort: () => ({
        async fetch(input) {
          return new URL(input.url ?? input).pathname === "/api/internal/build"
            ? Response.json({ sha: "abc" })
            : new Response("app-ok");
        },
      }),
    };
    object.container = container;
    const pending = [];
    const ctx = {
      container,
      storage,
      waitUntil: (work) => pending.push(work),
      blockConcurrencyWhile: (run) => run(),
    };
    const writer = new AccountGoApiContainer(ctx, {
      DatabaseProvider: "Postgres",
      BUILD_SHA: "abc",
      INTERNAL_SYNC_KEY: "test-only",
      CF_VERSION_METADATA: { id: version },
    });
    writer.settled = () => Promise.all(pending);
    return writer;
  };
  return object;
}

const visit = async (writer) => {
  const res = await writer.fetch(new Request("https://api.accountgo.dev/health"));
  await writer.settled();
  return res.status;
};

test.beforeEach((t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
});

test("a container lost with its object is started again, and the next visitor finds it ready", async () => {
  const object = durableObject();
  assert.equal(await visit(object.instance()), 200);

  const replacement = object.instance();
  await replacement.alarm();
  assert.equal(object.starts, 2);
  assert.equal(object.container.running, true);
  assert.equal(replacement.restored, true, "the build check has already passed");
  assert.notEqual(object.alarm, null, "the library needs an alarm while the container runs");
});

test("a container that is still running is left alone", async () => {
  const object = durableObject();
  await visit(object.instance());
  await object.instance({ running: true }).alarm();
  assert.equal(object.starts, 1);
});

test("a container that went to sleep stays asleep", async () => {
  const object = durableObject();
  const writer = object.instance();
  await visit(writer);
  await writer.onActivityExpired();
  await writer.alarm();
  await object.instance().alarm();
  assert.equal(object.starts, 1);
  assert.equal(object.alarm, null);
});

test("a container nobody used for 15 minutes is not started again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const object = durableObject();
  await visit(object.instance());
  t.mock.timers.tick(15 * MINUTE);
  await object.instance().alarm();
  assert.equal(object.starts, 1);
});

test("a container that nobody has used yet is not started again", async () => {
  const object = durableObject();
  await object.instance().alarm();
  assert.equal(object.starts, 0);
});

test("the object of an earlier release does not start a container again", async () => {
  const object = durableObject();
  await visit(object.instance());
  await object.instance({ version: "v2" }).alarm();
  assert.equal(object.starts, 1);
});

test("a rollout that stops the container does not start it again", async () => {
  const object = durableObject();
  const writer = object.instance();
  await visit(writer);
  object.container.running = false;
  const rollout = new Error("Runtime signalled the container to exit due to a new version rollout: 0");
  assert.throws(() => writer.onError(rollout), /rollout/);
  await writer.settled();
  await writer.alarm();
  assert.equal(object.starts, 1);
});

test("a container that keeps dying is started again twice at most until someone uses it", async () => {
  const object = durableObject();
  await visit(object.instance());
  for (let i = 0; i < 5; i++) await object.instance().alarm();
  assert.equal(object.starts, 3);

  assert.equal(await visit(object.instance()), 200);
  await object.instance().alarm();
  assert.equal(object.starts, 5, "a visit allows new restarts");
});

test("a restart that fails does not fail the alarm", async () => {
  const object = durableObject();
  await visit(object.instance());
  object.boot = Promise.reject(new Error("the container is not running"));
  object.boot.catch(() => {});
  await object.instance().alarm();
  assert.equal(object.starts, 2);
});

test("busy periods save at most one row a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const object = durableObject();
  const writer = object.instance();
  for (let i = 0; i < 30; i++) await visit(writer);
  assert.equal(object.puts, 1);
  t.mock.timers.tick(MINUTE);
  await visit(writer);
  assert.equal(object.puts, 2);
});
