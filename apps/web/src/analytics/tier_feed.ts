/**
 * Poller for the backend-annotated RH L3 snapshot.
 *
 * The Worker owns tier inference and D1 persistence; the browser only asks for
 * the prepared exact price levels and rolls them up to the selected tick step.
 *
 * Polling is activity-aware: a visible but abandoned tab slows down and then
 * stops entirely, while user input or a visibility change resumes immediately.
 */

import type { RhTierL3Response } from "../../../shared/rh_tiers/api";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type L3PauseReason = "hidden" | "idle" | null;

export interface L3PollerOptions {
  baseUrl?: string;
  marketId: number;
  symbol?: string;
  onSnapshot: (snapshot: RhTierL3Response) => void;
  onError?: (error: unknown) => void;
  onPauseChange?: (reason: L3PauseReason) => void;
  intervalMs?: number;
  slowIntervalMs?: number;
  idleSlowAfterMs?: number;
  idlePauseAfterMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
}

const MIN_INTERVAL_MS = 1_000;
const ACTIVITY_THROTTLE_MS = 5_000;

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export class L3Poller {
  private readonly baseUrl: string;
  private readonly marketId: number;
  private readonly symbol?: string;
  private readonly onSnapshot: (snapshot: RhTierL3Response) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly onPauseChange?: (reason: L3PauseReason) => void;
  private readonly intervalMs: number;
  private readonly slowIntervalMs: number;
  private readonly idleSlowAfterMs: number;
  private readonly idlePauseAfterMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private stopped = true;
  private failures = 0;
  private lastActivityAt: number;
  private pauseReason: L3PauseReason = null;
  private resumeAfterAbort = false;

  constructor(options: L3PollerOptions) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
    this.marketId = options.marketId;
    this.symbol = options.symbol;
    this.onSnapshot = options.onSnapshot;
    this.onError = options.onError;
    this.onPauseChange = options.onPauseChange;
    this.intervalMs = Math.max(MIN_INTERVAL_MS, options.intervalMs ?? 3_000);
    this.slowIntervalMs = Math.max(MIN_INTERVAL_MS, options.slowIntervalMs ?? 15_000);
    this.idleSlowAfterMs = Math.max(0, options.idleSlowAfterMs ?? 15 * 60_000);
    this.idlePauseAfterMs = Math.max(0, options.idlePauseAfterMs ?? 45 * 60_000);
    this.fetchImpl =
      options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.lastActivityAt = this.now();
  }

  get isRunning(): boolean {
    return !this.stopped;
  }

  get pause(): L3PauseReason {
    return this.pauseReason;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.failures = 0;
    this.pauseReason = null;
    this.resumeAfterAbort = false;
    this.lastActivityAt = this.now();
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    const controller = this.abortController;
    this.abortController = null;
    controller?.abort();
    this.resumeAfterAbort = false;
    this.pauseReason = null;
  }

  /** Poll immediately if the page just became visible again. */
  pollNow(): void {
    if (this.stopped || this.pauseReason !== null) return;
    // A fetch is already in flight. Remember the request and restart from the
    // finally block instead of overwriting the AbortController.
    if (this.abortController !== null) {
      this.resumeAfterAbort = true;
      return;
    }
    this.clearTimer();
    void this.poll();
  }

  /** Register a user action; throttled so pointermove stays cheap. */
  notifyActivity(): void {
    if (this.stopped || this.pauseReason === "hidden") return;

    const now = this.now();
    const idleMs = now - this.lastActivityAt;
    const wasIdle = this.pauseReason === "idle";
    const wasSlow = idleMs >= this.idleSlowAfterMs;

    if (!wasIdle && !wasSlow && idleMs < ACTIVITY_THROTTLE_MS) return;
    this.lastActivityAt = now;

    if (wasIdle) {
      this.pauseReason = null;
      this.onPauseChange?.(null);
      this.pollNow();
      return;
    }

    // Leaving the slow band should restore the normal cadence immediately.
    if (wasSlow) this.pollNow();
  }

  /** Hide the tab: stop timers and abort the request; show it: resume now. */
  handleVisibilityChange(): void {
    if (this.stopped) return;

    if (this.isHidden()) {
      this.enterPause("hidden");
      return;
    }

    this.lastActivityAt = this.now();
    if (this.pauseReason === "hidden") {
      this.pauseReason = null;
      this.onPauseChange?.(null);
    }
    this.pollNow();
  }

  private isHidden(): boolean {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private enterPause(reason: Exclude<L3PauseReason, null>): void {
    if (this.pauseReason === reason) return;
    this.pauseReason = reason;
    this.clearTimer();
    const controller = this.abortController;
    this.abortController = null;
    controller?.abort();
    this.onPauseChange?.(reason);
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.pauseReason !== null) return;
    this.clearTimer();
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.poll();
      },
      Math.max(0, delayMs),
    );
  }

  private buildUrl(): string {
    const params = new URLSearchParams({ market_id: String(this.marketId) });
    if (this.symbol) params.set("symbol", this.symbol);
    return `${this.baseUrl}/api/analytics/rh/l3?${params.toString()}`;
  }

  private async fetchSnapshot(signal: AbortSignal): Promise<RhTierL3Response> {
    const response = await this.fetchImpl(this.buildUrl(), {
      headers: { Accept: "application/json" },
      signal,
    });

    if (!response.ok) {
      throw new Error(`RH tier L3 HTTP ${response.status}`);
    }

    const payload = (await response.json()) as RhTierL3Response;
    if (
      !payload ||
      payload.market_id !== this.marketId ||
      !Array.isArray(payload.asks) ||
      !Array.isArray(payload.bids)
    ) {
      throw new Error("Invalid RH tier L3 payload");
    }

    return payload;
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    if (this.isHidden()) {
      this.enterPause("hidden");
      return;
    }

    if (this.now() - this.lastActivityAt >= this.idlePauseAfterMs) {
      this.enterPause("idle");
      return;
    }

    const controller = new AbortController();
    this.abortController = controller;

    try {
      const snapshot = await this.fetchSnapshot(controller.signal);
      if (this.stopped) return;
      this.failures = 0;
      this.onSnapshot(snapshot);
    } catch (error) {
      if (this.stopped || isAbortError(error)) return;
      this.failures += 1;
      this.onError?.(error);
    } finally {
      if (this.abortController === controller) this.abortController = null;
      if (!this.stopped && this.pauseReason === null) {
        if (this.resumeAfterAbort) {
          this.resumeAfterAbort = false;
          this.schedule(0);
        } else {
          const idleMs = this.now() - this.lastActivityAt;
          const base = idleMs >= this.idleSlowAfterMs ? this.slowIntervalMs : this.intervalMs;
          const backoff =
            this.failures > 0 ? Math.min(base * 2 ** Math.min(this.failures, 4), 30_000) : base;
          this.schedule(backoff);
        }
      }
    }
  }
}
