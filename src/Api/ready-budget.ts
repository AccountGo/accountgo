// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pre-dispatch readiness budget shared by the Worker and both Durable Objects.
 * The budget covers only work before a request may have reached the app.
 */

export const READY_BUDGET_HEADER = "x-accountgo-ready-budget-ms";
export const READY_BUDGET_MIN_MS = 1;
export const READY_BUDGET_MAX_MS = 90_000;
export const AUTH_POOL_ATTEMPT_BUDGET_MS = 4_000;
export const AUTH_FALLBACK_DEADLINE_MS = 90_000;
export const AUTH_FALLBACK_MIN_ROUND_MS = 1_000;
export const PORT_POLL_INTERVAL_MS = 500;
export const PORT_PROBE_TIMEOUT_MS = 3_000;

/** Budget ran out before the user's request was dispatched. Message avoids transient-error match words. */
export class ReadyBudgetExceededError extends Error {
  constructor() {
    super("Readiness budget exhausted before the request was sent");
    this.name = "ReadyBudgetExceededError";
  }
}

export function parseReadyBudgetMs(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(READY_BUDGET_MAX_MS, Math.max(READY_BUDGET_MIN_MS, Math.floor(parsed)));
}

export function stripReadyBudgetHeader(headers: Headers): void {
  headers.delete(READY_BUDGET_HEADER);
}

export function readyDeadlineFromHeader(
  raw: string | null | undefined,
  now: () => number = Date.now
): ReadyDeadline | undefined {
  const budgetMs = parseReadyBudgetMs(raw);
  if (budgetMs === undefined) return undefined;
  return createReadyDeadline(budgetMs, now);
}

export type ReadyDeadline = {
  budgetMs: number;
  startedAt: number;
  now: () => number;
  remainingMs: () => number;
  expired: () => boolean;
};

export function createReadyDeadline(
  budgetMs: number,
  now: () => number = Date.now,
  startedAt: number = now()
): ReadyDeadline {
  return {
    budgetMs,
    startedAt,
    now,
    remainingMs() {
      return Math.max(0, startedAt + budgetMs - now());
    },
    expired() {
      return now() >= startedAt + budgetMs;
    },
  };
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for shared start-up work, but only until the deadline.
 * The work itself is not cancelled: a later rejection is swallowed here so it cannot become unhandled,
 * and the next request can join the same in-flight start.
 */
export async function awaitWithinBudget<T>(
  work: Promise<T>,
  deadline: ReadyDeadline | undefined,
  sleep: (ms: number) => Promise<void> = defaultSleep
): Promise<T> {
  if (!deadline) return work;
  void work.catch(() => {});
  if (deadline.expired()) {
    throw new ReadyBudgetExceededError();
  }
  const remaining = deadline.remainingMs();
  let settled = false;
  const winner = await Promise.race([
    work.then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (err) => {
        settled = true;
        return { ok: false as const, err };
      }
    ),
    sleep(remaining).then(() => ({ ok: "budget" as const })),
  ]);
  if (winner.ok === "budget") {
    if (!settled) throw new ReadyBudgetExceededError();
    return work;
  }
  if (!winner.ok) throw winner.err;
  return winner.value;
}

/** One in-flight promise; waiters share it, and a settled flight can be started again. */
export class SingleFlight<T = void> {
  private current: Promise<T> | null = null;

  run(start: () => Promise<T>): Promise<T> {
    if (!this.current) {
      const pending = start().finally(() => {
        if (this.current === pending) this.current = null;
      });
      void pending.catch(() => {});
      this.current = pending;
    }
    return this.current;
  }
}

export async function pollPortUntilReady(opts: {
  probe: () => Promise<void>;
  deadlineAt: number;
  pollIntervalMs: number;
  probeTimeoutMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  port?: number;
}): Promise<void> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const port = opts.port ?? 8001;
  let lastErr: unknown;
  while (now() < opts.deadlineAt) {
    const remaining = opts.deadlineAt - now();
    const probeBudget = Math.max(1, Math.min(opts.probeTimeoutMs, remaining));
    try {
      await Promise.race([
        opts.probe(),
        sleep(probeBudget).then(() => {
          throw new Error(`port ${port} was not accepting connections`);
        }),
      ]);
      return;
    } catch (err) {
      lastErr = err;
      if (now() >= opts.deadlineAt) break;
      await sleep(Math.min(opts.pollIntervalMs, Math.max(0, opts.deadlineAt - now())));
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`port ${port} was not accepting connections`);
}
