import type { PreparedAdmission } from "../../core/src/index.ts";

/** The local write policy that the host reads from the data directory. */
export interface WritePolicy {
  writes: "open" | "stopped";
  refusedKeys: ReadonlySet<string>;
  /** Hashes of texts that this server neither takes nor keeps. */
  refusedBodies: ReadonlySet<string>;
}

export const OPEN_WRITE_POLICY: WritePolicy = {
  writes: "open",
  refusedKeys: new Set(),
  refusedBodies: new Set(),
};

/** The record as if its writer had sent no body, when the body is refused. */
export const withoutRefusedBody = (
  p: PreparedAdmission,
  refused: ReadonlySet<string>,
): PreparedAdmission =>
  p.body !== null && refused.has(p.header.content!.hash)
    ? { ...p, body: null }
    : p;

/** One active admission and this many waiting places, across the write routes. */
const WAITING_PLACES = 64;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The largest window setting the server accepts, for either scope. */
export const MAX_RATE_SETTING = 100_000;
/** Live charges held for all identities together, with their bookkeeping. */
export const RATE_HISTORY_CAPACITY = 200_000;

/** A window length in records, or null when that window is off. */
export interface WriteRateSetting {
  minute: number | null;
  day: number | null;
}

export type RateDecision =
  | { kind: "ok" }
  | {
      kind: "limit";
      scope: "key" | "network";
      limit: number;
      period: "minute" | "day";
      retryAfter: number;
    }
  | { kind: "capacity" };

interface RateScope {
  key: string;
  times: number[];
  head: number;
}

/**
 * Sliding windows over elapsed time. A charge counts in (now - window, now].
 * Charges live in memory only. Expiry walks the shared order from its front,
 * so a request never scans the histories of other identities.
 */
export class WriteRates {
  private scopes = new Map<string, RateScope>();
  private order: { scope: RateScope; time: number }[] = [];
  private head = 0;
  constructor(
    private setting: WriteRateSetting,
    private capacity = RATE_HISTORY_CAPACITY,
  ) {}

  private expire(now: number): void {
    const window = this.setting.day !== null ? DAY_MS : MINUTE_MS;
    const cutoff = now - window;
    while (
      this.head < this.order.length &&
      this.order[this.head].time <= cutoff
    ) {
      const scope = this.order[this.head++].scope;
      scope.head++;
      if (scope.head === scope.times.length) this.scopes.delete(scope.key);
      else if (scope.head > 64 && scope.head * 2 >= scope.times.length) {
        scope.times = scope.times.slice(scope.head);
        scope.head = 0;
      }
    }
    if (this.head > 1024 && this.head * 2 >= this.order.length) {
      this.order = this.order.slice(this.head);
      this.head = 0;
    }
  }

  /** Check one scope and charge it only when it is permitted. */
  take(scope: "key" | "network", id: string, now: number): RateDecision {
    this.expire(now);
    const key = `${scope}:${id}`;
    const entry = this.scopes.get(key);
    const times = entry?.times ?? [];
    const head = entry?.head ?? 0;
    let wait = 0;
    let limit = 0;
    let period: "minute" | "day" = "minute";
    if (this.setting.minute !== null) {
      const cutoff = now - MINUTE_MS;
      let lo = head;
      let hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= cutoff) lo = mid + 1;
        else hi = mid;
      }
      if (times.length - lo >= this.setting.minute) {
        wait = times[lo] + MINUTE_MS - now;
        limit = this.setting.minute;
        period = "minute";
      }
    }
    if (this.setting.day !== null && times.length - head >= this.setting.day) {
      const dayWait = times[head] + DAY_MS - now;
      // The longer wait wins; a tie goes to the day.
      if (dayWait >= wait) {
        wait = dayWait;
        limit = this.setting.day;
        period = "day";
      }
    }
    if (limit)
      return {
        kind: "limit",
        scope,
        limit,
        period,
        retryAfter: Math.max(1, Math.ceil(wait / 1000)),
      };
    if (this.order.length - this.head >= this.capacity)
      return { kind: "capacity" };
    const target = entry ?? { key, times: [], head: 0 };
    if (!entry) this.scopes.set(key, target);
    target.times.push(now);
    this.order.push({ scope: target, time: now });
    return { kind: "ok" };
  }
}

/**
 * The single place for HTTP dictionary writes. It stands before the object
 * writes, so a refused request stores nothing. Reading an upload and waiting
 * for evaluation happen outside it.
 */
export class WriteQueue {
  private active = false;
  private waiters: ((release: () => void) => void)[] = [];

  /** A release function, or null when the waiting places are full. */
  enter(): Promise<(() => void) | null> {
    if (!this.active) {
      this.active = true;
      return Promise.resolve(this.release());
    }
    if (this.waiters.length >= WAITING_PLACES) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private release(): () => void {
    return () => {
      const next = this.waiters.shift();
      if (next) next(this.release());
      else this.active = false;
    };
  }
}
