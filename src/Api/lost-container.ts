// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Remembers across Durable Object instances that the container is in use. Cloudflare can replace the object at any
 * time, and the container sometimes goes with it. The library then waits for the next request to start a new one, and
 * that visitor pays for the whole start-up. With this record the new object can start it straight away.
 */

export interface InUseStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T, options?: { allowUnconfirmed?: boolean }): Promise<void>;
  delete(key: string): Promise<boolean>;
}

type InUse = { until: number; version: string; restarts: number };

const KEY = "accountgo:container-in-use";
const SAVE_EVERY_MS = 60_000;
/** Restarts without a request in between; a container that keeps dying must not be kept running for nobody. */
const MAX_RESTARTS = 2;

export class ContainerInUse {
  private savedUntil = 0;
  private readonly storage: InUseStorage;
  private readonly version: string;
  private readonly idleMs: number;

  /** `idleMs` is how long the container stays up after its last request. */
  constructor(storage: InUseStorage, version: string, idleMs: number) {
    this.storage = storage;
    this.version = version;
    this.idleMs = idleMs;
  }

  /** The container answered a request. Saved at most once a minute, without holding back the response. */
  async renew(): Promise<void> {
    const until = Date.now() + this.idleMs;
    if (until - this.savedUntil < SAVE_EVERY_MS) return;
    this.savedUntil = until;
    await this.storage.put<InUse>(KEY, { until, version: this.version, restarts: 0 }, { allowUnconfirmed: true });
  }

  /** The container is meant to stop. */
  async clear(): Promise<void> {
    this.savedUntil = 0;
    await this.storage.delete(KEY);
  }

  /** Whether a container that is gone should be started again. Each yes counts as one restart. */
  async claimRestart(): Promise<boolean> {
    const inUse = await this.storage.get<InUse>(KEY);
    if (!inUse) return false;
    // Each release has its own object, so one from an earlier release must stay down.
    if (inUse.version !== this.version || inUse.until <= Date.now() || inUse.restarts >= MAX_RESTARTS) {
      await this.clear();
      return false;
    }
    await this.storage.put<InUse>(KEY, { ...inUse, restarts: inUse.restarts + 1 });
    return true;
  }
}

/** A deploy stops the containers it replaces; that is not a loss. */
export function isRolloutExit(errorMessage: string): boolean {
  return errorMessage.includes("version rollout");
}
