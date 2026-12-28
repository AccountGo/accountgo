// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pre-dispatch readiness budget shared by the Worker and both Durable Objects.
 * It limits how long a request waits for start-up, never a request that may have reached the app.
 */

export const READY_BUDGET_HEADER = "x-accountgo-ready-budget-ms";
export const READY_BUDGET_MIN_MS = 1;
export const READY_BUDGET_MAX_MS = 90_000;
export const AUTH_POOL_ATTEMPT_BUDGET_MS = 4_000;
export const AUTH_FALLBACK_DEADLINE_MS = 90_000;
export const AUTH_FALLBACK_MIN_ROUND_MS = 1_000;
/** Enough for a running container's build check; one that is starting needs far longer. */
export const FREE_POOL_FIRST_BUDGET_MS = 2_000;
/** /health answers "starting" after this long instead of leaving the caller waiting for the whole start-up. */
export const HEALTH_READY_BUDGET_MS = 30_000;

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

/** Epoch ms by which start-up must finish for this request; undefined when the request has no budget. */
export function readyDeadlineFromHeader(raw: string | null | undefined): number | undefined {
  const budgetMs = parseReadyBudgetMs(raw);
  return budgetMs === undefined ? undefined : Date.now() + budgetMs;
}

/** Drops a client-supplied budget: only the Worker may set one. */
export function withoutReadyBudgetHeader(request: Request): Request {
  if (!request.headers.has(READY_BUDGET_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(READY_BUDGET_HEADER);
  return new Request(request, { headers });
}

export function withReadyBudget(request: Request, budgetMs: number): Request {
  const headers = new Headers(request.headers);
  headers.set(READY_BUDGET_HEADER, String(budgetMs));
  return new Request(request, { headers });
}

/**
 * Waits for shared start-up work, but only until the deadline. The work is not cancelled, so the next
 * request can join it, and the race handles a late rejection.
 */
export async function awaitWithinBudget<T>(work: Promise<T>, deadlineAt: number | undefined): Promise<T> {
  if (deadlineAt === undefined) return work;
  let timer!: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadyBudgetExceededError()), Math.max(0, deadlineAt - Date.now()));
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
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
