import { describe, expect, it } from "bun:test";
import {
  bucketKey,
  bucketPercent,
  buildL3Buckets,
  getStepDecimals,
  normalizeL3Orders,
  rollupL3Buckets,
  roundPriceToBucket,
  summarizeBuckets,
  type L3Order,
  type RawL3Order,
} from "../../shared/rh_tiers/l3";
import type { Tier } from "../../shared/rh_tiers/tiers";

const tiers: Record<string, Tier> = {
  "1": "premium",
  "2": "plus",
  "3": "standard",
  "4": "unknown",
  "5": "system",
};

const resolveTier = (account: string): Tier => tiers[account] ?? "unknown";

function order(price: number, base: number, account: string, orderIndex: number): L3Order {
  return { price, base, account, orderIndex, usd: price * base };
}

function rawOrder(price: string, base: string, account: number, orderIndex: number): RawL3Order {
  return {
    order_index: orderIndex,
    owner_account_index: account,
    price,
    remaining_base_amount: base,
    initial_base_amount: base,
  };
}

describe("normalizeL3Orders", () => {
  it("sorts asks by price then FIFO order_index", () => {
    const orders = normalizeL3Orders(
      [
        rawOrder("717.76", "1", 1, 300),
        rawOrder("717.75", "1", 2, 500),
        rawOrder("717.75", "1", 3, 100),
      ],
      true,
    );
    expect(orders.map((o) => [o.price, o.orderIndex])).toEqual([
      [717.75, 100],
      [717.75, 500],
      [717.76, 300],
    ]);
  });

  it("sorts bids by descending price then FIFO order_index", () => {
    const orders = normalizeL3Orders(
      [
        rawOrder("100.1", "2", 1, 200),
        rawOrder("100.2", "2", 2, 900),
        rawOrder("100.2", "2", 3, 100),
      ],
      false,
    );
    expect(orders.map((o) => [o.price, o.orderIndex])).toEqual([
      [100.2, 100],
      [100.2, 900],
      [100.1, 200],
    ]);
  });
});

describe("bucket rounding", () => {
  it("rounds asks up and bids down to the tick step", () => {
    expect(roundPriceToBucket(717.751, 0.01, true)).toBe(717.76);
    expect(roundPriceToBucket(717.759, 0.01, false)).toBe(717.75);
    expect(bucketKey(717.7, 0.01)).toBe("717.70");
    expect(bucketKey(1.234567, 0)).toBe("1.234567");
  });
});

describe("buildL3Buckets", () => {
  it("sets allPaid only when every order in the level is paid", () => {
    const paid = buildL3Buckets(
      [order(100, 1, "1", 1), order(100, 1, "2", 2)],
      true,
      0.01,
      resolveTier,
    );
    expect(paid[0]!.allPaid).toBe(true);

    const mixed = buildL3Buckets(
      [order(100, 1, "1", 1), order(100, 1, "3", 2)],
      true,
      0.01,
      resolveTier,
    );
    expect(mixed[0]!.allPaid).toBe(false);
  });

  it("stops leadPaid at the first non-paid order but keeps level paid volume", () => {
    const buckets = buildL3Buckets(
      [
        order(100, 1, "1", 1),
        order(100, 2, "2", 2),
        order(100, 3, "3", 3),
        order(100, 4, "1", 4),
        order(100, 5, "2", 5),
      ],
      true,
      0.01,
      resolveTier,
    );

    const level = buckets[0]!;
    expect(level.totalBase).toBe(15);
    expect(level.paidBase).toBe(12);
    expect(level.leadPaidBase).toBe(3);
    expect(level.leadPaidUsd).toBe(300);
    expect(level.paidUsd).toBe(1200);
    expect(level.standardUsd).toBe(300);
    expect(level.allPaid).toBe(false);
  });
});

describe("rollupL3Buckets", () => {
  it("is identical to direct tick-step aggregation", () => {
    const orders = [
      order(100.001, 1, "1", 1),
      order(100.009, 2, "3", 2),
      order(100.011, 3, "2", 3),
      order(100.02, 4, "1", 4),
      order(100.03, 5, "4", 5),
      order(100.04, 6, "5", 6),
    ];

    for (const isAsk of [true, false]) {
      for (const step of [0, 0.01, 0.05]) {
        const exact = buildL3Buckets(orders, isAsk, 0, resolveTier);
        const rolled = rollupL3Buckets(exact, isAsk, step, 30);
        const direct = buildL3Buckets(orders, isAsk, step, resolveTier, 30);
        expect(rolled).toEqual(direct);
      }
    }
  });

  it("extends leadPaid only through fully paid exact levels", () => {
    const exact = buildL3Buckets(
      [
        order(100.001, 1, "1", 1),
        order(100.002, 2, "1", 2),
        order(100.003, 3, "3", 3),
        order(100.004, 4, "1", 4),
      ],
      true,
      0,
      resolveTier,
    );

    const [bucket] = rollupL3Buckets(exact, true, 0.01, 10);
    expect(bucket!.leadPaidBase).toBe(3);
    expect(bucket!.paidBase).toBe(7);
    expect(bucket!.allPaid).toBe(false);
    expect(bucket!.headAccount).toBe("1");
    expect(bucket!.headTier).toBe("premium");
  });

  it("does not merge exact prices when tickStep is zero", () => {
    const exact = buildL3Buckets(
      [order(100.4, 1, "1", 1), order(100.6, 1, "3", 2)],
      true,
      0,
      resolveTier,
    );
    expect(rollupL3Buckets(exact, true, 0, 10)).toEqual(exact);
  });
});

describe("summarizeBuckets", () => {
  it("computes BBO and top-N composition", () => {
    const buckets = buildL3Buckets(
      [order(100, 1, "1", 1), order(100, 1, "3", 2), order(101, 2, "2", 3), order(101, 1, "4", 4)],
      true,
      0.01,
      resolveTier,
    );

    const summary = summarizeBuckets(buckets, 2);
    expect(summary.level?.price).toBe(100);
    expect(summary.leadPaidUsd).toBe(100);
    expect(summary.safeIocUsd).toBe(50);
    expect(summary.levelPaidPct).toBe(50);
    expect(summary.topPaidPct).toBeCloseTo((302 / 503) * 100, 6);
    expect(summary.topPremiumPct).toBeCloseTo((100 / 503) * 100, 6);
    expect(summary.topUnkPct).toBeCloseTo((101 / 503) * 100, 6);
  });

  it("returns an empty summary for an empty book", () => {
    const summary = summarizeBuckets([], 5);
    expect(summary.level).toBeNull();
    expect(summary.safeIocBase).toBe(0);
    expect(summary.topPaidPct).toBe(0);
  });
});

describe("helpers", () => {
  it("calculates percentages and decimals", () => {
    expect(bucketPercent(1, 4)).toBe(25);
    expect(bucketPercent(1, 0)).toBe(0);
    expect(getStepDecimals(0.01)).toBe(2);
    expect(getStepDecimals(0.000001)).toBe(6);
    expect(getStepDecimals(1e-7)).toBe(7);
    expect(getStepDecimals(2.5e-7)).toBe(8);
  });
});
