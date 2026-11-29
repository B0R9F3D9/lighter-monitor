import { afterEach, describe, expect, it } from "bun:test";
import {
  ACCOUNT_TTL_MS,
  effectiveTier,
  type AccountRecord,
  type RawTrade,
} from "../../shared/rh_tiers/tiers";
import {
  applyTradesToRecords,
  ingestTradesBatch,
  L1_ABSENT_COOLDOWN_MS,
  L1_REFRESH_MS,
  loadAccountsWithL1,
  pickL1LookupBatch,
  queueL1Lookups,
  resetL1QueueState,
  markL1Retry,
  saveL1Result,
  selectNewTrades,
  touchMarketViewed,
  upsertMarkets,
  type RhTierAccountRow,
} from "../src/tiers/db";
import {
  getAnnotatedL3,
  L3_MAX_LEVELS,
  resetTierServiceCaches,
  type TierServiceDeps,
} from "../src/tiers/service";
import { runTierHarvesterTick, resetTierHarvesterState } from "../src/tiers/harvester";
import {
  fetchRhL3,
  isRhRateLimited,
  resetRhRateLimit,
  RH_RATE_LIMIT_COOLDOWN_MS,
  RhRateLimitError,
  type RhL3Snapshot,
} from "../src/tiers/rh_client";
const NOW = 1_800_000_000_000;

interface FakeStatement {
  sql: string;
  params: any[];
  bind: (...params: any[]) => FakeStatement;
  first: () => Promise<any>;
  all: () => Promise<{ results: any[] }>;
  run: () => Promise<{ meta: { changes: number } }>;
}

function createFakeDb(handler: (sql: string, params: any[], mode: "first" | "all") => any): {
  db: any;
  written: FakeStatement[];
} {
  const written: FakeStatement[] = [];
  const makeStatement = (sql: string, params: any[] = []): FakeStatement => {
    const stmt: FakeStatement = {
      sql,
      params,
      bind: (...next: any[]) => makeStatement(sql, next),
      first: async () => handler(sql, stmt.params, "first"),
      all: async () => ({ results: handler(sql, stmt.params, "all") ?? [] }),
      run: async () => {
        written.push(stmt);
        return { meta: { changes: 1 } };
      },
    };
    return stmt;
  };
  const prepare = (sql: string): FakeStatement => makeStatement(sql);

  return {
    db: {
      prepare,
      batch: async (stmts: FakeStatement[]) => {
        written.push(...stmts);
        return [];
      },
    },
    written,
  };
}

function trade(overrides: Partial<RawTrade> = {}): RawTrade {
  return {
    trade_id: 1,
    type: "trade",
    ask_account_id: 39,
    bid_account_id: 55691,
    is_maker_ask: true,
    maker_fee: 84,
    ...overrides,
  };
}

function row(overrides: Partial<RhTierAccountRow> = {}): RhTierAccountRow {
  return {
    account_index: "39",
    tier: "premium",
    l1_address: null,
    maker_rate: 0.000084,
    maker_updated_at: NOW,
    taker_rate: 0,
    taker_updated_at: NOW,
    zero_streak: 0,
    trades_count: 5,
    needs_l1_lookup: 0,
    l1_checked_at: 0,
    updated_at: NOW,
    ...overrides,
  };
}

afterEach(() => {
  resetRhRateLimit();
  resetTierServiceCaches();
  resetTierHarvesterState();
  resetL1QueueState();
});

describe("trade cursor", () => {
  it("filters ids above last_trade_id using BigInt comparison", () => {
    const trades = [
      trade({ trade_id: "9007199254740991" }),
      trade({ trade_id: "9007199254740992" }),
      trade({ trade_id: "9007199254740993" }),
      trade({ trade_id: "9007199254740994" }),
    ];
    const selected = selectNewTrades(trades, "9007199254740992");
    expect(selected.map((t) => String(t.trade_id))).toEqual([
      "9007199254740993",
      "9007199254740994",
    ]);
  });

  it("sorts selected trades ascending", () => {
    const trades = [
      trade({ trade_id: "30" }),
      trade({ trade_id: "10" }),
      trade({ trade_id: "20" }),
    ];
    const selected = selectNewTrades(trades, null);
    expect(selected.map((t) => String(t.trade_id))).toEqual(["10", "20", "30"]);
  });
});

describe("trade observations", () => {
  it("queues paid accounts without L1 and stamps the trade timestamp", () => {
    const observedAt = NOW - 3 * 24 * 60 * 60_000;
    const accounts = new Map<string, AccountRecord>([
      ["39", { tier: "unknown", zeroStreak: 0, trades: 0, updatedAt: 0 }],
    ]);
    const l1Tiers = new Map();

    const result = applyTradesToRecords(
      accounts,
      l1Tiers,
      [trade({ trade_id: 2, timestamp: observedAt, maker_fee: 84 })],
      NOW,
      "1",
    );

    expect(result.needsL1.has("39")).toBe(true);
    expect(accounts.get("39")!.tier).toBe("premium");
    expect(accounts.get("39")!.updatedAt).toBe(observedAt);
  });
});

describe("saveL1Result", () => {
  it("does not materialize an inherited tier or refresh the L1 TTL on read", async () => {
    const { db, written } = createFakeDb((sql) => {
      if (sql.startsWith("SELECT tier, l1_address, updated_at")) {
        return { tier: "unknown", l1_address: null, updated_at: NOW - ACCOUNT_TTL_MS - 1 };
      }
      return null;
    });

    await saveL1Result(db, "39", "0xabc", NOW);

    const accountWrite = written.find((s) => s.sql.includes("UPDATE rh_tier_accounts"));
    expect(accountWrite).toBeDefined();
    expect(accountWrite!.sql).not.toContain("tier =");
    expect(written.some((s) => s.sql.includes("INTO rh_tier_l1"))).toBe(false);
  });

  it("writes a fresh direct tier with its observation timestamp", async () => {
    const observedAt = NOW - 5_000;
    const { db, written } = createFakeDb((sql) => {
      if (sql.startsWith("SELECT tier, l1_address, updated_at")) {
        return { tier: "premium", l1_address: null, updated_at: observedAt };
      }
      return null;
    });

    await saveL1Result(db, "39", "0xABC", NOW);

    const l1Write = written.find((s) => s.sql.includes("INTO rh_tier_l1"));
    expect(l1Write?.params).toEqual(["0xabc", "premium", observedAt]);
  });
});

describe("ingestTradesBatch", () => {
  it("processes only newer trades and advances the market cursor", async () => {
    const market = {
      market_id: 26,
      symbol: "SPY",
      last_trade_id: "9007199254740992",
      last_trades_at: 0,
      last_viewed_at: 0,
      updated_at: 0,
    };

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) return market;
      if (sql.includes("FROM rh_tier_accounts a")) return [];
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [trade({ trade_id: "9007199254740992" }), trade({ trade_id: "9007199254740993" })],
      NOW,
    );

    expect(result.processed).toBe(1);
    expect(result.lastTradeId).toBe("9007199254740993");
    expect(result.updatedAccounts).toBe(2);

    const marketWrite = written.find((s) => s.sql.includes("INTO rh_tier_markets"));
    expect(marketWrite?.params[2]).toBe("9007199254740993");
    expect(marketWrite?.sql).toContain("CAST(excluded.last_trade_id AS INTEGER)");
    expect(marketWrite?.sql).toContain("MAX(rh_tier_markets.last_trades_at");

    const accountWrite = written.find((s) => s.sql.includes("INSERT INTO rh_tier_accounts"));
    expect(accountWrite?.sql).toContain("WHERE excluded.updated_at >= rh_tier_accounts.updated_at");
  });

  it("does not write unchanged account rows (dirty check)", async () => {
    const rows = [
      row({ needs_l1_lookup: 1 }),
      row({
        account_index: "55691",
        tier: "plus",
        maker_rate: 0.00015,
        taker_rate: 0.00015,
        needs_l1_lookup: 1,
      }),
    ];

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) {
        return {
          market_id: 26,
          symbol: "SPY",
          last_trade_id: "1",
          last_trades_at: 0,
          last_viewed_at: 0,
          updated_at: 0,
        };
      }
      if (sql.includes("FROM rh_tier_accounts a")) return rows;
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [trade({ trade_id: "2", maker_fee: 84, taker_fee: 150 })],
      NOW,
    );

    expect(result.processed).toBe(1);
    expect(result.updatedAccounts).toBe(0);
    expect(written.some((s) => s.sql.includes("INSERT INTO rh_tier_accounts"))).toBe(false);
    expect(written.some((s) => s.sql.includes("INTO rh_tier_markets"))).toBe(true);
  });

  it("does not heartbeat-write an account for an observation it rejected as stale", async () => {
    const observedAt = NOW - 8 * 60 * 60_000;
    const rowUpdatedAt = NOW - 7 * 60 * 60_000;
    const rows = [
      row({
        l1_address: "0xabc",
        l1_tier: "premium",
        l1_updated_at: rowUpdatedAt,
        maker_updated_at: rowUpdatedAt,
        taker_updated_at: rowUpdatedAt,
        updated_at: rowUpdatedAt,
      }),
    ];

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) {
        return {
          market_id: 26,
          symbol: "SPY",
          last_trade_id: "1",
          last_trades_at: 0,
          last_viewed_at: 0,
          updated_at: 0,
        };
      }
      if (sql.includes("FROM rh_tier_accounts a")) return rows;
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [
        trade({
          trade_id: "2",
          timestamp: observedAt,
          ask_account_id: 39,
          bid_account_id: 39,
          maker_fee: 84,
          taker_fee: 0,
        }),
      ],
      NOW,
    );

    expect(result.processed).toBe(1);
    expect(written.some((s) => s.sql.includes("INSERT INTO rh_tier_accounts"))).toBe(false);
  });

  it("keeps a recently confirmed absent L1 out of the queue on new trades", async () => {
    const checkedAt = NOW - 60 * 60_000;
    const rows = [
      row({
        l1_address: null,
        needs_l1_lookup: 0,
        l1_checked_at: checkedAt,
        maker_rate: 0.000084,
        maker_updated_at: NOW - 2 * 60 * 60_000,
        taker_rate: 0,
        taker_updated_at: NOW - 2 * 60 * 60_000,
        updated_at: NOW - 2 * 60 * 60_000,
      }),
    ];

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) {
        return {
          market_id: 26,
          symbol: "SPY",
          last_trade_id: "1",
          last_trades_at: 0,
          last_viewed_at: 0,
          updated_at: 0,
        };
      }
      if (sql.includes("FROM rh_tier_accounts a")) return rows;
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [
        trade({
          trade_id: "2",
          timestamp: NOW,
          ask_account_id: 39,
          bid_account_id: 39,
          maker_fee: 100,
          taker_fee: 0,
        }),
      ],
      NOW,
    );

    expect(result.needsL1.has("39")).toBe(true);
    const accountWrite = written.find((s) => s.sql.includes("INSERT INTO rh_tier_accounts"));
    expect(accountWrite?.params[9]).toBe(0);
    expect(accountWrite?.params[10]).toBe(checkedAt);
    expect(accountWrite?.sql).toContain("MAX(rh_tier_accounts.needs_l1_lookup");
  });

  it("does not rewrite the shared L1 tier inside the hourly refresh window", async () => {
    const l1UpdatedAt = NOW - 30 * 60_000;
    const rows = [
      row({
        l1_address: "0xabc",
        l1_tier: "premium",
        l1_updated_at: l1UpdatedAt,
        maker_updated_at: l1UpdatedAt,
        taker_updated_at: l1UpdatedAt,
        updated_at: l1UpdatedAt,
      }),
    ];

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) {
        return {
          market_id: 26,
          symbol: "SPY",
          last_trade_id: "1",
          last_trades_at: 0,
          last_viewed_at: 0,
          updated_at: 0,
        };
      }
      if (sql.includes("FROM rh_tier_accounts a")) return rows;
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [
        trade({
          trade_id: "2",
          timestamp: NOW,
          ask_account_id: 39,
          bid_account_id: 39,
          maker_fee: 84,
          taker_fee: 0,
        }),
      ],
      NOW,
    );

    expect(result.wroteL1).toBe(0);
    expect(written.some((s) => s.sql.includes("INTO rh_tier_l1"))).toBe(false);
  });

  it("refreshes the shared L1 tier after the hourly interval", async () => {
    const l1UpdatedAt = NOW - L1_REFRESH_MS - 1;
    const rows = [
      row({
        l1_address: "0xabc",
        l1_tier: "premium",
        l1_updated_at: l1UpdatedAt,
        maker_updated_at: l1UpdatedAt,
        taker_updated_at: l1UpdatedAt,
        updated_at: l1UpdatedAt,
      }),
    ];

    const { db, written } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_markets WHERE market_id")) {
        return {
          market_id: 26,
          symbol: "SPY",
          last_trade_id: "1",
          last_trades_at: 0,
          last_viewed_at: 0,
          updated_at: 0,
        };
      }
      if (sql.includes("FROM rh_tier_accounts a")) return rows;
      return [];
    });

    const result = await ingestTradesBatch(
      db,
      26,
      "SPY",
      [
        trade({
          trade_id: "2",
          timestamp: NOW,
          ask_account_id: 39,
          bid_account_id: 39,
          maker_fee: 84,
          taker_fee: 0,
        }),
      ],
      NOW,
    );

    expect(result.wroteL1).toBe(1);
    const l1Write = written.find((s) => s.sql.includes("INTO rh_tier_l1"));
    expect(l1Write?.params).toEqual(["0xabc", "premium", NOW]);
  });
});

describe("market registration", () => {
  it("does not reset the trade cursor or last_trades_at", async () => {
    const { db, written } = createFakeDb(() => []);
    await upsertMarkets(db, [{ market_id: 26, symbol: "SPY" }], NOW);

    expect(written).toHaveLength(1);
    expect(written[0]!.sql).not.toContain("last_trades_at = excluded");
    expect(written[0]!.sql).not.toContain("last_trade_id = COALESCE");
    expect(written[0]!.sql).toContain("WHERE rh_tier_markets.symbol != excluded.symbol");
  });

  it("does not overwrite an existing symbol from a query parameter", async () => {
    const { db, written } = createFakeDb(() => []);
    await touchMarketViewed(db, 26, "FOOBAR", NOW);

    expect(written[0]!.sql).toContain("WHEN rh_tier_markets.symbol != ''");
    expect(written[0]!.sql).not.toContain("symbol = excluded.symbol");
  });
});

describe("L1 queue", () => {
  it("deduplicates queue writes within the 60s window", async () => {
    resetL1QueueState();
    const { db, written } = createFakeDb(() => []);

    const first = await queueL1Lookups(db, ["39", "55691"], NOW);
    const second = await queueL1Lookups(db, ["39"], NOW + 1_000);

    expect(first).toBe(2);
    expect(second).toBe(0);
    expect(written).toHaveLength(2);
    expect(written[0]!.params).toEqual(["39", NOW - L1_ABSENT_COOLDOWN_MS]);
    expect(written[0]!.sql).toContain("l1_checked_at < ?");
    expect(written[0]!.sql).toContain("1, 0, 0)");
  });

  it("defers a transient failure without dropping the queue flag", async () => {
    const { db, written } = createFakeDb(() => []);
    await markL1Retry(db, "39", NOW);

    expect(written[0]!.params).toEqual([NOW, "39"]);
    expect(written[0]!.sql).not.toContain("needs_l1_lookup");
  });

  it("picks paid accounts first and uses the queue flag as a tiebreaker", async () => {
    let executedSql = "";
    const { db } = createFakeDb((sql) => {
      executedSql = sql;
      return [{ account_index: "39" }];
    });

    const ids = await pickL1LookupBatch(db, 2, 10 * 60_000, NOW);
    expect(ids).toEqual(["39"]);
    expect(executedSql).toContain("needs_l1_lookup = 1");
    expect(executedSql).toContain("tier IN ('premium', 'plus')");
  });
});

describe("loadAccountsWithL1", () => {
  it("loads accounts and joins L1 tier for inheritance", async () => {
    const { db } = createFakeDb((sql) => {
      if (sql.includes("FROM rh_tier_accounts a")) {
        return [
          row({
            account_index: "281474976708620",
            tier: "unknown",
            l1_address: "0xabc",
            l1_tier: "premium",
            l1_updated_at: NOW,
            maker_rate: null,
            taker_rate: null,
            zero_streak: 0,
            trades_count: 0,
            updated_at: NOW,
          }),
        ];
      }
      return [];
    });

    const loaded = await loadAccountsWithL1(db, ["281474976708620"]);
    const account = loaded.accounts.get("281474976708620")!;
    const l1 = loaded.l1Tiers.get("0xabc")!;

    expect(account.l1).toBe("0xabc");
    expect(l1.tier).toBe("premium");
    expect(effectiveTier(account, l1, NOW)).toBe("premium");
  });
});

function marketRow() {
  return {
    market_id: 26,
    symbol: "SPY",
    last_trade_id: null,
    last_trades_at: 0,
    last_viewed_at: 0,
    updated_at: 0,
  };
}

function serviceDeps(overrides: Partial<TierServiceDeps> = {}): TierServiceDeps {
  return {
    fetchL3: async (): Promise<RhL3Snapshot> => ({
      marketId: 26,
      receivedAt: 123,
      asks: [],
      bids: [],
    }),
    fetchRecentTrades: async () => [],
    loadAccounts: async () => ({
      accounts: new Map<string, AccountRecord>(),
      l1Tiers: new Map(),
      rows: new Map(),
    }),
    getMarket: async () => null,
    ingestTrades: async (_db, _marketId, _symbol) => ({
      processed: 0,
      touched: new Set<string>(),
      needsL1: new Set<string>(),
      lastTradeId: null,
      updatedAccounts: 0,
      wroteL1: 0,
      marketUpdated: true,
    }),
    queueL1: async () => 0,
    touchMarket: async () => {},
    now: () => NOW,
    ...overrides,
  };
}

describe("annotated L3 service", () => {
  it("serves repeat requests within TTL from isolate cache without a second RH fetch", async () => {
    let fetches = 0;
    let now = 1_000;
    const deps = serviceDeps({
      now: () => now,
      fetchL3: async () => {
        fetches += 1;
        return { marketId: 26, receivedAt: now, asks: [], bids: [] };
      },
    });

    const env = { DB: {} as any };
    const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as any;

    const first = await getAnnotatedL3(env, ctx, 26, "SPY", deps);
    now += 1_000;
    const second = await getAnnotatedL3(env, ctx, 26, "SPY", deps);

    expect(fetches).toBe(1);
    expect(second).toEqual(first);
    expect(first.stale).toBe(false);
  });

  it("does not poison subsequent requests when an earlier request never settles", async () => {
    let fetches = 0;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const deps = serviceDeps({
      fetchL3: async () => {
        fetches += 1;
        if (fetches === 1) {
          // Simulates an aborted Worker request whose I/O promise never settles.
          notifyStarted();
          return new Promise<never>(() => {});
        }
        return { marketId: 40, receivedAt: 123, asks: [], bids: [] };
      },
    });

    const env = { DB: {} as any };
    const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as any;

    void getAnnotatedL3(env, ctx, 40, "XAU", deps);
    await started;
    const result = await getAnnotatedL3(env, ctx, 40, "XAU", deps);

    expect(fetches).toBe(2);
    expect(result.market_id).toBe(40);
    expect(result.stale).toBe(false);
  });

  it("classifies protocol accounts as system without a D1 row", async () => {
    const deps = serviceDeps({
      fetchL3: async () => ({
        marketId: 26,
        receivedAt: 123,
        asks: [
          {
            orderIndex: 1,
            account: "281474976710655",
            price: 100,
            base: 2,
            usd: 200,
          },
        ],
        bids: [],
      }),
    });

    const env = { DB: {} as any };
    const payload = await getAnnotatedL3(env, undefined, 26, "SPY", deps);
    expect(payload.asks[0]!.headTier).toBe("system");
    expect(payload.asks[0]!.systemUsd).toBe(200);
  });

  it("does not requeue an L1 account that is already pending", async () => {
    let queued: string[] | null = null;
    const deps = serviceDeps({
      getMarket: async () => marketRow(),
      fetchL3: async () => ({
        marketId: 26,
        receivedAt: NOW,
        asks: [{ orderIndex: 1, account: "39", price: 100, base: 1, usd: 100 }],
        bids: [],
      }),
      loadAccounts: async () => ({
        accounts: new Map<string, AccountRecord>([
          ["39", { tier: "premium", zeroStreak: 0, trades: 1, updatedAt: NOW }],
        ]),
        l1Tiers: new Map(),
        rows: new Map([["39", row({ needs_l1_lookup: 1, l1_checked_at: 0 })]]),
      }),
      queueL1: async (_db, ids) => {
        queued = ids;
        return ids.length;
      },
    });

    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any;
    await getAnnotatedL3({ DB: {} as any }, ctx, 26, "SPY", deps);
    await Promise.all(pending);

    expect(queued).toBeNull();
  });

  it("respects the absent-L1 cooldown and re-queues it after 24 hours", async () => {
    const queueFor = async (marketId: number, checkedAt: number): Promise<string[] | null> => {
      resetTierServiceCaches();
      let queued: string[] | null = null;
      const deps = serviceDeps({
        getMarket: async () => ({ ...marketRow(), market_id: marketId }),
        fetchL3: async () => ({
          marketId,
          receivedAt: NOW,
          asks: [{ orderIndex: 1, account: "39", price: 100, base: 1, usd: 100 }],
          bids: [],
        }),
        loadAccounts: async () => ({
          accounts: new Map<string, AccountRecord>([
            ["39", { tier: "premium", zeroStreak: 0, trades: 1, updatedAt: NOW }],
          ]),
          l1Tiers: new Map(),
          rows: new Map([["39", row({ needs_l1_lookup: 0, l1_checked_at: checkedAt })]]),
        }),
        queueL1: async (_db, ids) => {
          queued = ids;
          return ids.length;
        },
      });

      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any;
      await getAnnotatedL3({ DB: {} as any }, ctx, marketId, "SPY", deps);
      await Promise.all(pending);
      return queued;
    };

    expect(await queueFor(41, NOW - 60 * 60_000)).toBeNull();
    expect(await queueFor(42, NOW - L1_ABSENT_COOLDOWN_MS - 1)).toEqual(["39"]);
  });

  it("does not refetch recent trades when D1 says the market was just warmed", async () => {
    let tradeFetches = 0;
    const deps = serviceDeps({
      getMarket: async () => ({ ...marketRow(), market_id: 27, last_trades_at: NOW }),
      fetchL3: async () => ({ marketId: 27, receivedAt: NOW, asks: [], bids: [] }),
      fetchRecentTrades: async () => {
        tradeFetches += 1;
        return [];
      },
    });

    await getAnnotatedL3({ DB: {} as any }, undefined, 27, "QQQ", deps);
    expect(tradeFetches).toBe(0);
  });

  it("short-caches an empty unknown market without poisoning last-good state", async () => {
    let fetches = 0;
    const deps = serviceDeps({
      getMarket: async () => null,
      fetchL3: async () => {
        fetches += 1;
        return { marketId: 999_999, receivedAt: NOW, asks: [], bids: [] };
      },
    });

    await getAnnotatedL3({ DB: {} as any }, undefined, 999_999, "JUNK", deps);
    const second = await getAnnotatedL3({ DB: {} as any }, undefined, 999_999, "JUNK", deps);

    expect(fetches).toBe(1);
    expect(second.market_id).toBe(999_999);
    expect(second.asks).toHaveLength(0);
  });

  it("caps the exact levels sent to the browser", async () => {
    const deps = serviceDeps({
      fetchL3: async () => ({
        marketId: 26,
        receivedAt: 123,
        asks: Array.from({ length: 200 }, (_, i) => ({
          orderIndex: i + 1,
          account: "39",
          price: 100 + i * 0.01,
          base: 1,
          usd: 100 + i * 0.01,
        })),
        bids: [],
      }),
    });

    const payload = await getAnnotatedL3({ DB: {} as any }, undefined, 26, "SPY", deps);
    expect(payload.asks).toHaveLength(L3_MAX_LEVELS);
    expect(payload.asks[0]!.price).toBe(100);
  });

  it("returns stale without another D1 lookup while RH is cooling down", async () => {
    let offset = 0;
    let getMarketCalls = 0;

    const deps = serviceDeps({
      now: () => Date.now() + offset,
      getMarket: async () => {
        getMarketCalls += 1;
        return marketRow();
      },
      fetchL3: async () => ({
        marketId: 26,
        receivedAt: Date.now() + offset,
        asks: [],
        bids: [],
      }),
    });

    await getAnnotatedL3({ DB: {} as any }, undefined, 26, "SPY", deps);

    const rateLimitedFetch = (async () =>
      new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    await expect(fetchRhL3({}, 26, 1, rateLimitedFetch)).rejects.toBeInstanceOf(RhRateLimitError);

    offset = 5_000;
    const stale = await getAnnotatedL3({ DB: {} as any }, undefined, 26, "SPY", deps);
    expect(stale.stale).toBe(true);
    expect(getMarketCalls).toBe(1);
  });

  it("returns last good payload with stale=true on RH failure", async () => {
    let now = NOW;
    let fail = false;

    const deps = serviceDeps({
      now: () => now,
      getMarket: async () => marketRow(),
      fetchL3: async () => {
        if (fail) throw new RhRateLimitError();
        return { marketId: 26, receivedAt: 777, asks: [], bids: [] };
      },
    });

    const env = { DB: {} as any };
    const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as any;

    const fresh = await getAnnotatedL3(env, ctx, 26, "SPY", deps);
    expect(fresh.stale).toBe(false);
    expect(fresh.as_of).toBe(777);

    now += 5_000;
    fail = true;
    const stale = await getAnnotatedL3(env, ctx, 26, "SPY", deps);
    expect(stale.stale).toBe(true);
    expect(stale.as_of).toBe(777);
  });
});

describe("tier harvester budget", () => {
  it("does nothing when fewer than six subrequests remain", async () => {
    let called = 0;
    const result = await runTierHarvesterTick(
      { DB: {} } as any,
      { maxSubrequests: 45, usedSubrequests: 41, startedAtMs: NOW },
      {
        now: () => NOW,
        fetchOrderBooks: async () => {
          called += 1;
          return [];
        },
      },
    );

    expect(result.subrequests).toBe(0);
    expect(result.skippedReason).toBe("subrequest-budget");
    expect(called).toBe(0);
  });

  it("reads the persisted market sync time on a cold isolate instead of rewriting markets", async () => {
    let booksFetched = 0;
    const result = await runTierHarvesterTick(
      { DB: {} } as any,
      { maxSubrequests: 45, usedSubrequests: 0, startedAtMs: NOW },
      {
        now: () => NOW,
        getMarketSyncAt: async () => NOW - 60_000,
        fetchOrderBooks: async () => {
          booksFetched += 1;
          return [];
        },
        listMarkets: async () => [],
        pickL1: async () => [],
      },
    );

    expect(booksFetched).toBe(0);
    expect(result.marketsRefreshed).toBe(0);
    expect(result.skippedReason).toBeUndefined();
  });

  it("keeps a transient L1 failure queued and only defers the retry", async () => {
    let saveCalls = 0;
    let retryCalls = 0;

    const result = await runTierHarvesterTick(
      { DB: {} } as any,
      { maxSubrequests: 45, usedSubrequests: 0, startedAtMs: NOW },
      {
        now: () => NOW,
        getMarketSyncAt: async () => NOW,
        listMarkets: async () => [],
        pickL1: async () => ["39"],
        fetchAccountL1: async () => {
          throw new Error("502 bad gateway");
        },
        saveL1: async () => {
          saveCalls += 1;
        },
        markL1Retry: async () => {
          retryCalls += 1;
        },
      },
    );

    expect(saveCalls).toBe(0);
    expect(retryCalls).toBe(1);
    expect(result.l1Resolved).toBe(0);
  });
});

describe("RH client cooldown", () => {
  it("sets a 30s cooldown on HTTP 429", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("rate limited", { status: 429 });
    }) as unknown as typeof fetch;

    await expect(fetchRhL3({}, 26, 250, fetchImpl)).rejects.toBeInstanceOf(RhRateLimitError);
    await expect(fetchRhL3({}, 26, 250, fetchImpl)).rejects.toBeInstanceOf(RhRateLimitError);
    expect(calls).toBe(1);
  });

  it("sets the cooldown relative to the supplied timestamp", async () => {
    const fetchImpl = (async () =>
      new Response("rate limited", { status: 429 })) as unknown as typeof fetch;

    await expect(fetchRhL3({}, 26, 1, fetchImpl, NOW)).rejects.toBeInstanceOf(RhRateLimitError);
    expect(isRhRateLimited(NOW + 1_000)).toBe(true);
    expect(isRhRateLimited(NOW + RH_RATE_LIMIT_COOLDOWN_MS + 1)).toBe(false);
  });
});
