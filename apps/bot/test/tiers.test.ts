import { describe, expect, it } from "bun:test";
import {
  ACCOUNT_TTL_MS,
  applyFeeObservation,
  classifyPositive,
  compareTradeId,
  createAccountRecord,
  effectiveTier,
  FEE_SCALE,
  inferTier,
  isSideFresh,
  isSystemAccount,
  parseFeeRate,
  SIDE_STALE_MS,
  ZERO_STREAK_LIMIT,
  type AccountRecord,
} from "../../shared/rh_tiers/tiers";

const NOW = 1_800_000_000_000;

function record(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    tier: "unknown",
    zeroStreak: 0,
    trades: 0,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("parseFeeRate", () => {
  it("treats missing and zero fees as zero", () => {
    expect(parseFeeRate(undefined)).toBe(0);
    expect(parseFeeRate(null)).toBe(0);
    expect(parseFeeRate("")).toBe(0);
    expect(parseFeeRate(0)).toBe(0);
  });

  it("scales raw ticks by 1e6", () => {
    expect(parseFeeRate(84)).toBeCloseTo(0.000084, 12);
    expect(parseFeeRate("102")).toBeCloseTo(0.000102, 12);
    expect(parseFeeRate(150)).toBeCloseTo(0.00015, 12);
    expect(parseFeeRate(245)).toBeCloseTo(0.000245, 12);
    expect(parseFeeRate(350)).toBeCloseTo(0.00035, 12);
    expect(parseFeeRate(10000)).toBeCloseTo(0.01, 12);
  });

  it("accepts already-normalized rates and custom scales", () => {
    expect(parseFeeRate(0.000084)).toBeCloseTo(0.000084, 12);
    expect(parseFeeRate(84, 1e4)).toBeCloseTo(0.0084, 12);
    expect(FEE_SCALE).toBe(1_000_000);
  });
});

describe("classifyPositive", () => {
  it("classifies Plus with tolerance", () => {
    expect(classifyPositive(0.00015, "maker")).toBe("plus");
    expect(classifyPositive(0.00014, "taker")).toBe("plus");
    expect(classifyPositive(0.000165, "maker")).toBe("plus");
  });

  it("classifies Premium maker and taker bands asymmetrically", () => {
    expect(classifyPositive(0.000084, "maker")).toBe("premium");
    expect(classifyPositive(0.00013, "maker")).toBe("premium");
    expect(classifyPositive(0.00017, "maker")).toBe("unknown");
    expect(classifyPositive(0.000245, "taker")).toBe("premium");
    expect(classifyPositive(0.00035, "taker")).toBe("premium");
    expect(classifyPositive(0.00041, "taker")).toBe("unknown");
  });
});

describe("inferTier", () => {
  it("treats 0/0 as Standard", () => {
    expect(
      inferTier({
        makerRate: 0,
        makerUpdatedAt: NOW,
        takerRate: 0,
        takerUpdatedAt: NOW,
        latestRole: "maker",
        latestRate: 0,
        latestUpdatedAt: NOW,
        zeroStreak: 1,
        now: NOW,
      }),
    ).toBe("standard");
  });

  it("keeps a fresh opposite side", () => {
    expect(
      inferTier({
        makerRate: 0.000084,
        makerUpdatedAt: NOW - 1_000,
        takerRate: 0,
        takerUpdatedAt: NOW,
        latestRole: "taker",
        latestRate: 0,
        latestUpdatedAt: NOW,
        zeroStreak: 1,
        now: NOW,
      }),
    ).toBe("premium");
  });

  it("drops a stale opposite side after a downgrade", () => {
    expect(
      inferTier({
        makerRate: 0.000084,
        makerUpdatedAt: NOW - SIDE_STALE_MS - 1,
        takerRate: 0.000245,
        takerUpdatedAt: NOW - SIDE_STALE_MS - 1,
        latestRole: "maker",
        latestRate: 0,
        latestUpdatedAt: NOW,
        zeroStreak: 1,
        now: NOW,
      }),
    ).toBe("standard");
  });

  it("forces Standard after three zero observations even with a fresh paid side", () => {
    expect(
      inferTier({
        makerRate: 0.000084,
        makerUpdatedAt: NOW - 1_000,
        takerRate: 0,
        takerUpdatedAt: NOW,
        latestRole: "taker",
        latestRate: 0,
        latestUpdatedAt: NOW,
        zeroStreak: ZERO_STREAK_LIMIT,
        now: NOW,
      }),
    ).toBe("standard");
  });

  it("keeps Plus and upgrades it to Premium if the other side is Premium", () => {
    expect(
      inferTier({
        makerRate: 0.00015,
        makerUpdatedAt: NOW,
        takerRate: 0.00015,
        takerUpdatedAt: NOW,
        latestRole: "maker",
        latestRate: 0.00015,
        latestUpdatedAt: NOW,
        zeroStreak: 0,
        now: NOW,
      }),
    ).toBe("plus");

    expect(
      inferTier({
        makerRate: 0.00015,
        makerUpdatedAt: NOW,
        takerRate: 0.00028,
        takerUpdatedAt: NOW,
        latestRole: "taker",
        latestRate: 0.00028,
        latestUpdatedAt: NOW,
        zeroStreak: 0,
        now: NOW,
      }),
    ).toBe("premium");
  });

  it("does not guess for out-of-band fees", () => {
    expect(
      inferTier({
        makerRate: 0.01,
        makerUpdatedAt: NOW,
        takerRate: 0,
        takerUpdatedAt: NOW,
        latestRole: "maker",
        latestRate: 0.01,
        latestUpdatedAt: NOW,
        zeroStreak: 0,
        now: NOW,
      }),
    ).toBe("unknown");
  });
});

describe("applyFeeObservation", () => {
  it("accumulates a zero streak and downgrades on the third zero", () => {
    let next = createAccountRecord(NOW);
    next = applyFeeObservation(next, "maker", 0, NOW + 1);
    expect(next.zeroStreak).toBe(1);
    expect(next.tier).toBe("standard");

    next = applyFeeObservation(next, "taker", 0, NOW + 2);
    expect(next.zeroStreak).toBe(2);

    next = applyFeeObservation(next, "maker", 0, NOW + 3);
    expect(next.zeroStreak).toBe(3);
    expect(next.tier).toBe("standard");
  });

  it("resets the zero streak on a paid observation", () => {
    let next = createAccountRecord(NOW);
    next = applyFeeObservation(next, "maker", 0, NOW + 1);
    next = applyFeeObservation(next, "maker", 0.000084, NOW + 2);
    expect(next.zeroStreak).toBe(0);
    expect(next.tier).toBe("premium");
  });

  it("ignores an observation older than the same fee side", () => {
    const next = applyFeeObservation(createAccountRecord(NOW), "maker", 0.000084, NOW);
    const stale = applyFeeObservation(next, "maker", 0, NOW - 1_000);

    expect(stale).toBe(next);
    expect(stale.makerRate).toBe(0.000084);
    expect(stale.updatedAt).toBe(NOW);
  });

  it("keeps a fresher cross-market tier and zero streak", () => {
    let next = createAccountRecord(NOW);
    next = applyFeeObservation(next, "taker", 0, NOW + 1);
    next = applyFeeObservation(next, "taker", 0, NOW + 2);
    next = applyFeeObservation(next, "taker", 0, NOW + 3);
    expect(next.tier).toBe("standard");
    expect(next.zeroStreak).toBe(3);

    const old = applyFeeObservation(next, "maker", 0.000084, NOW - 1_000);
    expect(old.tier).toBe("standard");
    expect(old.zeroStreak).toBe(3);
    expect(old.updatedAt).toBe(NOW + 3);
    expect(old.makerRate).toBe(0.000084);
  });
});

describe("effectiveTier TTL and L1 inheritance", () => {
  it("expires an account tier after ACCOUNT_TTL_MS", () => {
    const fresh = record({ tier: "premium", updatedAt: NOW });
    expect(effectiveTier(fresh, undefined, NOW + ACCOUNT_TTL_MS - 1)).toBe("premium");
    expect(effectiveTier(fresh, undefined, NOW + ACCOUNT_TTL_MS + 1)).toBe("unknown");
  });

  it("inherits a fresh L1 tier", () => {
    const account = record({ tier: "unknown", l1: "0xabc", updatedAt: NOW });
    expect(effectiveTier(account, { tier: "premium", updatedAt: NOW }, NOW)).toBe("premium");
  });

  it("falls back to a fresh L1 tier when the direct account tier is stale", () => {
    const account = record({
      tier: "premium",
      l1: "0xabc",
      updatedAt: NOW - ACCOUNT_TTL_MS - 1,
    });
    expect(effectiveTier(account, { tier: "premium", updatedAt: NOW }, NOW)).toBe("premium");
  });

  it("does not inherit a stale L1 tier", () => {
    const account = record({ tier: "unknown", l1: "0xabc", updatedAt: NOW });
    expect(
      effectiveTier(account, { tier: "premium", updatedAt: NOW - ACCOUNT_TTL_MS - 1 }, NOW),
    ).toBe("unknown");
  });

  it("reports side freshness", () => {
    expect(isSideFresh(NOW, NOW)).toBe(true);
    expect(isSideFresh(NOW - SIDE_STALE_MS, NOW)).toBe(true);
    expect(isSideFresh(NOW - SIDE_STALE_MS - 1, NOW)).toBe(false);
    expect(isSideFresh(undefined, NOW)).toBe(false);
  });
});

describe("compareTradeId", () => {
  it("compares beyond Number.MAX_SAFE_INTEGER", () => {
    const a = "9007199254740993";
    const b = "9007199254740994";
    expect(compareTradeId(a, b)).toBe(-1);
    expect(compareTradeId(b, a)).toBe(1);
    expect(compareTradeId(a, a)).toBe(0);
  });

  it("falls back to lexical comparison for non-numeric ids", () => {
    expect(compareTradeId("abc", "abd")).toBe(-1);
    expect(compareTradeId("", "1")).toBe(-1);
    expect(compareTradeId(null, null)).toBe(0);
  });
});

describe("system accounts", () => {
  it("recognizes protocol accounts", () => {
    for (const id of [0, 1, 2, 281474976710654, 281474976710655]) {
      expect(isSystemAccount(id)).toBe(true);
    }
    expect(isSystemAccount(39)).toBe(false);
  });
});
