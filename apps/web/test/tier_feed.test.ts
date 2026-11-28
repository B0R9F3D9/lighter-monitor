import { describe, expect, it } from "bun:test";
import { L3Poller } from "../src/analytics/tier_feed";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function snapshotResponse(marketId = 26): Response {
  return new Response(
    JSON.stringify({
      market_id: marketId,
      as_of: Date.now(),
      stale: false,
      asks: [],
      bids: [],
      meta: { knownAccounts: 0, totalAccounts: 0, lastTradesAt: 0 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("L3Poller", () => {
  it("does not start a parallel fetch when pollNow runs during an in-flight request", async () => {
    let calls = 0;
    const first = deferred<Response>();
    const snapshots: unknown[] = [];

    const poller = new L3Poller({
      marketId: 26,
      symbol: "SPY",
      intervalMs: 1_000,
      fetchImpl: () => {
        calls += 1;
        return first.promise;
      },
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    });

    poller.start();
    expect(calls).toBe(1);

    poller.pollNow();
    expect(calls).toBe(1);

    first.resolve(
      new Response(
        JSON.stringify({
          market_id: 26,
          as_of: Date.now(),
          stale: false,
          asks: [],
          bids: [],
          meta: { knownAccounts: 0, totalAccounts: 0, lastTradesAt: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(snapshots).toHaveLength(1);
    poller.stop();
  });

  it("pauses after inactivity and resumes on the next user action", async () => {
    let now = 0;
    let calls = 0;
    const pauses: Array<"hidden" | "idle" | null> = [];

    const poller = new L3Poller({
      marketId: 26,
      intervalMs: 1_000,
      idleSlowAfterMs: 50,
      idlePauseAfterMs: 100,
      now: () => now,
      fetchImpl: async () => {
        calls += 1;
        return snapshotResponse();
      },
      onSnapshot: () => {},
      onPauseChange: (reason) => pauses.push(reason),
    });

    poller.start();
    await flush();
    expect(calls).toBe(1);

    now = 101;
    poller.pollNow();
    expect(calls).toBe(1);
    expect(poller.pause).toBe("idle");
    expect(pauses).toEqual(["idle"]);

    now = 102;
    poller.notifyActivity();
    await flush();
    expect(calls).toBe(2);
    expect(poller.pause).toBe(null);
    expect(pauses).toEqual(["idle", null]);

    poller.stop();
  });

  it("aborts on hidden, ignores the abort error, and resumes on visible", async () => {
    const previousDocument = (globalThis as any).document;
    let calls = 0;
    const errors: unknown[] = [];
    const pauses: Array<"hidden" | "idle" | null> = [];

    (globalThis as any).document = { visibilityState: "visible" };

    const poller = new L3Poller({
      marketId: 26,
      intervalMs: 1_000,
      fetchImpl: (_input, init) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        }
        return Promise.resolve(snapshotResponse());
      },
      onSnapshot: () => {},
      onError: (error) => errors.push(error),
      onPauseChange: (reason) => pauses.push(reason),
    });

    try {
      poller.start();
      expect(calls).toBe(1);

      (globalThis as any).document.visibilityState = "hidden";
      poller.handleVisibilityChange();
      await flush();
      expect(poller.pause).toBe("hidden");
      expect(errors).toHaveLength(0);
      expect(pauses).toEqual(["hidden"]);

      (globalThis as any).document.visibilityState = "visible";
      poller.handleVisibilityChange();
      await flush();
      expect(calls).toBe(2);
      expect(poller.pause).toBe(null);
      expect(pauses).toEqual(["hidden", null]);
    } finally {
      poller.stop();
      (globalThis as any).document = previousDocument;
    }
  });
});
