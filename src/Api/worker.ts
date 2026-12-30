import { Container, type StopParams } from "@cloudflare/containers";
import {
  CAPACITY_HINT_HEADER,
  CAPACITY_POOL_HEADER,
  CapacityRouter,
  WORKSPACE_HEADER,
  WarmupThrottle,
  isTieredCapacityEnabled,
  isPublicAuthRequest,
  parseCapacityPool,
  parseDocumentCaptureExtractionPool,
  resolvePoolContainerName,
  resolveWriterContainerName,
} from "./container-capacity";
import {
  BuildMismatchError,
  StartupInterruptedError,
  buildContainerEnvVars,
  errorText,
  isStartupTransient,
  requirePersistentDatabase,
  resolveInternalSyncKey,
  serviceUnavailable,
  sleep,
  stripInternalResponseHeaders,
} from "./container-shared";
import { shouldSkipPortsReady, type ReadyTiming } from "./ports-ready";
import {
  HEALTH_READY_BUDGET_MS,
  READY_BUDGET_HEADER,
  ReadyBudgetExceededError,
  SingleFlight,
  awaitWithinBudget,
  readyDeadlineFromHeader,
  withReadyBudget,
  withoutReadyBudgetHeader,
} from "./ready-budget";
import {
  RestoreState,
  bufferRequest,
  containerFailureResponse,
  fetchFromContainer,
  isDocumentCaptureUploadRoute,
  isDocumentCaptureWarmupRequest,
  maxRequestBodyBytesForRoute,
  readTurnstileAuthBody,
  shouldInvalidateAfter,
  toRequest,
  turnstileActionForRoute,
  watchContainerExit,
  type ContainerHost,
  type RequestReach,
} from "./container-proxy";
import { constantTimeEqual } from "./constant-time";
import {
  StartingPool,
  canUseFreePoolFallback,
  routeFreePoolRequest,
  routePublicAuthRequest,
} from "./auth-pool-fallback";
import { ContainerInUse, isRolloutExit } from "./lost-container";
import { RuntimeFlags, TIERED_CAPACITY_FLAG_KEY, AUTH_CAPACITY_FLAG_KEY } from "./runtime-flags";
import { fetchFromStub } from "./stub-fetch";
import {
  isServerTimingEnabled,
  logSlowWorkerRequest,
  scrubPathForLog,
  withServerTiming,
  type TimingSegment,
} from "./server-timing";
import type { Env } from "./worker-env";
import { AccountGoApiContainerV2 } from "./worker-container-v2";

export { constantTimeEqual };
export { errorText, isTransientContainerError } from "./container-errors";
export {
  isTieredCapacityEnabled,
  resolveContainerInstanceType,
  resolveWriterContainerName,
} from "./container-capacity";
export type { Env } from "./worker-env";
export { AccountGoApiContainerV2 };

const CONTAINER_PORT = 8001;
const PORT_READY_TIMEOUT_MS = 90_000;
/** Idle sleep (not forever keep-warm); balances cost vs cold starts. */
const SLEEP_AFTER_MINUTES = 15;
/** Retries for transient container proxy/start races during cold start. */
const CONTAINER_RETRY_ATTEMPTS = 4;
const CONTAINER_RETRY_BASE_DELAY_MS = 750;

export class AccountGoApiContainer extends Container<Env> {
  private readonly restoreState = new RestoreState();
  private readonly host: ContainerHost;
  private readonly portsReadyFlight = new SingleFlight<void>();
  private initPromise: Promise<void> | null = null;
  private loggedMismatch = false;
  private readonly inUse: ContainerInUse;

  /** True only while the running container is the one the last build check passed against. */
  get restored(): boolean {
    return this.restoreState.restored;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx as DurableObjectState, env);
    this.defaultPort = CONTAINER_PORT;
    this.sleepAfter = `${SLEEP_AFTER_MINUTES}m`;
    this.inUse = new ContainerInUse(
      ctx.storage,
      env.CF_VERSION_METADATA?.id ?? "dev",
      SLEEP_AFTER_MINUTES * 60_000
    );
    this.enableInternet = true;
    this.envVars = buildContainerEnvVars(
      this.env as unknown as Record<string, unknown>,
      CONTAINER_PORT,
      "v1"
    );
    const self = this;
    this.host = {
      get restored() {
        return self.restored;
      },
      isRunning: () => this.container.running,
      ensureReady: () => this.ensurePortsReady(),
      ensureRestored: (readyTiming) => this.ensureInitialized(readyTiming),
      invalidate: (reason) => this.invalidate(reason),
      dispatch: (request) => this.dispatch(request),
      log: (message) => console.warn(`[worker] ${message}`),
    };
  }

  override onStop(_params: StopParams) {
    this.invalidate("container stopped");
    this.loggedMismatch = false;
  }

  override onError(error: unknown) {
    // A rollout exit arrives here, not in onStop.
    if (!this.container.running) this.invalidate(`container error: ${errorText(error)}`);
    if (isRolloutExit(errorText(error))) this.saveInUse(this.inUse.clear());
    return super.onError(error);
  }

  override async onActivityExpired() {
    await this.inUse.clear();
    await super.onActivityExpired();
  }

  /**
   * The library's alarm runs all the time the container does, and also when the object or the container has been
   * lost, so this is where a lost container is noticed. The library has removed its alarm by then; starting the
   * container sets a new one.
   */
  override async alarm(alarmProps?: AlarmInvocationInfo) {
    await super.alarm(alarmProps);
    if (this.ctx.container?.running) return;
    try {
      if (!(await this.inUse.claimRestart())) return;
      console.warn("[worker] container lost while in use; starting it again");
      await this.ensurePortsReady();
      await this.ensureInitialized();
    } catch (err) {
      console.warn(`[worker] restart of a lost container failed: ${errorText(err)}`);
    }
  }

  private saveInUse(work: Promise<void>): void {
    this.ctx.waitUntil(work.catch((err) => console.warn(`[worker] in-use record not saved: ${errorText(err)}`)));
  }

  private invalidate(reason: string): void {
    if (this.restoreState.invalidate()) {
      console.warn(`[worker] restore required: ${reason}`);
    }
  }

  private ensurePortsReady(): Promise<void> {
    const flight = this.portsReadyFlight.run(async () => {
      // A container that is not running comes back empty; it must be restored before it serves anything.
      if (!this.container.running) this.invalidate("container is starting");
      // Rejects as soon as the container exits, so the next request can start it again.
      await this.startAndWaitForPorts({
        ports: CONTAINER_PORT,
        cancellationOptions: { portReadyTimeoutMS: PORT_READY_TIMEOUT_MS },
      });
    });
    // Keep-alive only. The next request joins this flight if start-up is still running.
    this.ctx.waitUntil(flight.catch(() => {}));
    return flight;
  }

  /**
   * Raw port fetch. Unlike the library's containerFetch it never starts a container, so a request can
   * only reach an instance that went through ensurePortsReady and the build check.
   */
  private async dispatch(request: Request): Promise<Response> {
    // Keeps sleepAfter from expiring while a request is in flight (containerFetch did this for us).
    this.renewActivityTimeout();
    try {
      return await this.ctx.container!.getTcpPort(CONTAINER_PORT).fetch(request);
    } finally {
      this.renewActivityTimeout();
    }
  }

  /** Internal build-check / restore calls; replayable because a failed restore is redone in full. */
  private containerFetchWithRetry(
    input: string,
    init: RequestInit | undefined,
    label: string,
    readyTiming?: ReadyTiming
  ): Promise<Response> {
    return fetchFromContainer(this.host, () => new Request(input, init), {
      label,
      method: init?.method ?? "GET",
      requireRestored: false,
      replayable: true,
      readyTiming,
      attempts: CONTAINER_RETRY_ATTEMPTS,
      baseDelayMs: CONTAINER_RETRY_BASE_DELAY_MS,
      sleep,
    });
  }

  private async initialize(readyTiming?: ReadyTiming): Promise<void> {
    const token = this.restoreState.current();
    watchContainerExit(this.ctx.container, this.restoreState, token, (m) => console.warn(`[worker] ${m}`));
    requirePersistentDatabase(this.env);
    const syncKey = resolveInternalSyncKey(this.env);

    // Build check (1.2.4)
    if (this.env.BUILD_SHA) {
      if (!syncKey) {
        console.error(
          "Cold start check failed: INTERNAL_SYNC_KEY (or SECRET_KEY fallback) is not configured."
        );
        throw new Error("INTERNAL_SYNC_KEY is not configured.");
      }

      const buildRes = await this.containerFetchWithRetry(
        "http://127.0.0.1:8001/api/internal/build",
        {
          method: "GET",
          headers: { "x-internal-key": syncKey },
        },
        "build-check",
        readyTiming
      );

      if (!buildRes.ok) {
        const errText = await buildRes.text().catch(() => "");
        console.error(
          `[worker] Build check failed: status=${buildRes.status} body=${errText.slice(0, 300)}`
        );
        throw new Error(`Build check failed with status ${buildRes.status}`);
      }

      const buildData = (await buildRes.json()) as { sha?: string };
      const containerSha = buildData?.sha?.trim();
      const expectedSha = this.env.BUILD_SHA.trim();

      if (containerSha && expectedSha && containerSha !== expectedSha) {
        if (!this.loggedMismatch) {
          this.loggedMismatch = true;
          console.warn(
            `[worker] BUILD_SHA mismatch: container=${containerSha}, expected=${expectedSha}. Destroying container.`
          );
        }
        await this.destroy();
        throw new BuildMismatchError("Container build version mismatch, reloading...");
      }
    }

    // Commit only if the build check ran against the container that is running now.
    if (!this.container.running || !this.restoreState.commit(token)) {
      throw new StartupInterruptedError();
    }
  }

  /** Single-flight init with one full retry after a transient container death. */
  private async ensureInitialized(readyTiming?: ReadyTiming): Promise<void> {
    if (this.restored) return;

    const runOnce = async (): Promise<void> => {
      const p = (this.initPromise ??= this.initialize(readyTiming));
      try {
        await p;
      } finally {
        // Settled either way; a later invalidation must start a fresh restore.
        if (this.initPromise === p) {
          this.initPromise = null;
        }
      }
    };

    try {
      await runOnce();
    } catch (err) {
      if (!isStartupTransient(err)) {
        throw err;
      }
      console.warn(`[worker] initialize retry after transient failure: ${errorText(err)}`);
      await sleep(CONTAINER_RETRY_BASE_DELAY_MS);
      const readyStarted = Date.now();
      await this.ensurePortsReady();
      if (readyTiming) readyTiming.readyMs += Date.now() - readyStarted;
      await runOnce();
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const timingEnabled = isServerTimingEnabled(this.env);
    const workerStarted = Date.now();
    const cold = !this.restored;
    const scrubbedRoute = scrubPathForLog(url.pathname);
    const readyTiming: ReadyTiming = { readyMs: 0 };
    const readyDeadline = readyDeadlineFromHeader(request.headers.get(READY_BUDGET_HEADER));

    const finish = (response: Response, extra: TimingSegment[] = []): Response => {
      const workerMs = Date.now() - workerStarted;
      const segments: TimingSegment[] = [];
      if (readyTiming.readyMs > 0) {
        segments.push({ name: "ready", dur: readyTiming.readyMs });
      }
      segments.push(...extra, { name: "worker", dur: workerMs });
      if (cold) segments.push({ name: "cold", desc: "1" });
      const timed = withServerTiming(response, segments, timingEnabled);
      logSlowWorkerRequest({
        route: scrubbedRoute,
        status: timed.status,
        segments,
        workerMs,
      });
      return timed;
    };

    const failed = (err: unknown, what: string, mayHaveReached = false): Response => {
      const response = containerFailureResponse(err, mayHaveReached, this.env.CF_VERSION_METADATA?.timestamp);
      // Expected on a cold start: the Worker tries the other pool and logs one line for the whole request.
      if (err instanceof ReadyBudgetExceededError) return response;
      // initialize() already warns about a build mismatch.
      if (!(err instanceof BuildMismatchError)) console.error(`[worker] ${what}:`, err);
      return finish(response);
    };

    // Handle restart endpoint
    if (url.pathname === "/restart-container" || request.headers.get("x-restart-container") === "true") {
      const secret = this.env.SECRET_KEY || this.env.SECRET__key;
      const providedKey = request.headers.get("x-internal-key");
      if (!secret || !providedKey || !constantTimeEqual(secret, providedKey)) {
        return finish(
          new Response(
            JSON.stringify({
              title: "Not Found",
              status: 404,
              detail: "Not Found",
            }),
            { status: 404, headers: { "content-type": "application/problem+json" } }
          )
        );
      }

      try {
        await this.destroy();
      } catch (err: unknown) {
        console.error("[worker] Failed to destroy container on restart:", err);
        return finish(
          new Response(
            JSON.stringify({
              title: "Internal Server Error",
              status: 500,
              detail: "Failed to restart container",
            }),
            { status: 500, headers: { "content-type": "application/problem+json" } }
          )
        );
      }
      this.invalidate("container restarted");
      this.loggedMismatch = false;
      return finish(
        new Response(JSON.stringify({ status: "container restarted" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }

    // 1. Wait for container to be ready (skip when already running + restored)
    if (!shouldSkipPortsReady(this.container.running, this.restored)) {
      try {
        const readyStarted = Date.now();
        await awaitWithinBudget(this.ensurePortsReady(), readyDeadline);
        readyTiming.readyMs += Date.now() - readyStarted;
      } catch (err) {
        return failed(err, "Container startup timed out or failed");
      }
    }

    // 2. Build check (single-flight across concurrent requests)
    if (!this.restored) {
      try {
        await awaitWithinBudget(this.ensureInitialized(readyTiming), readyDeadline);
      } catch (err) {
        return failed(err, "Container initialization failed");
      }
    }

    // 3. Strip internal headers before forwarding to container
    const cleanHeaders = new Headers(request.headers);
    cleanHeaders.delete("x-container-name");
    cleanHeaders.delete("x-internal-key");
    cleanHeaders.delete("x-restart-container");
    cleanHeaders.delete(READY_BUDGET_HEADER);

    const httpUrl = request.url.replace(/^https:/i, "http:");
    const maxBytes = maxRequestBodyBytesForRoute(url.pathname, request.method);

    const reach: RequestReach = { mayHaveReached: false };
    try {
      // Buffered so a retry resends the same bytes.
      const buffered = await bufferRequest(httpUrl, request, cleanHeaders, { maxBytes });
      const containerStarted = Date.now();
      const containerRes = await fetchFromContainer(this.host, () => toRequest(buffered), {
        label: `proxy ${request.method} ${scrubbedRoute}`,
        method: request.method,
        requireRestored: true,
        readyTiming,
        reach,
        readyDeadline,
        attempts: CONTAINER_RETRY_ATTEMPTS,
        baseDelayMs: CONTAINER_RETRY_BASE_DELAY_MS,
        sleep,
      });
      const containerMs = Date.now() - containerStarted;
      this.saveInUse(this.inUse.renew());

      if (containerRes.status === 101) {
        return containerRes;
      }

      return finish(containerRes, [{ name: "container", dur: containerMs }]);
    } catch (err) {
      // Never rethrow: uncaught DO exceptions become Issues "failed invocation" with no Retry-After.
      if (shouldInvalidateAfter(err)) this.invalidate("proxy failed");
      return failed(err, `Proxy failed method=${request.method} path=${scrubbedRoute}`, reach.mayHaveReached);
    }
  }
}

/** Runtime switches read from the FLAGS KV namespace (per isolate, 30 s). */
const runtimeFlags = new RuntimeFlags();
/** Workspace slug → capacity pool, learnt from API responses (per isolate). */
const capacityRouter = new CapacityRouter();
/** Per-isolate throttle (60 s) for non-blocking paid-pool warm-up pings from capabilities requests. */
const captureWarmupThrottle = new WarmupThrottle(60_000);
/** Whether the V1 container was still starting a moment ago (per isolate). */
const v1StartingPool = new StartingPool();
let loggedContainerName = false;

interface TurnstileVerifyResponse {
  success: boolean;
  action?: string;
  hostname?: string;
  "error-codes"?: string[];
}

async function verifyTurnstile(
  token: unknown,
  expectedAction: string,
  secret: string | undefined,
  hostnamesConfig: string | undefined,
  clientIp: string | null
): Promise<boolean> {
  // If no secret configured, skip gating (allows running when Turnstile is disabled)
  if (!secret) return true;

  const expectedHostnames = new Set(
    (hostnamesConfig ?? "localhost, 127.0.0.1, accountgo.dev, app.accountgo.dev")
      .split(",")
      .map((hostname) => hostname.trim())
      .filter(Boolean)
  );

  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 2048 ||
    expectedHostnames.size === 0
  ) {
    return false;
  }

  let result: TurnstileVerifyResponse;
  try {
    const body = new URLSearchParams({
      secret,
      response: token,
    });
    if (clientIp) {
      body.set("remoteip", clientIp);
    }

    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body,
    });
    if (!r.ok) throw new Error(`siteverify ${r.status}`);
    result = (await r.json()) as TurnstileVerifyResponse;
  } catch {
    return false;
  }

  if (
    !result.success ||
    result.action !== expectedAction ||
    !result.hostname ||
    !expectedHostnames.has(result.hostname)
  ) {
    return false;
  }

  return true;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return stripInternalResponseHeaders(await handleWorkerFetch(withoutReadyBudgetHeader(request), env, ctx));
  },
};

async function handleWorkerFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/healthz" || url.pathname === "/readyz") {
    return new Response(
      JSON.stringify({ status: "healthy", runtime: "cloudflare-container-dotnet11" }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  const expectedAction = turnstileActionForRoute(url.pathname, request.method);

  if (expectedAction) {
    let bodyText = "";
    let token: string | null = request.headers.get("cf-turnstile-response");

    try {
      const read = await readTurnstileAuthBody(request);
      if (!read.ok) return read.response;
      bodyText = read.bodyText;
      if (bodyText) {
        const parsed = JSON.parse(bodyText);
        if (parsed && typeof parsed["cf-turnstile-response"] === "string") {
          token = parsed["cf-turnstile-response"];
        }
      }
    } catch {
      // Fall back to header
    }

    const clientIp = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for");
    const isValid = await verifyTurnstile(
      token,
      expectedAction,
      env.TURNSTILE_SECRET,
      env.TURNSTILE_HOSTNAMES,
      clientIp
    );

    if (!isValid) {
      return new Response(
        JSON.stringify({
          title: "Forbidden",
          status: 403,
          detail: "Turnstile verification failed",
        }),
        { status: 403, headers: { "content-type": "application/problem+json" } }
      );
    }

    request = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bodyText,
    });
  }

  const isAdminRequest =
    url.pathname === "/restart-container" || request.headers.get("x-restart-container") === "true";

  let containerName: string;

  if (isAdminRequest) {
    const secret = env.SECRET_KEY || env.SECRET__key;
    const providedKey = request.headers.get("x-internal-key");
    if (!secret || !providedKey || !constantTimeEqual(secret, providedKey)) {
      return new Response(
        JSON.stringify({
          title: "Not Found",
          status: 404,
          detail: "Not Found",
        }),
        { status: 404, headers: { "content-type": "application/problem+json" } }
      );
    }

    const versionId = env.CF_VERSION_METADATA?.id || "dev";
    const defaultName = resolveWriterContainerName(versionId);
    containerName = request.headers.get("x-container-name") || defaultName;
  } else {
    const versionId = env.CF_VERSION_METADATA?.id || "dev";
    containerName = resolveWriterContainerName(versionId);

    const isDev =
      !env.CF_VERSION_METADATA?.id ||
      env.CF_VERSION_METADATA.id === "dev" ||
      env.ENVIRONMENT !== "Production";
    if (!loggedContainerName && isDev) {
      loggedContainerName = true;
      console.warn(`[worker] Routing public request to container: ${containerName}`);
    }
  }

  // Route document capture uploads to the V2 paid pool when DOCUMENT_CAPTURE_EXTRACTION_POOL=paid
  // (applies whether or not tiered capacity is enabled). Other capture routes stay on their current route.
  const captureExtractionPool = parseDocumentCaptureExtractionPool(env.DOCUMENT_CAPTURE_EXTRACTION_POOL);
  if (!isAdminRequest && captureExtractionPool === "paid") {
    const method = request.method.toUpperCase();
    if (method === "POST" && isDocumentCaptureUploadRoute(url.pathname)) {
      const binding = env.CONTAINER_V2;
      if (!binding) {
        console.error(
          "[worker] DOCUMENT_CAPTURE_EXTRACTION_POOL=paid but CONTAINER_V2 binding is missing"
        );
        return serviceUnavailable(
          "SERVICE_MISCONFIGURED",
          "Document capture extraction pool is misconfigured",
          30
        );
      }
      const headers = new Headers(request.headers);
      headers.set(CAPACITY_POOL_HEADER, "paid");
      const versionId = env.CF_VERSION_METADATA?.id || "dev";
      const name = resolvePoolContainerName("paid", versionId);
      return fetchFromStub(
        () => binding.get(binding.idFromName(name), { locationHint: "enam" }),
        new Request(request, { headers })
      );
    }

    // Opt-in non-blocking warm-up of the V2 paid pool when a scan panel opens (?warmup=1), throttled to 1/60s per isolate.
    if (
      isDocumentCaptureWarmupRequest(url.pathname, method, url.search) &&
      env.CONTAINER_V2 &&
      captureWarmupThrottle.shouldRun()
    ) {
      const versionId = env.CF_VERSION_METADATA?.id || "dev";
      const name = resolvePoolContainerName("paid", versionId);
      const stub = env.CONTAINER_V2.get(env.CONTAINER_V2.idFromName(name), { locationHint: "enam" });
      const warmupUrl = new URL("/health", url.origin);
      const warmupRequest = new Request(warmupUrl.toString(), {
        method: "GET",
        headers: { [CAPACITY_POOL_HEADER]: "paid" },
      });
      ctx.waitUntil(
        stub.fetch(warmupRequest).then(
          (res) => res.body?.cancel(),
          (err) => console.warn(`[worker] capture pool warm-up failed: ${errorText(err)}`)
        )
      );
    }
  }

  // Only pre-workspace authentication uses this independent V2 switch; workspace routing is unchanged.
  if (!isAdminRequest && isPublicAuthRequest(url.pathname) && env.CONTAINER_V2 &&
      await runtimeFlags.isEnabled(env.FLAGS, AUTH_CAPACITY_FLAG_KEY, isTieredCapacityEnabled(env.AUTH_CAPACITY_ENABLED))) {
    const versionId = env.CF_VERSION_METADATA?.id || "dev";
    const v2Name = resolvePoolContainerName("paid", versionId);
    const containerV2 = env.CONTAINER_V2;
    return routePublicAuthRequest({
      request,
      url,
      getV2Stub: () => containerV2.get(containerV2.idFromName(v2Name), { locationHint: "enam" }),
      getV1Stub: () => env.CONTAINER.get(env.CONTAINER.idFromName(containerName), { locationHint: "enam" }),
    });
  }

  if (!isAdminRequest && url.pathname === "/health") {
    request = withReadyBudget(request, HEALTH_READY_BUDGET_MS);
  }

  // The FLAGS KV value (runtime switch, no deploy) wins over the deployed TIERED_CAPACITY_ENABLED var.
  const useV2 = await runtimeFlags.isEnabled(
    env.FLAGS,
    TIERED_CAPACITY_FLAG_KEY,
    isTieredCapacityEnabled(env.TIERED_CAPACITY_ENABLED)
  );
  if (useV2) {
    // Pool by workspace plan: paid workspaces get a V2 container on CONTAINER_INSTANCE_TYPE_PAID. Free
    // workspaces, slugs the router has not learnt yet and requests without a workspace (sign-in, refresh,
    // workspace list) stay on V1. Both are "lite", but a durable_object-scheduled lite container gets the
    // documented 256 MiB (.NET heap limit 154 MB) while V1's gets far more (459 MB): the app needs 316-421 MiB,
    // so on V2 lite a signed-in refresh pushes it into continuous GC and the whole process stalls (2026-10-31).
    const slug = request.headers.get(WORKSPACE_HEADER);
    const pool = isAdminRequest
      ? parseCapacityPool(request.headers.get(CAPACITY_POOL_HEADER)) ?? "free"
      : capacityRouter.poolFor(slug);
    if (pool === "free") {
      const getV1Stub = () => env.CONTAINER.get(env.CONTAINER.idFromName(containerName), { locationHint: "enam" });
      const containerV2 = env.CONTAINER_V2;
      const response =
        containerV2 && !isAdminRequest && canUseFreePoolFallback(request, url)
          ? await routeFreePoolRequest({
              request,
              url,
              getV1Stub,
              getV2Stub: () => {
                const name = resolvePoolContainerName("paid", env.CF_VERSION_METADATA?.id || "dev");
                return containerV2.get(containerV2.idFromName(name), { locationHint: "enam" });
              },
              v1: v1StartingPool,
            })
          : await fetchFromStub(getV1Stub, request, { replayReads: !isAdminRequest });
      const hint = parseCapacityPool(response.headers.get(CAPACITY_HINT_HEADER));
      if (hint) capacityRouter.remember(slug, hint);
      return response;
    }
    const binding = env.CONTAINER_V2;
    if (!binding) {
      console.error(
        "[worker] TIERED_CAPACITY_ENABLED=true but CONTAINER_V2 binding is missing"
      );
      return serviceUnavailable(
        "SERVICE_MISCONFIGURED",
        "Tiered capacity is misconfigured",
        30
      );
    }
    const versionId = env.CF_VERSION_METADATA?.id || "dev";
    const poolContainerName =
      isAdminRequest && request.headers.get("x-container-name")
        ? containerName
        : resolvePoolContainerName(pool, versionId);
    const headers = new Headers(request.headers);
    headers.set(CAPACITY_POOL_HEADER, pool);
    const response = await fetchFromStub(
      () => binding.get(binding.idFromName(poolContainerName), { locationHint: "enam" }),
      new Request(request, { headers }),
      { replayReads: !isAdminRequest }
    );
    const hint = parseCapacityPool(response.headers.get(CAPACITY_HINT_HEADER));
    if (hint) capacityRouter.remember(slug, hint);
    return response;
  }

  // Prefer US placement for new Durable Objects (existing DO names keep their original region).
  return fetchFromStub(
    () => env.CONTAINER.get(env.CONTAINER.idFromName(containerName), { locationHint: "enam" }),
    request,
    { replayReads: !isAdminRequest }
  );
}
