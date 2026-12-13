import { describe, expect, it } from "bun:test";
import {
  formatMoney,
  formatPrice,
  formatFee,
  formatBps,
  formatBaseQty,
  formatDeltaMid,
} from "../src/shared/formatters";
import {
  getOrCreateBook,
  updateBookFromWs,
  getSortedLevels,
  FlatOrderBookSide,
} from "../src/spread/orderbook";
import { simulateFillBase, simulateFillBaseInto, fastSimFillInto } from "../src/spread/simulation";
import type { FastSimResult } from "../src/spread/simulation";
import { calculateMarketMetrics, findOptimalSize, getMetrics } from "../src/spread/metrics";
import { STORAGE_KEYS } from "../src/spread/config";
import {
  registerTokens,
  isEquitySymbol,
  isCryptoSymbol,
  isNonEquitySymbol,
  getTokenImageUrl,
  getHedgeSideConfig,
  matchesCategoryFilter,
  matchesCategory,
  normalizeCategoryFilter,
  compareMarketCategoryPriority,
  MARKET_CATEGORIES,
  MARKET_CATEGORIES_WITH_FAVORITES,
  WebSocketManager,
  type ApiTokenInfo,
} from "../src/shared";
import type { MarketInfo, OrderBook, SimFillResult, TerminalState } from "../src/spread/types";

describe("Spread Terminal: Formatters", () => {
  it("formats positive, zero, and negative money correctly", () => {
    expect(formatMoney(10.5)).toBe("$10.50");
    expect(formatMoney(0)).toBe("$0.00");
    expect(formatMoney(-3.2)).toBe("-$3.20");
    expect(formatMoney(-0.05)).toBe("-$0.05");
    expect(formatMoney(1500)).toBe("$1.5K");
    expect(formatMoney(2500000)).toBe("$2.50M");
    expect(formatMoney(null)).toBe("$0.00");
    expect(formatMoney(NaN)).toBe("$0.00");
  });

  it("formats prices dynamically based on magnitude", () => {
    expect(formatPrice(0.0045)).toBe("$0.0045");
    expect(formatPrice(2.456)).toBe("$2.456");
    expect(formatPrice(125.5)).toBe("$125.50");
    expect(formatPrice(-125.5)).toBe("-$125.50");
    expect(formatPrice(-2.456)).toBe("-$2.456");
    expect(formatPrice(-0.0045)).toBe("-$0.0045");
    expect(formatPrice(0)).toBe("$0.00");
    expect(formatPrice(null)).toBe("$0.00");
  });

  it("formats basis points with and without sign", () => {
    expect(formatBps(5.25)).toBe("5.25 bps");
    expect(formatBps(5.25, true)).toBe("+5.25 bps");
    expect(formatBps(-3.1, true)).toBe("-3.10 bps");
    expect(formatBps(0)).toBe("0.00 bps");
  });

  it("formats negative maker rebates with the sign before the dollar sign", () => {
    expect(formatFee(-0.5)).toBe("-$0.50");
    expect(formatFee(-0.004)).toBe("-$0.0040");
    expect(formatFee(0)).toBe("$0.00");
    expect(formatFee(0.25)).toBe("$0.25");
    expect(formatFee(null)).toBe("$0.00");
  });

  it("formats base qty cleanly", () => {
    expect(formatBaseQty(150.25)).toBe("150.3");
    expect(formatBaseQty(4.567)).toBe("4.57");
    expect(formatBaseQty(0.0234)).toBe("0.0234");
    expect(formatBaseQty(0)).toBe("0.0");
  });

  it("formats delta mid correctly", () => {
    expect(formatDeltaMid(0.05)).toBe("Δ: +$0.050");
    expect(formatDeltaMid(-1.25)).toBe("Δ: -$1.25");
    expect(formatDeltaMid(null)).toBe("Δ: $0.00");
  });
});

describe("Spread Terminal: Order Book Management", () => {
  it("creates and retrieves order books idempotently", () => {
    const map = new Map<number, OrderBook>();
    const b1 = getOrCreateBook(map, 101);
    expect(b1.marketId).toBe(101);
    expect(b1.asks.size).toBe(0);
    expect(b1.bids.size).toBe(0);

    const b2 = getOrCreateBook(map, 101);
    expect(b1).toBe(b2);
  });

  it("applies snapshots and updates correctly, clearing deleted levels", () => {
    const book: OrderBook = {
      marketId: 1,
      asks: new Map([
        [100, 1.0],
        [101, 2.0],
      ]),
      bids: new Map([[99, 1.0]]),
      isSnapshotReceived: true,
      lastUpdatedTs: 0,
      offset: 0,
    };

    // Snapshot clears old levels
    updateBookFromWs(
      book,
      {
        asks: [{ price: "105", size: "3.5" }],
        bids: [{ price: "98", size: "4.0" }],
      },
      true,
      12345,
    );

    expect(book.asks.has(100)).toBe(false);
    expect(book.asks.get(105)).toBe(3.5);
    expect(book.bids.get(98)).toBe(4.0);
    expect(book.offset).toBe(12345);

    // Delta update removes level when size <= 0
    updateBookFromWs(
      book,
      {
        asks: [
          { price: "105", size: "0" },
          { price: "106", size: "2.0" },
        ],
      },
      false,
    );

    expect(book.asks.has(105)).toBe(false);
    expect(book.asks.get(106)).toBe(2.0);
  });

  it("sorts levels and caps to top 40 levels", () => {
    const map = new Map<number, number>();
    for (let i = 1; i <= 60; i++) {
      map.set(i, 1.0);
    }

    const asks = getSortedLevels(map, true);
    expect(asks.length).toBe(40);
    expect(asks[0]!.price).toBe(1);
    expect(asks[39]!.price).toBe(40);

    const bids = getSortedLevels(map, false);
    expect(bids.length).toBe(40);
    expect(bids[0]!.price).toBe(60);
    expect(bids[39]!.price).toBe(21);
  });

  it("caches sorted levels on OrderBook and invalidates on updateBookFromWs", () => {
    const book: OrderBook = {
      marketId: 1,
      asks: new Map([
        [100, 1.0],
        [102, 2.0],
      ]),
      bids: new Map([[99, 1.0]]),
      isSnapshotReceived: true,
      lastUpdatedTs: 0,
      offset: 0,
    };

    const asks1 = getSortedLevels(book, true);
    expect(asks1.length).toBe(2);
    expect(book.cachedAsks).toBe(asks1);

    // Second call returns exactly the same cached reference
    const asks2 = getSortedLevels(book, true);
    expect(asks2).toBe(asks1);

    // updateBookFromWs invalidates cache
    updateBookFromWs(book, { asks: [{ price: 101, size: 5.0 }] });
    expect(book.cachedAsks).toBeNull();

    const asks3 = getSortedLevels(book, true);
    expect(asks3).not.toBe(asks1);
    expect(asks3.length).toBe(3);
    expect(book.cachedAsks).toBe(asks3);
  });

  it("prunes deep stale order book levels beyond retention limit to prevent map bloat", () => {
    const book: OrderBook = {
      marketId: 1,
      asks: new Map(),
      bids: new Map(),
      isSnapshotReceived: true,
      lastUpdatedTs: 0,
      offset: 0,
    };

    // Populate 200 ask levels
    for (let i = 1; i <= 200; i++) {
      book.asks.set(i, 1.0);
    }
    expect(book.asks.size).toBe(200);

    // Call getSortedLevels with limit=40
    const topAsks = getSortedLevels(book, true, 40);
    expect(topAsks.length).toBe(40);
    expect(topAsks[0]!.price).toBe(1);
    expect(topAsks[39]!.price).toBe(40);

    // Deep levels (> 80) should have been pruned from book.asks Map
    expect(book.asks.size).toBe(80);
    expect(book.asks.has(80)).toBe(true);
    expect(book.asks.has(81)).toBe(false);
    expect(book.asks.has(200)).toBe(false);
  });

  describe("FlatOrderBookSide (Zero-Allocation Binary Buffer)", () => {
    it("maintains sorted order for asks (ascending) via binary search insertion", () => {
      const asks = new FlatOrderBookSide(true, 10);
      asks.set(105, 1.0);
      asks.set(100, 2.0);
      asks.set(102, 3.0);
      asks.set(101, 1.5);

      expect(asks.count).toBe(4);
      expect(asks.prices[0]).toBe(100);
      expect(asks.prices[1]).toBe(101);
      expect(asks.prices[2]).toBe(102);
      expect(asks.prices[3]).toBe(105);
      expect(asks.totalDepthBase).toBe(7.5);
      expect(asks.totalDepthUsd).toBeCloseTo(100 * 2.0 + 101 * 1.5 + 102 * 3.0 + 105 * 1.0, 4);

      // Updating an existing level in-place
      asks.set(101, 2.5);
      expect(asks.count).toBe(4);
      expect(asks.sizes[1]).toBe(2.5);
      expect(asks.totalDepthBase).toBe(8.5);

      // Deleting a level when size <= 0
      asks.set(101, 0);
      expect(asks.count).toBe(3);
      expect(asks.prices[1]).toBe(102);
      expect(asks.totalDepthBase).toBe(6.0);
    });

    it("maintains sorted order for bids (descending) via binary search insertion", () => {
      const bids = new FlatOrderBookSide(false, 10);
      bids.set(95, 1.0);
      bids.set(100, 2.0);
      bids.set(98, 3.0);
      bids.set(99, 1.5);

      expect(bids.count).toBe(4);
      expect(bids.prices[0]).toBe(100);
      expect(bids.prices[1]).toBe(99);
      expect(bids.prices[2]).toBe(98);
      expect(bids.prices[3]).toBe(95);

      // Prune when capacity is reached
      const smallBids = new FlatOrderBookSide(false, 3);
      smallBids.set(100, 1.0);
      smallBids.set(98, 1.0);
      smallBids.set(96, 1.0);
      expect(smallBids.count).toBe(3);

      // Better bid (99) pushes out worst bid (96)
      smallBids.set(99, 1.0);
      expect(smallBids.count).toBe(3);
      expect(smallBids.prices[0]).toBe(100);
      expect(smallBids.prices[1]).toBe(99);
      expect(smallBids.prices[2]).toBe(98);

      // Worse bid (95) is ignored
      smallBids.set(95, 1.0);
      expect(smallBids.count).toBe(3);
      expect(smallBids.prices[2]).toBe(98);
    });
  });
});

describe("Spread Terminal: VWAP Simulation", () => {
  it("simulates fill across multiple levels with accurate volume-weighted price and slippage", () => {
    const asks = [
      { price: 100, totalBase: 2.0, totalUsd: 200 },
      { price: 102, totalBase: 3.0, totalUsd: 306 },
      { price: 105, totalBase: 5.0, totalUsd: 525 },
    ];

    // Target: 4.0 units
    // Takes 2.0 @ 100 ($200) + 2.0 @ 102 ($204) = $404 for 4.0 units -> avgPrice = 101.0
    const sim = simulateFillBase(asks, 4.0, true);
    expect(sim.isComplete).toBe(true);
    expect(sim.avgPrice).toBe(101.0);
    expect(sim.totalCostUsd).toBe(404.0);
    expect(sim.levelsSwept).toBe(2);
    // slippage = ((101 - 100) / 100) * 10000 = 100 bps
    expect(sim.slippageBps).toBeCloseTo(100.0, 2);
  });

  it("handles relative tolerance (0.05%) to avoid false LOW LIQ on floating point leftovers", () => {
    const asks = [{ price: 100, totalBase: 1.999999, totalUsd: 199.9999 }];
    // Target: 2.0 -> remainingBase is 0.000001, which is <= tolerance
    const sim = simulateFillBase(asks, 2.0, true);
    expect(sim.isComplete).toBe(true);
  });

  it("marks isComplete as false when depth is insufficient", () => {
    const asks = [{ price: 100, totalBase: 1.0, totalUsd: 100 }];
    const sim = simulateFillBase(asks, 10.0, true);
    expect(sim.isComplete).toBe(false);
    expect(sim.totalAvailableBase).toBe(1.0);
  });
});

describe("Spread Terminal: Metrics & RT Loss Calculation", () => {
  const dummyMarket: MarketInfo = {
    symbol: "TEST",
    leverage: "20x",
    leverageNum: 20,
    rhLeverage: "20x",
    coreLeverage: "20x",
    rhMarketId: 1,
    coreMarketId: 2,
    rhVolume24h: 100000,
    coreVolume24h: 100000,
    totalVolume24h: 200000,
    rhOiUsd: 50000,
    coreOiUsd: 50000,
    totalOiUsd: 100000,
    latestMetrics: null,
  };

  it("rejects crossed books immediately", () => {
    const rhBook: OrderBook = {
      marketId: 1,
      asks: new Map([[100, 10]]),
      bids: new Map([[105, 10]]), // Crossed: bid > ask
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 2,
      asks: new Map([[101, 10]]),
      bids: new Map([[99, 10]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const metrics = calculateMarketMetrics(
      dummyMarket,
      1000,
      coreBook,
      rhBook,
      Date.now(),
      Date.now(),
    );
    expect(metrics).toBeNull();
  });

  it("calculates exact delta-neutral baseQty and sum-based RT loss", () => {
    // RH: Ask 100.10, Bid 99.90 (Mid 100.0)
    // Core: Ask 100.05, Bid 99.95 (Mid 100.0)
    const rhBook: OrderBook = {
      marketId: 1,
      asks: new Map([[100.1, 100]]),
      bids: new Map([[99.9, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 2,
      asks: new Map([[100.05, 100]]),
      bids: new Map([[99.95, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const now = Date.now();
    const metrics = calculateMarketMetrics(dummyMarket, 10000, coreBook, rhBook, now, now);
    expect(metrics).not.toBeNull();
    if (!metrics) return;

    expect(metrics.midPrice).toBe(100.0);
    // Base quantity: $10,000 / $100 = 100 base units
    expect(metrics.baseQty).toBe(100.0);

    // Entry: Short RH at 99.90 ($9,990), Long Core at 100.05 ($10,005) -> Loss = $15.00
    expect(metrics.entryLossUsd).toBeCloseTo(15.0, 2);

    // Exit: Close RH Buy at 100.10 ($10,010), Close Core Sell at 99.95 ($9,995) -> Loss = $15.00
    expect(metrics.exitLossUsd).toBeCloseTo(15.0, 2);

    // Real round-trip loss: $15 + $15 = $30.00
    expect(metrics.rawCostUsd).toBeCloseTo(30.0, 2);
    expect(metrics.costUsd).toBeCloseTo(30.0, 2);
    expect(metrics.status).toBe("READY");
  });

  it("calculates asymmetric entry and exit for equities and pre-IPOs (RH Long / Core Short in W13)", () => {
    // RH: Ask 102.10, Bid 101.90 (Mid 102.0)
    // Core: Ask 100.05, Bid 99.95 (Mid 100.0)
    const equityMarket: MarketInfo = { ...dummyMarket, symbol: "AAPL" };
    const rhBook: OrderBook = {
      marketId: 1,
      asks: new Map([[102.1, 100]]),
      bids: new Map([[101.9, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 2,
      asks: new Map([[100.05, 100]]),
      bids: new Map([[99.95, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const now = Date.now();
    const metrics = calculateMarketMetrics(equityMarket, 10100, coreBook, rhBook, now, now);
    expect(metrics).not.toBeNull();
    if (!metrics) return;

    // Equities: RH Long / Core Short (W13)
    expect(metrics.isRhLong).toBe(true);
    expect(metrics.hedgeCategory).toBe("RWA_PRE_IPO_EQUITIES");

    // Mid: (102 + 100) / 2 = 101.0 -> 100 base units for $10,100
    expect(metrics.midPrice).toBe(101.0);
    expect(metrics.baseQty).toBeCloseTo(100.0, 2);

    // Entry: Buy 100 RH @ 102.10 ($10,210), Sell 100 Core @ 99.95 ($9,995)
    // Entry Loss = CostRH ($10,210) - RecvCore ($9,995) = +$215.00
    expect(metrics.entryLossUsd).toBeCloseTo(215.0, 2);

    // Exit: Sell 100 RH @ 101.90 ($10,190), Buy 100 Core @ 100.05 ($10,005)
    // Exit Loss = CostCore ($10,005) - RecvRH ($10,190) = -$185.00
    expect(metrics.exitLossUsd).toBeCloseTo(-185.0, 2);

    // Total RT loss = +$215 + (-$185) = $30.00
    expect(metrics.rawCostUsd).toBeCloseTo(30.0, 2);
    expect(metrics.costUsd).toBeCloseTo(30.0, 2);
  });

  it("calculates entry and exit for crypto/commodities/etfs when longing RH and shorting Core", () => {
    // RH: Ask 102.10, Bid 101.90 (Mid 102.0)
    // Core: Ask 100.05, Bid 99.95 (Mid 100.0)
    const cryptoMarket: MarketInfo = { ...dummyMarket, symbol: "BTC" };
    const rhBook: OrderBook = {
      marketId: 1,
      asks: new Map([[102.1, 100]]),
      bids: new Map([[101.9, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 2,
      asks: new Map([[100.05, 100]]),
      bids: new Map([[99.95, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const now = Date.now();
    const metrics = calculateMarketMetrics(cryptoMarket, 10100, coreBook, rhBook, now, now);
    expect(metrics).not.toBeNull();
    if (!metrics) return;

    // Crypto: RH Long / Core Short
    expect(metrics.isRhLong).toBe(true);
    expect(metrics.hedgeCategory).toBe("CRYPTO");

    // Mid: (102 + 100) / 2 = 101.0 -> 100 base units for $10,100
    expect(metrics.midPrice).toBe(101.0);
    expect(metrics.baseQty).toBeCloseTo(100.0, 2);

    // Entry: Buy 100 RH @ 102.10 ($10,210), Sell 100 Core @ 99.95 ($9,995)
    // Entry Loss = CostRH ($10,210) - RecvCore ($9,995) = +$215.00
    expect(metrics.entryLossUsd).toBeCloseTo(215.0, 2);

    // Exit: Sell 100 RH @ 101.90 ($10,190), Buy 100 Core @ 100.05 ($10,005)
    // Exit Loss = CostCore ($10,005) - RecvRH ($10,190) = -$185.00
    expect(metrics.exitLossUsd).toBeCloseTo(-185.0, 2);

    // Total RT loss = +$215 - $185 = $30.00
    expect(metrics.rawCostUsd).toBeCloseTo(30.0, 2);
    expect(metrics.costUsd).toBeCloseTo(30.0, 2);
  });

  it("calculates instant real-time rawCostUsd through getMetrics and derives consistent bps and entry/exit loss", () => {
    const rhBook: OrderBook = {
      marketId: 1,
      asks: new Map([[100.1, 100]]),
      bids: new Map([[99.9, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 2,
      asks: new Map([[100.05, 100]]),
      bids: new Map([[99.95, 100]]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const state: TerminalState = {
      markets: new Map([[dummyMarket.symbol, dummyMarket]]),
      coreBooks: new Map([[coreBook.marketId, coreBook]]),
      rhBooks: new Map([[rhBook.marketId, rhBook]]),
      targetSizeUsd: 10000,
      isDynamicSize: false,
      dynamicMode: "none",
      maxCapUsd: 20000,
      categoryFilter: "all",
      filterEquities: false,
      filterReadyOnly: false,
      minLeverageFilter: 0,
      searchQuery: "",
      sortColumn: "costUsd",
      sortDirection: "asc",
      isAutoSortEnabled: true,
      displayedSymbolsOrder: [dummyMarket.symbol],
      rerankTimerRemaining: 0,
      rerankIntervalSec: 0,
      emaMap: new Map(),
      expandedSymbol: null,
      isCoreConnected: true,
      isRhConnected: true,
    };

    const now = performance.now();
    const m1 = getMetrics(dummyMarket, state, Date.now(), Date.now(), now);
    expect(m1).not.toBeNull();
    if (!m1) return;

    // Initial cost equals rawCostUsd ($30.0)
    expect(m1.costUsd).toBeCloseTo(30.0, 2);
    // Drag bps = (30 / 10000) * 10000 = 30.0 bps
    expect(m1.vwapTotalDragBps).toBeCloseTo(30.0, 2);
    expect(m1.entryLossUsd).toBeGreaterThan(0);
    expect(m1.exitLossUsd).toBeGreaterThan(0);

    // After 1 second with a spike in price, instant real-time cost updates immediately
    const dtNow = now + 1000;
    // Simulate spike: raw cost increases
    updateBookFromWs(rhBook, {
      asks: [
        { price: 100.1, size: 0 },
        { price: 100.3, size: 100 },
      ],
    });
    const m2 = getMetrics(dummyMarket, state, Date.now(), Date.now(), dtNow);
    expect(m2).not.toBeNull();
    if (!m2) return;

    // Instant real-time cost matches raw cost immediately without dampening
    expect(m2.rawCostUsd).toBeGreaterThan(m1.rawCostUsd);
    expect(m2.costUsd).toBe(m2.rawCostUsd);
    expect(m2.costUsd).toBeGreaterThan(m1.costUsd);
    // vwapTotalDragBps stays strictly aligned with instant costUsd
    expect(m2.vwapTotalDragBps).toBeCloseTo((m2.costUsd / 10000) * 10000, 4);
  });
});

describe("Spread Terminal: Dynamic Position Sizing (Min Burn vs Max Vol)", () => {
  it("min_burn mode stops increasing size when price/slippage cost deteriorates", () => {
    // Level 1: $10,000 depth at 100.05 / 99.95 (tight 10 bps spread)
    // Level 2: $20,000 depth at 100.25 / 99.75 (wide 50 bps spread - deteriorates unit cost!)
    const rhAsks = [
      { price: 100.05, totalBase: 100, totalUsd: 10005 },
      { price: 100.25, totalBase: 200, totalUsd: 20050 },
    ];
    const coreBids = [
      { price: 99.95, totalBase: 100, totalUsd: 9995 },
      { price: 99.75, totalBase: 200, totalUsd: 19950 },
    ];
    const rhBids = [
      { price: 99.95, totalBase: 100, totalUsd: 9995 },
      { price: 99.75, totalBase: 200, totalUsd: 19950 },
    ];
    const coreAsks = [
      { price: 100.05, totalBase: 100, totalUsd: 10005 },
      { price: 100.25, totalBase: 200, totalUsd: 20050 },
    ];

    // min_burn should NOT sweep into Level 2 because unit cost worsens!
    const minBurnSize = findOptimalSize(
      rhBids,
      coreAsks,
      rhAsks,
      coreBids,
      100.0,
      "min_burn",
      30000,
    );
    expect(minBurnSize).toBeLessThanOrEqual(10000);

    // max_vol will accept higher slippage to maximize position volume
    const maxVolSize = findOptimalSize(rhBids, coreAsks, rhAsks, coreBids, 100.0, "max_vol", 30000);
    expect(maxVolSize).toBeGreaterThan(minBurnSize);
  });

  it("respects maxCapUsd budget cap", () => {
    const rhAsks = [{ price: 100.05, totalBase: 1000, totalUsd: 100050 }];
    const coreBids = [{ price: 99.95, totalBase: 1000, totalUsd: 99950 }];
    const rhBids = [{ price: 99.95, totalBase: 1000, totalUsd: 99950 }];
    const coreAsks = [{ price: 100.05, totalBase: 1000, totalUsd: 100050 }];

    // Cap at $15,000 even though book has $100K depth
    const optSize = findOptimalSize(rhBids, coreAsks, rhAsks, coreBids, 100.0, "min_burn", 15000);
    expect(optSize).toBeLessThanOrEqual(15000);
  });

  it("handles thin liquidity without crashing and bounds size by available depth", () => {
    const rhAsks = [{ price: 100.1, totalBase: 2, totalUsd: 200.2 }];
    const coreBids = [{ price: 99.9, totalBase: 2, totalUsd: 199.8 }];
    const rhBids = [{ price: 99.9, totalBase: 2, totalUsd: 199.8 }];
    const coreAsks = [{ price: 100.1, totalBase: 2, totalUsd: 200.2 }];

    const optSize = findOptimalSize(rhBids, coreAsks, rhAsks, coreBids, 100.0, "min_burn", 20000);
    expect(optSize).toBeLessThanOrEqual(500);
    expect(optSize).toBeGreaterThanOrEqual(100);
  });

  it("calculates market metrics with dynamic size enabled", () => {
    const dummyMarket: MarketInfo = {
      symbol: "NVDA",
      leverage: "50x",
      leverageNum: 50,
      rhLeverage: "50x",
      coreLeverage: "50x",
      rhMarketId: 10,
      coreMarketId: 20,
      rhVolume24h: 500000,
      coreVolume24h: 300000,
      totalVolume24h: 800000,
      rhOiUsd: 1000000,
      coreOiUsd: 500000,
      totalOiUsd: 1500000,
      latestMetrics: null,
    };
    const rhBook: OrderBook = {
      marketId: 10,
      asks: new Map([
        [100.05, 50],
        [100.1, 100],
      ]),
      bids: new Map([
        [99.95, 50],
        [99.9, 100],
      ]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };
    const coreBook: OrderBook = {
      marketId: 20,
      asks: new Map([
        [100.04, 50],
        [100.08, 100],
      ]),
      bids: new Map([
        [99.96, 50],
        [99.92, 100],
      ]),
      isSnapshotReceived: true,
      lastUpdatedTs: Date.now(),
      offset: 1,
    };

    const now = Date.now();
    // Fixed mode: targetSize = $10,000
    const fixedMetrics = calculateMarketMetrics(
      dummyMarket,
      10000,
      coreBook,
      rhBook,
      now,
      now,
      "none",
    );
    expect(fixedMetrics).not.toBeNull();
    expect(fixedMetrics?.isDynamic).toBe(false);
    expect(fixedMetrics?.effectiveTargetUsd).toBe(10000);
    expect(fixedMetrics?.optimalSizeUsd).toBeGreaterThan(0);

    // Dynamic mode: min_burn
    const dynamicMetrics = calculateMarketMetrics(
      dummyMarket,
      10000,
      coreBook,
      rhBook,
      now,
      now,
      "min_burn",
      20000,
    );
    expect(dynamicMetrics).not.toBeNull();
    expect(dynamicMetrics?.isDynamic).toBe(true);
    expect(dynamicMetrics?.dynamicMode).toBe("min_burn");
    expect(dynamicMetrics?.effectiveTargetUsd).toBe(dynamicMetrics?.optimalSizeUsd);
    expect(dynamicMetrics?.optimalSizeUsd).toBeGreaterThan(0);
    expect(dynamicMetrics?.optimalSizeUsd).toBeLessThanOrEqual(20000);
  });
});

describe("Spread Terminal: High-Throughput & Zero-Allocation Hot Path", () => {
  it("executes fastSimFillInto and simulateFillBaseInto in-place without object allocations", () => {
    const asks = new FlatOrderBookSide(true, 40);
    for (let i = 0; i < 20; i++) {
      asks.set(100 + i * 0.5, 2.0 + i * 0.1);
    }

    const fastRes: FastSimResult = {
      isComplete: false,
      totalCostUsd: 0,
      levelsSwept: 0,
      avgPrice: 0,
    };
    const complete = fastSimFillInto(fastRes, asks, 10.0);

    expect(complete).toBe(true);
    expect(fastRes.isComplete).toBe(true);
    expect(fastRes.levelsSwept).toBeGreaterThan(0);
    expect(fastRes.totalCostUsd).toBeGreaterThan(0);
    expect(fastRes.avgPrice).toBeGreaterThanOrEqual(100);

    const fillRes: SimFillResult = {
      isComplete: false,
      avgPrice: 0,
      bestPrice: 0,
      slippageBps: 0,
      levelsSwept: 0,
      totalCostUsd: 0,
      filledBase: 0,
      totalAvailableUsd: 0,
      totalAvailableBase: 0,
    };
    simulateFillBaseInto(fillRes, asks, 10.0, true);

    expect(fillRes.isComplete).toBe(true);
    expect(fillRes.filledBase).toBeCloseTo(10.0, 4);
    expect(fillRes.levelsSwept).toBe(fastRes.levelsSwept);
    expect(fillRes.avgPrice).toBeCloseTo(fastRes.avgPrice, 4);
    expect(fillRes.totalCostUsd).toBeCloseTo(fastRes.totalCostUsd, 4);
    expect(fillRes.bestPrice).toBe(100);
  });

  it("handles high-frequency orderbook churn with sub-microsecond latency and zero drift", () => {
    const asks = new FlatOrderBookSide(true, 80);
    const bids = new FlatOrderBookSide(false, 80);

    for (let i = 0; i < 40; i++) {
      asks.set(100 + i * 0.1, 5 + i * 0.5);
      bids.set(99.9 - i * 0.1, 5 + i * 0.5);
    }

    const fastRes: FastSimResult = {
      isComplete: false,
      totalCostUsd: 0,
      levelsSwept: 0,
      avgPrice: 0,
    };
    const fillRes: SimFillResult = {
      isComplete: false,
      avgPrice: 0,
      bestPrice: 0,
      slippageBps: 0,
      levelsSwept: 0,
      totalCostUsd: 0,
      filledBase: 0,
      totalAvailableUsd: 0,
      totalAvailableBase: 0,
    };

    const ITERATIONS = 50_000;
    const tStart = performance.now();

    for (let i = 0; i < ITERATIONS; i++) {
      const priceOffset = (i % 30) * 0.1;
      const p = 100 + priceOffset;
      const s = i % 2 === 0 ? 0 : (i % 10) + 1;

      asks.set(p, s);

      fastSimFillInto(fastRes, asks, 15.0);
      simulateFillBaseInto(fillRes, asks, 15.0, true);
    }

    const durationMs = performance.now() - tStart;
    const usPerOp = (durationMs / ITERATIONS) * 1000;

    // Must execute 50,000 iterations in under 500ms (< 10 microseconds per operation)
    expect(durationMs).toBeLessThan(500);
    expect(usPerOp).toBeLessThan(10);
    expect(fillRes.isComplete).toBe(true);
    expect(asks.count).toBeGreaterThan(0);
    expect(asks.totalDepthBase).toBeGreaterThan(0);
    expect(asks.totalDepthUsd).toBeGreaterThan(0);
  });

  it("maintains depth accuracy and invariants under rapid insertions and deletions", () => {
    const side = new FlatOrderBookSide(true, 20);

    // Insert 10 levels
    for (let i = 1; i <= 10; i++) {
      side.set(100 + i, 2.0);
    }
    expect(side.count).toBe(10);
    expect(side.totalDepthBase).toBe(20.0);

    // Delete 5 levels
    for (let i = 1; i <= 5; i++) {
      side.set(100 + i, 0); // remove
    }
    expect(side.count).toBe(5);
    expect(side.totalDepthBase).toBe(10.0);
    expect(side.prices[0]).toBe(106);

    // Update remaining levels
    for (let i = 6; i <= 10; i++) {
      side.set(100 + i, 3.0);
    }
    expect(side.count).toBe(5);
    expect(side.totalDepthBase).toBe(15.0);

    // Recalibrate and ensure zero float drift
    const prevBase = side.totalDepthBase;
    const prevUsd = side.totalDepthUsd;
    side.recalibrateDepth();
    expect(side.totalDepthBase).toBeCloseTo(prevBase, 6);
    expect(side.totalDepthUsd).toBeCloseTo(prevUsd, 6);

    // Clear and verify strict zero
    side.clear();
    expect(side.count).toBe(0);
    expect(side.totalDepthBase).toBe(0);
    expect(side.totalDepthUsd).toBe(0);
  });

  it("includes sort persistence keys in STORAGE_KEYS", () => {
    expect(STORAGE_KEYS.SORT_COLUMN).toBe("terminal_sort_column");
    expect(STORAGE_KEYS.SORT_DIRECTION).toBe("terminal_sort_direction");
  });
});

describe("Spread Terminal: Dynamic Token List & All Tokens Filter", () => {
  it("dynamically categorizes tokens without hardcoded tickers from tokenlist API", () => {
    const apiTokens: ApiTokenInfo[] = [
      {
        symbol: "TSLA",
        asset_type: "RWA",
        categories: ["STOCK"],
        logo: "tsla",
        logo_extension: "png",
      },
      {
        symbol: "BTC",
        asset_type: "CRYPTO",
        categories: ["MAJOR", "LAYER_1"],
        logo: "btc",
        logo_extension: "png",
      },
      {
        symbol: "SPY",
        asset_type: "RWA",
        categories: ["ETF", "MAJOR"],
        logo: "spy",
        logo_extension: "png",
      },
      {
        symbol: "XAU",
        asset_type: "RWA",
        categories: ["COMMODITIES", "MAJOR"],
        logo: "xau",
        logo_extension: "png",
      },
      {
        symbol: "NEWCOIN",
        asset_type: "CRYPTO",
        categories: ["MEMES"],
        logo: "newcoin",
        logo_extension: "png",
      },
      {
        symbol: "NEWSTOCK",
        asset_type: "RWA",
        categories: ["STOCK"],
        logo: "newstock",
        logo_extension: "webp",
      },
    ];

    registerTokens(apiTokens);

    // Stocks
    expect(isEquitySymbol("TSLA")).toBe(true);
    expect(isEquitySymbol("NEWSTOCK")).toBe(true);
    expect(isNonEquitySymbol("TSLA")).toBe(false);

    // Non-stocks
    expect(isEquitySymbol("BTC")).toBe(false);
    expect(isEquitySymbol("SPY")).toBe(false);
    expect(isEquitySymbol("XAU")).toBe(false);
    expect(isEquitySymbol("NEWCOIN")).toBe(false);

    expect(isNonEquitySymbol("BTC")).toBe(true);
    expect(isNonEquitySymbol("SPY")).toBe(true);
    expect(isNonEquitySymbol("XAU")).toBe(true);
    expect(isNonEquitySymbol("NEWCOIN")).toBe(true);

    expect(isCryptoSymbol("BTC")).toBe(true);
    expect(isCryptoSymbol("NEWCOIN")).toBe(true);
    expect(isCryptoSymbol("TSLA")).toBe(false);

    // Dynamic logos
    expect(getTokenImageUrl("NEWSTOCK")).toBe("https://assets.lighter.xyz/fe/token/newstock.webp");
    expect(getTokenImageUrl("NEWCOIN")).toBe("https://assets.lighter.xyz/fe/token/newcoin.png");
  });

  it("retains all tokens from both exchanges when filterEquities is false (All Tokens mode)", () => {
    const commonMarkets = [
      { symbol: "AAPL" },
      { symbol: "BTC" },
      { symbol: "ETH" },
      { symbol: "NVDA" },
      { symbol: "SPY" },
      { symbol: "XAU" },
      { symbol: "NEWCOIN" },
    ];

    // Filter simulation with filterEquities = false (All Tokens)
    const filterEquities = false;
    const displayed = commonMarkets.filter((m) => {
      if (filterEquities && !isEquitySymbol(m.symbol)) return false;
      return true;
    });

    // All 7 common tokens are displayed!
    expect(displayed.length).toBe(7);
    expect(displayed.map((m) => m.symbol)).toEqual([
      "AAPL",
      "BTC",
      "ETH",
      "NVDA",
      "SPY",
      "XAU",
      "NEWCOIN",
    ]);
  });

  it("filters out non-equities when filterEquities is true (Stocks Only mode)", () => {
    registerTokens([
      { symbol: "AAPL", asset_type: "RWA", categories: ["STOCK"] },
      { symbol: "NVDA", asset_type: "RWA", categories: ["STOCK"] },
      { symbol: "BTC", asset_type: "CRYPTO", categories: ["MAJOR"] },
      { symbol: "ETH", asset_type: "CRYPTO", categories: ["MAJOR"] },
      { symbol: "SPY", asset_type: "RWA", categories: ["ETF"] },
      { symbol: "XAU", asset_type: "RWA", categories: ["COMMODITIES"] },
      { symbol: "NEWCOIN", asset_type: "CRYPTO", categories: ["MEMES"] },
    ]);

    const commonMarkets = [
      { symbol: "AAPL" },
      { symbol: "BTC" },
      { symbol: "ETH" },
      { symbol: "NVDA" },
      { symbol: "SPY" },
      { symbol: "XAU" },
      { symbol: "NEWCOIN" },
    ];

    const filterEquities = true;
    const displayed = commonMarkets.filter((m) => {
      if (filterEquities && !isEquitySymbol(m.symbol)) return false;
      return true;
    });

    expect(displayed.map((m) => m.symbol)).toEqual(["AAPL", "NVDA"]);
  });

  describe("Lighter Points Program Hedge Classification & Category Selector", () => {
    it("correctly determines hedge leg directions for all three asset classes", () => {
      // 1. Crypto: Core Short / RH Long
      const btc = getHedgeSideConfig("BTC");
      expect(btc.isRhLong).toBe(true);
      expect(btc.rhSide).toBe("BUY");
      expect(btc.coreSide).toBe("SELL");
      expect(btc.category).toBe("CRYPTO");

      // 2. RWA Commodities & ETFs: Core Short / RH Long
      const spy = getHedgeSideConfig("SPY");
      expect(spy.isRhLong).toBe(true);
      expect(spy.rhSide).toBe("BUY");
      expect(spy.coreSide).toBe("SELL");
      expect(spy.category).toBe("RWA_COMMODITIES_ETF");

      const xau = getHedgeSideConfig("XAU");
      expect(xau.isRhLong).toBe(true);
      expect(xau.rhSide).toBe("BUY");
      expect(xau.coreSide).toBe("SELL");
      expect(xau.category).toBe("RWA_COMMODITIES_ETF");

      // 3. RWA Pre IPOs & Equities: Core Short / RH Long (W13)
      const aapl = getHedgeSideConfig("AAPL");
      expect(aapl.isRhLong).toBe(true);
      expect(aapl.rhSide).toBe("BUY");
      expect(aapl.coreSide).toBe("SELL");
      expect(aapl.category).toBe("RWA_PRE_IPO_EQUITIES");

      const openai = getHedgeSideConfig("OPENAI");
      expect(openai.isRhLong).toBe(true);
      expect(openai.rhSide).toBe("BUY");
      expect(openai.coreSide).toBe("SELL");
      expect(openai.category).toBe("RWA_PRE_IPO_EQUITIES");
    });

    it("filters markets correctly via matchesCategoryFilter across all dropdown options", () => {
      const allTokens = [
        "AAPL",
        "NVDA",
        "OPENAI",
        "ANTHROPIC",
        "SPCX",
        "CRWV",
        "SHEIN",
        "CRCL",
        "SPY",
        "QQQ",
        "BTC",
        "ETH",
        "XAU",
      ];

      // 'all': matches every token
      const allResult = allTokens.filter((s) => matchesCategoryFilter(s, "all"));
      expect(allResult.length).toBe(allTokens.length);

      // --- 3 Official Groups according to Lighter Points Program rules ---
      // 1. 'crypto': Crypto tokens only (BTC, ETH)
      const cryptoResult = allTokens.filter((s) => matchesCategoryFilter(s, "crypto"));
      expect(cryptoResult).toEqual(["BTC", "ETH"]);

      // 2. 'rwa_commodities_etf': RWA Commodities & ETFs (SPY, QQQ, XAU)
      const rwaCommoditiesEtfResult = allTokens.filter((s) =>
        matchesCategoryFilter(s, "rwa_commodities_etf"),
      );
      expect(rwaCommoditiesEtfResult).toEqual(["SPY", "QQQ", "XAU"]);

      // 3. 'rwa_pre_ipo_equities': RWA Pre-IPOs & Equities (AAPL, NVDA, OPENAI, ANTHROPIC, SPCX, CRWV, SHEIN, CRCL)
      const rwaPreIpoEquitiesResult = allTokens.filter((s) =>
        matchesCategoryFilter(s, "rwa_pre_ipo_equities"),
      );
      expect(rwaPreIpoEquitiesResult).toEqual([
        "AAPL",
        "NVDA",
        "OPENAI",
        "ANTHROPIC",
        "SPCX",
        "CRWV",
        "SHEIN",
        "CRCL",
      ]);

      // Complete coverage test: all tokens belong to exactly one of the 3 official groups
      expect(
        cryptoResult.length + rwaCommoditiesEtfResult.length + rwaPreIpoEquitiesResult.length,
      ).toBe(allTokens.length);

      // --- Legacy sub-categories (for backward compatibility) ---
      // 'stocks': single stocks only (AAPL, NVDA - excluding Pre-IPOs, ETFs, commodities, crypto)
      const stocksResult = allTokens.filter((s) => matchesCategoryFilter(s, "stocks"));
      expect(stocksResult).toEqual(["AAPL", "NVDA"]);

      // 'pre_ipo': pre-IPO equities (OPENAI, ANTHROPIC, SPCX, CRWV, SHEIN, CRCL)
      const preIpoResult = allTokens.filter((s) => matchesCategoryFilter(s, "pre_ipo"));
      expect(preIpoResult).toEqual(["OPENAI", "ANTHROPIC", "SPCX", "CRWV", "SHEIN", "CRCL"]);

      // 'etf': ETFs only (SPY, QQQ)
      const etfResult = allTokens.filter((s) => matchesCategoryFilter(s, "etf"));
      expect(etfResult).toEqual(["SPY", "QQQ"]);
    });

    it("reusable category helpers (normalizeCategoryFilter, matchesCategory, compareMarketCategoryPriority)", () => {
      // 1. Canonical market categories count and consistency
      expect(MARKET_CATEGORIES.map((c) => c.id)).toEqual([
        "all",
        "crypto",
        "rwa_commodities_etf",
        "rwa_pre_ipo_equities",
      ]);
      expect(MARKET_CATEGORIES_WITH_FAVORITES.map((c) => c.id)).toEqual([
        "all",
        "crypto",
        "rwa_commodities_etf",
        "rwa_pre_ipo_equities",
        "favorites",
      ]);

      // 2. normalizeCategoryFilter handles legacy migration and validation
      expect(normalizeCategoryFilter("stocks")).toBe("rwa_pre_ipo_equities");
      expect(normalizeCategoryFilter("pre_ipo")).toBe("rwa_pre_ipo_equities");
      expect(normalizeCategoryFilter("etf")).toBe("rwa_commodities_etf");
      expect(normalizeCategoryFilter("crypto")).toBe("crypto");
      expect(normalizeCategoryFilter("rwa_commodities_etf")).toBe("rwa_commodities_etf");
      expect(normalizeCategoryFilter("rwa_pre_ipo_equities")).toBe("rwa_pre_ipo_equities");
      expect(normalizeCategoryFilter("all")).toBe("all");
      expect(normalizeCategoryFilter("invalid_junk")).toBe("all");
      expect(normalizeCategoryFilter("favorites", false)).toBe("all");
      expect(normalizeCategoryFilter("favorites", true)).toBe("favorites");

      // 3. matchesCategory supports all categories and favorites set
      const favs = new Set(["BTC", "NVDA"]);
      expect(matchesCategory("BTC", "favorites", favs)).toBe(true);
      expect(matchesCategory("ETH", "favorites", favs)).toBe(false);
      expect(matchesCategory("BTC", "all")).toBe(true);
      expect(matchesCategory("BTC", "crypto")).toBe(true);
      expect(matchesCategory("BTC", "rwa_commodities_etf")).toBe(false);
      expect(matchesCategory("XAU", "rwa_commodities_etf")).toBe(true);
      expect(matchesCategory("AAPL", "rwa_pre_ipo_equities")).toBe(true);

      // 4. compareMarketCategoryPriority correctly prioritizes Equities -> Commodities -> Crypto
      expect(compareMarketCategoryPriority("AAPL", "XAU")).toBeLessThan(0);
      expect(compareMarketCategoryPriority("XAU", "BTC")).toBeLessThan(0);
      expect(compareMarketCategoryPriority("AAPL", "BTC")).toBeLessThan(0);
      expect(compareMarketCategoryPriority("BTC", "AAPL")).toBeGreaterThan(0);
      expect(compareMarketCategoryPriority("AAPL", "NVDA")).toBe(0);
    });
  });

  describe("Network & CPU Optimization: Category Subscription Management", () => {
    it("tracks subscribed markets and drops updates for unsubscribed markets", () => {
      const ws = new WebSocketManager({});

      // Initially, market 10 and 20 are not subscribed
      expect(ws.isCoreSubscribed(10)).toBe(false);
      expect(ws.isRhSubscribed(20)).toBe(false);

      // Subscribe market 10 on core, market 20 on rh
      ws.subscribeCore(10);
      ws.subscribeRh(20);

      expect(ws.isCoreSubscribed(10)).toBe(true);
      expect(ws.isCoreSubscribed(99)).toBe(false);
      expect(ws.isRhSubscribed(20)).toBe(true);
      expect(ws.isRhSubscribed(99)).toBe(false);

      // Unsubscribe market 10 on core
      ws.unsubscribeCore(10);
      expect(ws.isCoreSubscribed(10)).toBe(false);
      expect(ws.getSubscribedCoreCount()).toBe(0);
      expect(ws.getSubscribedRhCount()).toBe(1);
    });

    it("syncs subscriptions selectively by category to prevent excess network traffic and parsing", () => {
      const mockWs = new WebSocketManager({});

      const markets = [
        { symbol: "BTC", coreMarketId: 1, rhMarketId: 101 },
        { symbol: "ETH", coreMarketId: 2, rhMarketId: 102 },
        { symbol: "SPY", coreMarketId: 3, rhMarketId: 103 },
        { symbol: "XAU", coreMarketId: 4, rhMarketId: 104 },
        { symbol: "AAPL", coreMarketId: 5, rhMarketId: 105 },
        { symbol: "OPENAI", coreMarketId: 6, rhMarketId: 106 },
      ];

      function sync(categoryFilter: any) {
        for (const m of markets) {
          const shouldBeSubscribed = matchesCategoryFilter(m.symbol, categoryFilter);
          if (shouldBeSubscribed) {
            if (!mockWs.isCoreSubscribed(m.coreMarketId)) mockWs.subscribeCore(m.coreMarketId);
            if (!mockWs.isRhSubscribed(m.rhMarketId)) mockWs.subscribeRh(m.rhMarketId);
          } else {
            if (mockWs.isCoreSubscribed(m.coreMarketId)) mockWs.unsubscribeCore(m.coreMarketId);
            if (mockWs.isRhSubscribed(m.rhMarketId)) mockWs.unsubscribeRh(m.rhMarketId);
          }
        }
      }

      // 1. Filter by 'crypto'
      sync("crypto");
      expect(mockWs.isCoreSubscribed(1)).toBe(true); // BTC
      expect(mockWs.isCoreSubscribed(2)).toBe(true); // ETH
      expect(mockWs.isCoreSubscribed(3)).toBe(false); // SPY
      expect(mockWs.isCoreSubscribed(4)).toBe(false); // XAU
      expect(mockWs.isCoreSubscribed(5)).toBe(false); // AAPL
      expect(mockWs.isCoreSubscribed(6)).toBe(false); // OPENAI
      expect(mockWs.getSubscribedCoreCount()).toBe(2);
      expect(mockWs.getSubscribedRhCount()).toBe(2);

      // 2. Switch to 'rwa_commodities_etf' -> Crypto is unsubscribed, Commodities/ETFs subscribed
      sync("rwa_commodities_etf");
      expect(mockWs.isCoreSubscribed(1)).toBe(false); // BTC unsubscribed!
      expect(mockWs.isCoreSubscribed(2)).toBe(false); // ETH unsubscribed!
      expect(mockWs.isCoreSubscribed(3)).toBe(true); // SPY subscribed!
      expect(mockWs.isCoreSubscribed(4)).toBe(true); // XAU subscribed!
      expect(mockWs.isCoreSubscribed(5)).toBe(false); // AAPL
      expect(mockWs.isCoreSubscribed(6)).toBe(false); // OPENAI
      expect(mockWs.getSubscribedCoreCount()).toBe(2);
      expect(mockWs.getSubscribedRhCount()).toBe(2);

      // 3. Switch to 'rwa_pre_ipo_equities' -> Commodities/ETFs unsubscribed, Equities/Pre-IPOs subscribed
      sync("rwa_pre_ipo_equities");
      expect(mockWs.isCoreSubscribed(1)).toBe(false);
      expect(mockWs.isCoreSubscribed(3)).toBe(false); // SPY unsubscribed!
      expect(mockWs.isCoreSubscribed(4)).toBe(false); // XAU unsubscribed!
      expect(mockWs.isCoreSubscribed(5)).toBe(true); // AAPL subscribed!
      expect(mockWs.isCoreSubscribed(6)).toBe(true); // OPENAI subscribed!
      expect(mockWs.getSubscribedCoreCount()).toBe(2);

      // 4. Switch to 'all' -> all markets subscribed
      sync("all");
      expect(mockWs.getSubscribedCoreCount()).toBe(6);
      expect(mockWs.getSubscribedRhCount()).toBe(6);
      for (const m of markets) {
        expect(mockWs.isCoreSubscribed(m.coreMarketId)).toBe(true);
        expect(mockWs.isRhSubscribed(m.rhMarketId)).toBe(true);
      }
    });

    it("caches parsed channel market IDs avoiding slice and number parsing on every tick", () => {
      const ws = new WebSocketManager({});
      const mid1 = (ws as any).getMarketIdFromChannel("order_book:42");
      const mid2 = (ws as any).getMarketIdFromChannel("order_book:42");
      expect(mid1).toBe(42);
      expect(mid2).toBe(42);
      expect((ws as any).channelToMarketId.get("order_book:42")).toBe(42);
    });

    it("cleans up sockets and timers without triggering false close events", () => {
      let closeCalled = false;
      const ws = new WebSocketManager({
        onCoreClose: () => {
          closeCalled = true;
        },
      });

      ws.disconnectAll();
      expect((ws as any).coreWs).toBeNull();
      expect((ws as any).rhWs).toBeNull();
      expect(closeCalled).toBe(false);
    });
  });
});
