import { fetchHistoricalBasis, fetchMarketPairs, fetchRawCandles, TIMEFRAMES } from "./api";
import { type ChartSyncContext, initAnalyticsCharts } from "./charts";
import {
  alignCandlesToBasisPoints,
  calculateHourlyBuckets,
  calculateQuantStats,
  calculateRollingBands,
  chooseDateFilterResolution,
  chooseOptimalResolution,
  computeDateFilterIntervals,
  dedupeAndSortCandles,
  evaluateSignalVerdict,
  formatMarketPrice,
  getResolutionStepSec,
  getTokenIcon,
  getTokenImageUrl,
  splitIntervalsIntoApiChunks,
} from "./math";
import { highlightHeatmapHour, renderHourlyHeatmap } from "./heatmap";
import { initOrderBookUI, type OrderBookUI } from "./orderbook_ui";
import { L3Poller } from "./tier_feed";
import type { RhTierL3Response } from "../../../shared/rh_tiers/api";
import type {
  AnalyticsMarketPair,
  AnalyticsVenue,
  BasisPoint,
  DateFilterConfig,
  QuantStats,
  RawCandle,
  TimeframeId,
} from "./types";
import {
  CONFIG,
  matchesCategory,
  normalizeCategoryFilter,
  formatMoney,
  initFontSelector,
  WebSocketManager,
  createEmptyBook,
  updateBookFromWs,
  getBookMidPrice,
  getCategoryBadge,
  MARKET_CATEGORIES_WITH_FAVORITES,
  type MarketCategoryFilter,
  type OrderBook,
} from "../shared";

type SortField = "volume" | "oi" | "change" | "price" | "symbol";
type SortDirection = "asc" | "desc";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const L3_ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "wheel",
  "touchstart",
  "pointermove",
  "focus",
] as const;

function formatLegendDate(timestampMs: number): string {
  const d = new Date(timestampMs);
  const mon = SHORT_MONTHS[d.getMonth()]!;
  const day = d.getDate();
  const h = d.getHours();
  const m = d.getMinutes();
  const hh = h < 10 ? `0${h}` : `${h}`;
  const mm = m < 10 ? `0${m}` : `${m}`;
  return `${mon} ${day}, ${hh}:${mm}`;
}

export function getSlugSymbolFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/analytics\/([a-zA-Z0-9_.-]+)\/?$/i);
  if (!match) return null;
  const slug = match[1].trim();
  if (
    slug.endsWith(".html") ||
    slug.endsWith(".js") ||
    slug.endsWith(".css") ||
    slug.endsWith(".json")
  ) {
    return null;
  }
  return slug.toUpperCase();
}

export class AnalyticsController {
  private pairs: AnalyticsMarketPair[] = [];
  private activePair: AnalyticsMarketPair | null = null;
  private activeRhMarketId = 0;
  private activeCoreMarketId = 0;
  private activeSymbol = "AAPL";
  private activeTimeframe: TimeframeId = "24h";
  private activeCategory: MarketCategoryFilter = "all";
  private activeVenue: AnalyticsVenue = "rh";
  private currentSortField: SortField = "volume";
  private currentSortDirection: SortDirection = "desc";
  private searchQuery = "";
  private recents: string[] = ["AAPL", "NVDA", "BTC", "ETH", "SPY"];
  private favorites: Set<string> = new Set();
  private focusedModalRowIndex = 0;
  private fundingIntervalId: ReturnType<typeof setInterval> | null = null;
  private topStatsRefreshIntervalId: ReturnType<typeof setInterval> | null = null;
  private isRefreshingTopStats = false;
  private pendingTopStatsRefresh = false;
  private readonly TOP_STATS_REFRESH_INTERVAL_MS = 60_000;

  private chartContext: ChartSyncContext | null = null;
  private activePoints: BasisPoint[] = [];
  private currentStats: QuantStats | null = null;
  private sortedBasisValues: Float64Array | number[] = [];

  private wsManager: WebSocketManager | null = null;
  private orderBookUI: OrderBookUI | null = null;
  private orderBookRafId: number | null = null;
  private isRhBookDirty = false;
  private isCoreBookDirty = false;
  private rhBook: OrderBook | null = null;
  private coreBook: OrderBook | null = null;
  private l3Poller: L3Poller | null = null;
  private readonly TIER_L3_POLL_MS = 3_000;
  private lastKnownRhMid = 0;
  private lastKnownCoreMid = 0;
  private lastRenderedRhMid = 0;
  private lastRenderedCoreMid = 0;
  private lastRealtimeFlushTs = 0;
  private realtimeThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly REALTIME_THROTTLE_MS = 150;
  private isForceRealtimeUpdate = false;
  private currentResolutionStepSec = 300;
  private lastHiddenAt = 0;

  private isTickerListDirty = true;
  private prevFocusedModalRowIndex = -1;
  private lastLegendTimeSec: number | null = null;
  private lastLegendRhPrice: number | null = null;
  private lastLegendCorePrice: number | null = null;
  private lastLegendBasisUsd: number | null = null;

  private showBands = false;
  private dateFilter: DateFilterConfig = {
    isActive: false,
    fromDate: "",
    toDate: "",
    daysOfWeek: new Set([0, 1, 2, 3, 4, 5, 6]),
  };
  private modalSelectedDays: Set<number> = new Set([0, 6]);
  private modalSelectedPreset: string | null = null;

  private rangeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isFetchingRange = false;
  private pendingRange: { fromSec: number; toSec: number } | null = null;
  private lastRequestedRange: { fromSec: number; toSec: number; resolution: string } | null = null;

  private currentRequestId = 0;
  private lastHighlightedHeatmapHour: number | null = null;
  private legendElements: {
    rhVal: HTMLElement | null;
    coreVal: HTMLElement | null;
    basisVal: HTMLElement | null;
    bpsVal: HTMLElement | null;
    timeVal: HTMLElement | null;
  } | null = null;

  private onPopState = () => {
    const sym = getSlugSymbolFromPath(window.location.pathname);
    if (sym && sym !== this.activeSymbol) {
      this.selectSymbol(sym, false);
    }
  };

  private onDocumentClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const sortDropdown = document.getElementById("modalSortDropdown");
    if (!target.closest("#modalSortMenuBtn") && !target.closest("#modalSortDropdown")) {
      sortDropdown?.classList.add("hidden");
    }
  };

  private onDocumentKeyDown = (e: KeyboardEvent) => {
    if (e.key === "/" && !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName || "")) {
      e.preventDefault();
      this.openTickerModal();
    } else if (e.key === "Escape") {
      this.closeTickerModal();
      this.closeDateFilterModal();
    }
  };

  private onBeforeUnload = () => {
    this.destroy();
  };

  private onUserActivity = () => {
    this.l3Poller?.notifyActivity();
  };

  private onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      this.lastHiddenAt = Date.now();
      this.l3Poller?.handleVisibilityChange();
      return;
    }

    const now = Date.now();
    const awayMs = this.lastHiddenAt > 0 ? now - this.lastHiddenAt : 0;
    this.lastHiddenAt = 0;

    // Refresh the top market strip (funding, volume, OI, etc.) as soon as the tab is visible again.
    void this.refreshTopStats();

    const wsDormant = Boolean(
      this.wsManager &&
      (now - this.wsManager.lastCoreMsgAt > 15_000 || now - this.wsManager.lastRhMsgAt > 15_000),
    );

    const forceReconnect = awayMs > 15_000 || wsDormant;
    this.wsManager?.checkHealthAndReconnect(forceReconnect);
    this.l3Poller?.handleVisibilityChange();

    if (forceReconnect) {
      if (this.rhBook) {
        this.rhBook.isSnapshotReceived = false;
        this.rhBook.offset = 0;
        this.isRhBookDirty = true;
      }
      if (this.coreBook) {
        this.coreBook.isSnapshotReceived = false;
        this.coreBook.offset = 0;
        this.isCoreBookDirty = true;
      }
      this.scheduleOrderBookRaf();
      this.lastKnownRhMid = 0;
      this.lastKnownCoreMid = 0;
      this.lastRenderedRhMid = 0;
      this.lastRenderedCoreMid = 0;

      this.loadData();
    }
  };

  private onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) {
      this.lastHiddenAt = Date.now() - 30_000;
      this.onVisibilityChange();
    }
  };

  private setupTokenImageFallback(): void {
    const tokenImgEl = document.getElementById("tickerTokenImg") as HTMLImageElement | null;
    const tokenIconEl = document.getElementById("tickerTokenIcon");
    if (!tokenImgEl) return;
    tokenImgEl.addEventListener("error", () => {
      tokenImgEl.style.display = "none";
      if (tokenIconEl) tokenIconEl.style.display = "flex";
    });
    if (tokenImgEl.complete && tokenImgEl.naturalWidth === 0 && tokenImgEl.src) {
      tokenImgEl.style.display = "none";
      if (tokenIconEl) tokenIconEl.style.display = "flex";
    }
  }

  public async init(): Promise<void> {
    try {
      this.restoreSettings();
      this.setupTokenImageFallback();
      this.updateInitialHeaderDisplay();
      this.initCharts();
      const estimatedPrice =
        this.activeSymbol === "BTC" || this.activeSymbol === "WBTC"
          ? 90000
          : this.activeSymbol === "ETH" || this.activeSymbol === "WETH"
            ? 3000
            : this.activeSymbol === "SOL"
              ? 200
              : this.activeSymbol === "XAU" || this.activeSymbol === "PAXG"
                ? 2700
                : 100;
      this.orderBookUI = initOrderBookUI(this.activeSymbol, estimatedPrice);
      this.initWs();
      this.setupEventListeners();
      this.setLoading(true);
      await this.loadPairs();
      this.startTopStatsAutoRefresh();
      await this.loadData();
    } finally {
      this.setLoading(false);
    }
  }

  private restartTierTracking(pair: AnalyticsMarketPair | null): void {
    this.l3Poller?.stop();
    this.l3Poller = null;
    this.orderBookUI?.setTierPaused(false);
    this.orderBookUI?.setTierOverlay(null);

    if (!pair) return;

    this.l3Poller = new L3Poller({
      marketId: pair.rhMarketId,
      symbol: pair.symbol,
      intervalMs: this.TIER_L3_POLL_MS,
      onSnapshot: (snapshot) => this.onL3Snapshot(snapshot),
      onError: (error) => {
        console.warn("L3 tier snapshot failed:", error);
      },
      onPauseChange: (reason) => {
        this.orderBookUI?.setTierPaused(reason === "idle");
      },
    });
    this.l3Poller.start();
  }

  private onL3Snapshot(snapshot: RhTierL3Response): void {
    if (snapshot.market_id !== this.activeRhMarketId) return;

    this.orderBookUI?.setTierOverlay({
      marketId: snapshot.market_id,
      asOf: snapshot.as_of,
      stale: snapshot.stale,
      exactAsks: snapshot.asks,
      exactBids: snapshot.bids,
    });

    this.isRhBookDirty = true;
    this.scheduleOrderBookRaf();
  }

  private scheduleOrderBookRaf(): void {
    if (this.orderBookRafId !== null) return;
    if (typeof requestAnimationFrame === "undefined") {
      if (this.isRhBookDirty) {
        this.isRhBookDirty = false;
        this.orderBookUI?.renderRh(this.rhBook);
      }
      if (this.isCoreBookDirty) {
        this.isCoreBookDirty = false;
        this.orderBookUI?.renderCore(this.coreBook);
      }
      return;
    }
    this.orderBookRafId = requestAnimationFrame(() => {
      this.orderBookRafId = null;
      if (this.isRhBookDirty) {
        this.isRhBookDirty = false;
        this.orderBookUI?.renderRh(this.rhBook);
      }
      if (this.isCoreBookDirty) {
        this.isCoreBookDirty = false;
        this.orderBookUI?.renderCore(this.coreBook);
      }
    });
  }

  private initWs(): void {
    this.wsManager = new WebSocketManager({
      onRhClose: () => {
        this.lastKnownRhMid = 0;
        if (this.rhBook) {
          this.rhBook.isSnapshotReceived = false;
          this.rhBook.offset = 0;
          this.isRhBookDirty = true;
          this.scheduleOrderBookRaf();
        }
      },
      onCoreClose: () => {
        this.lastKnownCoreMid = 0;
        if (this.coreBook) {
          this.coreBook.isSnapshotReceived = false;
          this.coreBook.offset = 0;
          this.isCoreBookDirty = true;
          this.scheduleOrderBookRaf();
        }
      },
      onRhBookUpdate: (marketId, data, isSnapshot, offset) => {
        if (marketId !== this.activeRhMarketId) return;
        const pair = this.activePair || this.pairs.find((p) => p.symbol === this.activeSymbol);
        if (!pair || pair.rhMarketId !== marketId) return;
        if (!this.rhBook || this.rhBook.marketId !== marketId) {
          this.rhBook = createEmptyBook(marketId, 160);
        }
        updateBookFromWs(this.rhBook, data, isSnapshot, offset);
        this.isRhBookDirty = true;
        this.scheduleOrderBookRaf();
        const mid = getBookMidPrice(this.rhBook);
        this.lastKnownRhMid = mid;
        if (mid > 0) {
          pair.rh.markPrice = mid;
          this.scheduleRealtimeUpdate();
        }
      },
      onCoreBookUpdate: (marketId, data, isSnapshot, offset) => {
        if (marketId !== this.activeCoreMarketId) return;
        const pair = this.activePair || this.pairs.find((p) => p.symbol === this.activeSymbol);
        if (!pair || pair.coreMarketId !== marketId) return;
        if (!this.coreBook || this.coreBook.marketId !== marketId) {
          this.coreBook = createEmptyBook(marketId, 160);
        }
        updateBookFromWs(this.coreBook, data, isSnapshot, offset);
        this.isCoreBookDirty = true;
        this.scheduleOrderBookRaf();
        const mid = getBookMidPrice(this.coreBook);
        this.lastKnownCoreMid = mid;
        if (mid > 0) {
          pair.core.markPrice = mid;
          this.scheduleRealtimeUpdate();
        }
      },
    });
    this.wsManager.connectAll();
  }

  private updateWsSubscriptions(
    prevPair?: AnalyticsMarketPair | null,
    nextPair?: AnalyticsMarketPair | null,
  ): void {
    if (!this.wsManager) return;
    if (prevPair) {
      if (!nextPair || prevPair.rhMarketId !== nextPair.rhMarketId) {
        this.wsManager.unsubscribeRh(prevPair.rhMarketId);
      }
      if (!nextPair || prevPair.coreMarketId !== nextPair.coreMarketId) {
        this.wsManager.unsubscribeCore(prevPair.coreMarketId);
      }
    }
    if (nextPair) {
      this.wsManager.subscribeRh(nextPair.rhMarketId);
      this.wsManager.subscribeCore(nextPair.coreMarketId);
    }
  }

  private updateInitialHeaderDisplay(): void {
    const symEl = document.getElementById("headerSymbol");
    if (symEl) symEl.textContent = this.activeSymbol;
    const imgEl = document.getElementById("tickerTokenImg") as HTMLImageElement | null;
    const iconEl = document.getElementById("tickerTokenIcon");
    if (imgEl && imgEl.dataset.loadedSymbol !== this.activeSymbol) {
      imgEl.dataset.loadedSymbol = this.activeSymbol;
      imgEl.src = getTokenImageUrl(this.activeSymbol);
      imgEl.alt = this.activeSymbol;
      imgEl.style.display = "block";
      if (iconEl) iconEl.style.display = "none";
    }
    if (iconEl) {
      iconEl.textContent = getTokenIcon(this.activeSymbol);
    }
    if (typeof document !== "undefined") {
      document.title = `${this.activeSymbol} Analytics | Lighter × Robinhood`;
    }
  }

  private restoreSettings(): void {
    try {
      let resolvedSymbol: string | null = null;
      if (typeof window !== "undefined") {
        resolvedSymbol = getSlugSymbolFromPath(window.location.pathname);
        if (!resolvedSymbol && window.location.search) {
          const params = new URLSearchParams(window.location.search);
          const q = params.get("token") || params.get("symbol");
          if (q && q.trim()) resolvedSymbol = q.trim().toUpperCase();
        }
        if (!resolvedSymbol && (window as any)["__INITIAL_ANALYTICS_SYMBOL__"]) {
          resolvedSymbol = (window as any)["__INITIAL_ANALYTICS_SYMBOL__"];
        }
      }

      if (resolvedSymbol) {
        this.activeSymbol = resolvedSymbol;
        try {
          localStorage.setItem("analytics_symbol", resolvedSymbol);
        } catch {}
      } else {
        const sym = localStorage.getItem("analytics_symbol");
        if (sym) this.activeSymbol = sym;
      }
      const tf = localStorage.getItem("analytics_timeframe") as TimeframeId;
      if (tf && TIMEFRAMES[tf]) this.activeTimeframe = tf;
      this.updateTimeframeButtons();

      const savedVenue = localStorage.getItem("analytics_venue") as AnalyticsVenue;
      if (savedVenue === "rh" || savedVenue === "core") {
        this.activeVenue = savedVenue;
      }
      this.updateVenueButtons();

      const savedSortField = localStorage.getItem("analytics_sort_field") as SortField;
      if (
        savedSortField &&
        ["volume", "oi", "change", "price", "symbol"].includes(savedSortField)
      ) {
        this.currentSortField = savedSortField;
      }
      const savedSortDir = localStorage.getItem("analytics_sort_dir") as SortDirection;
      if (savedSortDir && (savedSortDir === "asc" || savedSortDir === "desc")) {
        this.currentSortDirection = savedSortDir;
      }

      const savedRecents = localStorage.getItem("analytics_recent_symbols");
      if (savedRecents) {
        const parsed = JSON.parse(savedRecents);
        if (Array.isArray(parsed) && parsed.length > 0) this.recents = parsed;
      }

      const savedFavs = localStorage.getItem("analytics_favorite_symbols");
      if (savedFavs) {
        const parsed = JSON.parse(savedFavs);
        if (Array.isArray(parsed)) this.favorites = new Set(parsed);
      }

      const savedBands = localStorage.getItem("analytics_show_bands");
      if (savedBands === "true") this.showBands = true;

      const savedCat = localStorage.getItem("analytics_category");
      if (savedCat) {
        this.activeCategory = normalizeCategoryFilter(savedCat, true);
        this.updateCategoryTabsUi();
      }
    } catch {}
  }

  private initCategoryTabs(): void {
    const container = document.getElementById("categoryTabs");
    if (!container) return;

    container.innerHTML = MARKET_CATEGORIES_WITH_FAVORITES.map(
      (cat) => `
        <button
          type="button"
          data-cat="${cat.id}"
          class="cat-tab px-2.5 py-0.5 rounded ${
            this.activeCategory === cat.id
              ? "bg-terminal-border text-white font-bold"
              : "text-terminal-muted hover:text-white"
          } transition cursor-pointer text-[11px] whitespace-nowrap"
        >
          ${cat.shortLabel}
        </button>
      `,
    ).join("");

    container.querySelectorAll(".cat-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const cat = (tab as HTMLElement).dataset.cat as MarketCategoryFilter;
        if (cat) {
          this.activeCategory = cat;
          this.saveSettings();
          this.updateCategoryTabsUi();
          this.focusedModalRowIndex = 0;
          this.renderTickerSelector();
        }
      });
    });
  }

  private updateCategoryTabsUi(): void {
    document.querySelectorAll(".cat-tab").forEach((t) => {
      const cat = (t as HTMLElement).dataset.cat;
      if (cat === this.activeCategory) {
        t.className =
          "cat-tab px-2.5 py-0.5 rounded bg-terminal-border text-white font-bold transition cursor-pointer text-[11px] whitespace-nowrap";
      } else {
        t.className =
          "cat-tab px-2.5 py-0.5 rounded text-terminal-muted hover:text-white transition cursor-pointer text-[11px] whitespace-nowrap";
      }
    });
  }

  private saveSettings(): void {
    try {
      localStorage.setItem("analytics_symbol", this.activeSymbol);
      localStorage.setItem("analytics_timeframe", this.activeTimeframe);
      localStorage.setItem("analytics_venue", this.activeVenue);
      localStorage.setItem("analytics_category", this.activeCategory);
      localStorage.setItem("analytics_sort_field", this.currentSortField);
      localStorage.setItem("analytics_sort_dir", this.currentSortDirection);
      localStorage.setItem("analytics_recent_symbols", JSON.stringify(this.recents));
      localStorage.setItem(
        "analytics_favorite_symbols",
        JSON.stringify(Array.from(this.favorites)),
      );
      localStorage.setItem("analytics_show_bands", String(this.showBands));
    } catch {}
  }

  private async loadPairs(): Promise<void> {
    try {
      this.pairs = await fetchMarketPairs();
      this.applyVenueStats();
      this.updateVenueButtons();
      // If active symbol is not in pairs, pick first equity
      if (!this.pairs.some((p) => p.symbol === this.activeSymbol)) {
        const firstEquity = this.pairs.find((p) => p.isEquity) || this.pairs[0];
        if (firstEquity) this.activeSymbol = firstEquity.symbol;
      }
      this.updateUrl(false);
      const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
      if (pair) {
        this.activePair = pair;
        this.activeRhMarketId = pair.rhMarketId;
        this.activeCoreMarketId = pair.coreMarketId;
        this.updateTopMarketStats(pair);
        if (!this.rhBook?.isSnapshotReceived) {
          this.lastKnownRhMid = pair.rh.markPrice;
        }
        if (!this.coreBook?.isSnapshotReceived) {
          this.lastKnownCoreMid = pair.core.markPrice;
        }
        this.lastRenderedRhMid = 0;
        this.lastRenderedCoreMid = 0;
        this.updateWsSubscriptions(null, pair);
        this.orderBookUI?.setSymbol(this.activeSymbol, pair.markPrice);
        this.restartTierTracking(pair);
      }
      this.updateSortIndicators();
      this.renderRecents();
      this.renderTickerSelector();
    } catch (err) {
      console.error("Failed to load pairs:", err);
    }
  }

  private startTopStatsAutoRefresh(): void {
    if (this.topStatsRefreshIntervalId) return;
    this.topStatsRefreshIntervalId = setInterval(() => {
      // Only poll while the tab is visible; it refreshes immediately on visibilitychange.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void this.refreshTopStats();
    }, this.TOP_STATS_REFRESH_INTERVAL_MS);
  }

  private async refreshTopStats(): Promise<void> {
    if (this.pairs.length === 0) return;

    if (this.isRefreshingTopStats) {
      this.pendingTopStatsRefresh = true;
      return;
    }

    this.isRefreshingTopStats = true;
    try {
      const freshPairs = await fetchMarketPairs({ includeTokenlist: false });
      this.applyRefreshedPairs(freshPairs);
    } catch (err) {
      console.warn("Failed to refresh top market stats:", err);
    } finally {
      this.isRefreshingTopStats = false;
      if (this.pendingTopStatsRefresh) {
        this.pendingTopStatsRefresh = false;
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          void this.refreshTopStats();
        }
      }
    }
  }

  private applyRefreshedPairs(freshPairs: AnalyticsMarketPair[]): void {
    const nextPair = freshPairs.find((p) => p.symbol === this.activeSymbol);
    if (!nextPair) return;

    const prevPair = this.activePair;
    this.pairs = freshPairs;
    this.applyVenueStats();

    if (
      prevPair &&
      (prevPair.rhMarketId !== nextPair.rhMarketId ||
        prevPair.coreMarketId !== nextPair.coreMarketId)
    ) {
      this.updateWsSubscriptions(prevPair, nextPair);
      this.rhBook = null;
      this.coreBook = null;
      this.restartTierTracking(nextPair);
      this.lastKnownRhMid = nextPair.rh.markPrice;
      this.lastKnownCoreMid = nextPair.core.markPrice;
      this.lastRenderedRhMid = 0;
      this.lastRenderedCoreMid = 0;
    }

    this.activePair = nextPair;
    this.activeRhMarketId = nextPair.rhMarketId;
    this.activeCoreMarketId = nextPair.coreMarketId;

    // Keep fresher WebSocket mids so the header doesn't flicker back to REST values.
    if (this.rhBook?.isSnapshotReceived && this.lastKnownRhMid > 0) {
      nextPair.rh.markPrice = this.lastKnownRhMid;
    }
    if (this.coreBook?.isSnapshotReceived && this.lastKnownCoreMid > 0) {
      nextPair.core.markPrice = this.lastKnownCoreMid;
    }
    const activeVenueStats = this.activeVenue === "core" ? nextPair.core : nextPair.rh;
    if (activeVenueStats.markPrice > 0) {
      nextPair.markPrice = activeVenueStats.markPrice;
    }

    this.updateTopMarketStats(nextPair);

    const wasModalVisible = this.isModalVisible();
    const listEl = document.getElementById("tickerDropdownList");
    const scrollTop = listEl?.scrollTop ?? 0;
    this.renderTickerSelector();
    if (wasModalVisible && listEl && scrollTop > 0) listEl.scrollTop = scrollTop;
  }

  private updateUrl(push = true): void {
    if (typeof window === "undefined" || !window.history) return;
    const targetPath = `/analytics/${this.activeSymbol}`;
    if (window.location.pathname === targetPath) {
      if (typeof document !== "undefined") {
        document.title = `${this.activeSymbol} Analytics | Lighter × Robinhood`;
      }
      return;
    }

    const newUrl = `${targetPath}${window.location.search}${window.location.hash}`;
    if (push) {
      window.history.pushState(null, "", newUrl);
    } else {
      window.history.replaceState(null, "", newUrl);
    }
    if (typeof document !== "undefined") {
      document.title = `${this.activeSymbol} Analytics | Lighter × Robinhood`;
    }
  }

  private initCharts(): void {
    const priceContainer = document.getElementById("priceChartContainer");
    const basisContainer = document.getElementById("basisChartContainer");
    if (!priceContainer || !basisContainer) return;

    try {
      const savedPriceH = localStorage.getItem("analytics_price_chart_h");
      if (savedPriceH) {
        const ph = parseInt(savedPriceH, 10);
        if (!isNaN(ph) && ph >= 180 && ph <= 1200) {
          priceContainer.style.height = `${ph}px`;
          document.documentElement.style.setProperty("--price-chart-h", `${ph}px`);
        }
      }
      const savedBasisH = localStorage.getItem("analytics_basis_chart_h");
      if (savedBasisH) {
        const bh = parseInt(savedBasisH, 10);
        if (!isNaN(bh) && bh >= 120 && bh <= 800) {
          basisContainer.style.height = `${bh}px`;
          document.documentElement.style.setProperty("--basis-chart-h", `${bh}px`);
        }
      }
    } catch {}

    this.chartContext = initAnalyticsCharts(priceContainer, basisContainer, {
      onCrosshairMove: (point) => {
        this.updateLegend(point);
        this.updateHeatmapHover(point);
      },
      onVisibleRangeChange: (range) => {
        this.onVisibleTimeRangeChange(range);
      },
    });

    if (this.showBands) this.chartContext.setShowBands(true);
    this.updateBandsButton();

    this.setupChartResizers();
  }

  private async loadData(): Promise<void> {
    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    if (!pair) return;

    if (this.dateFilter.isActive) {
      await this.applyDateFilter(this.dateFilter);
      return;
    }

    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }
    this.pendingRange = null;
    this.lastRequestedRange = null;

    this.setLoading(true);
    const tf = TIMEFRAMES[this.activeTimeframe];
    this.currentResolutionStepSec = getResolutionStepSec(tf.resolution);
    const reqId = ++this.currentRequestId;
    const currentSymbol = pair.symbol;

    try {
      const { points, stats, bands } = await fetchHistoricalBasis(pair, tf);
      if (reqId !== this.currentRequestId || this.activeSymbol !== currentSymbol) {
        return;
      }
      this.activePoints = points;
      this.currentStats = stats;
      this.sortedBasisValues = stats?.sortedBasisValues || [];
      this.lastLegendTimeSec = null;
      this.lastLegendRhPrice = null;
      this.lastLegendCorePrice = null;
      this.lastLegendBasisUsd = null;

      if (points.length > 0) {
        const lastPt = points[points.length - 1]!;
        if ((!this.rhBook || !this.rhBook.isSnapshotReceived) && lastPt.rhPrice > 0) {
          this.lastKnownRhMid = lastPt.rhPrice;
        }
        if ((!this.coreBook || !this.coreBook.isSnapshotReceived) && lastPt.corePrice > 0) {
          this.lastKnownCoreMid = lastPt.corePrice;
        }
      }

      const rhBookValid = this.rhBook?.isSnapshotReceived ?? false;
      const coreBookValid = this.coreBook?.isSnapshotReceived ?? false;
      const hasLivePrices =
        rhBookValid && coreBookValid && this.lastKnownRhMid > 0 && this.lastKnownCoreMid > 0;

      let finalStats = stats;
      let finalBands = bands;

      if (hasLivePrices && points.length > 0) {
        const rhPrice = this.lastKnownRhMid;
        const corePrice = this.lastKnownCoreMid;
        const basisUsd = rhPrice - corePrice;
        const midPrice = (rhPrice + corePrice) / 2;
        const basisBps = midPrice > 0 ? (basisUsd / midPrice) * 10000 : 0;
        const lastPt = points[points.length - 1]!;
        const stepSec = this.currentResolutionStepSec;
        const nowSec = Math.floor(Date.now() / 1000);
        const currentBarTime = Math.floor(nowSec / stepSec) * stepSec;

        const livePoint: BasisPoint = {
          timeSec: Math.max(lastPt.timeSec, currentBarTime),
          timestampMs: Date.now(),
          rhPrice,
          corePrice,
          basisUsd,
          basisBps,
          midPrice,
          rhVolume: lastPt.rhVolume,
          coreVolume: lastPt.coreVolume,
        };

        if (livePoint.timeSec === lastPt.timeSec) {
          points[points.length - 1] = livePoint;
        } else if (livePoint.timeSec > lastPt.timeSec) {
          points.push(livePoint);
        }

        finalStats = calculateQuantStats(points, pair.hedgeSideConfig.isRhLong);
        finalBands = calculateRollingBands(points, 20);
      }

      this.activePoints = points;
      this.currentStats = finalStats;
      this.sortedBasisValues = finalStats?.sortedBasisValues || [];
      this.lastLegendTimeSec = null;
      this.lastLegendRhPrice = null;
      this.lastLegendCorePrice = null;
      this.lastLegendBasisUsd = null;

      if (this.chartContext) {
        this.chartContext.setData(
          points,
          finalBands,
          true,
          undefined,
          pair.hedgeSideConfig.isRhLong,
        );
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const requestedFromSec = nowSec - tf.durationSec;
      if (points.length >= 2) {
        const fromSec = Math.min(points[0]!.timeSec, requestedFromSec);
        const toSec = Math.max(points[points.length - 1]!.timeSec, nowSec);
        this.lastRequestedRange = { fromSec, toSec, resolution: tf.resolution };
      } else {
        this.lastRequestedRange = {
          fromSec: requestedFromSec,
          toSec: nowSec,
          resolution: tf.resolution,
        };
      }

      this.updateQuantGauges(finalStats);
      this.renderHeatmap();
      this.updateTopMarketStats(this.pairs.find((p) => p.symbol === this.activeSymbol) || pair);
      this.updateLegend(points[points.length - 1] || null);

      if (hasLivePrices) {
        this.lastRenderedRhMid = 0;
        this.lastRenderedCoreMid = 0;
        this.scheduleRealtimeUpdate(true);
      }
    } catch (err) {
      if (reqId === this.currentRequestId) {
        console.error("Failed to fetch historical basis:", err);
      }
    } finally {
      if (reqId === this.currentRequestId) {
        this.setLoading(false);
      }
    }
  }

  private onVisibleTimeRangeChange(range: { fromSec: number; toSec: number }): void {
    if (this.dateFilter.isActive) return;

    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }

    this.rangeDebounceTimer = setTimeout(() => {
      this.fetchRangeDataDebounced(range.fromSec, range.toSec);
    }, 350);
  }

  private chooseResolution(spanSec: number): { resolution: string; stepSec: number } {
    return chooseOptimalResolution(spanSec);
  }

  private async fetchRangeDataDebounced(fromSec: number, toSec: number): Promise<void> {
    if (!fromSec || !toSec || toSec <= fromSec) return;

    if (this.isFetchingRange) {
      this.pendingRange = { fromSec, toSec };
      return;
    }

    const spanSec = toSec - fromSec;
    const { resolution, stepSec } = this.chooseResolution(spanSec);

    // If resolution is unchanged and viewport shifted by less than 10%, skip redundant fetch
    if (this.lastRequestedRange && this.lastRequestedRange.resolution === resolution) {
      const alreadyHasOlderHistory = fromSec >= this.lastRequestedRange.fromSec;
      const alreadyHasNewerData = toSec <= this.lastRequestedRange.toSec + stepSec * 2;
      if (alreadyHasOlderHistory && alreadyHasNewerData) {
        return;
      }

      const fromDiff = Math.abs(fromSec - this.lastRequestedRange.fromSec);
      const toDiff = Math.abs(toSec - this.lastRequestedRange.toSec);
      if (fromDiff < spanSec * 0.1 && toDiff < spanSec * 0.1) {
        return;
      }
    }

    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    if (!pair) return;

    this.isFetchingRange = true;
    this.lastRequestedRange = { fromSec, toSec, resolution };
    this.setRangeLoading(true);
    const reqId = ++this.currentRequestId;
    const currentSymbol = pair.symbol;

    try {
      const bufferSec = Math.floor(spanSec * 0.25);
      const queryStart = Math.max(0, fromSec - bufferSec);
      const queryEnd = Math.min(Math.floor(Date.now() / 1000), toSec + bufferSec);
      const expectedCount = Math.ceil((queryEnd - queryStart) / stepSec);
      const countBack = Math.min(500, Math.max(20, expectedCount + 20));

      const [rhCandles, coreCandles] = await Promise.all([
        fetchRawCandles(
          CONFIG.RH_API_URL,
          pair.rhMarketId,
          resolution,
          queryStart,
          queryEnd,
          countBack,
        ),
        fetchRawCandles(
          CONFIG.CORE_API_URL,
          pair.coreMarketId,
          resolution,
          queryStart,
          queryEnd,
          countBack,
        ),
      ]);

      if (reqId !== this.currentRequestId || this.activeSymbol !== currentSymbol) {
        return;
      }

      const points = alignCandlesToBasisPoints(rhCandles, coreCandles);
      if (points.length >= 2) {
        this.currentResolutionStepSec = stepSec;
        const nowSec = Math.floor(Date.now() / 1000);
        const isLiveEdge = toSec + bufferSec >= nowSec - stepSec * 2;
        const rhBookValid = this.rhBook?.isSnapshotReceived ?? false;
        const coreBookValid = this.coreBook?.isSnapshotReceived ?? false;
        const hasLivePrices =
          rhBookValid && coreBookValid && this.lastKnownRhMid > 0 && this.lastKnownCoreMid > 0;

        if (isLiveEdge && hasLivePrices) {
          const rhPrice = this.lastKnownRhMid;
          const corePrice = this.lastKnownCoreMid;
          const basisUsd = rhPrice - corePrice;
          const midPrice = (rhPrice + corePrice) / 2;
          const basisBps = midPrice > 0 ? (basisUsd / midPrice) * 10000 : 0;
          const lastPt = points[points.length - 1]!;
          const currentBarTime = Math.floor(nowSec / stepSec) * stepSec;

          const livePoint: BasisPoint = {
            timeSec: Math.max(lastPt.timeSec, currentBarTime),
            timestampMs: Date.now(),
            rhPrice,
            corePrice,
            basisUsd,
            basisBps,
            midPrice,
            rhVolume: lastPt.rhVolume,
            coreVolume: lastPt.coreVolume,
          };

          if (livePoint.timeSec === lastPt.timeSec) {
            points[points.length - 1] = livePoint;
          } else if (livePoint.timeSec > lastPt.timeSec) {
            points.push(livePoint);
          }
        }

        const stats = calculateQuantStats(points, pair.hedgeSideConfig.isRhLong);
        const bands = calculateRollingBands(points, 20);

        this.activePoints = points;
        this.currentStats = stats;
        this.sortedBasisValues = stats?.sortedBasisValues || [];
        this.lastLegendTimeSec = null;
        this.lastLegendRhPrice = null;
        this.lastLegendCorePrice = null;
        this.lastLegendBasisUsd = null;

        const firstPtTime = points[0]!.timeSec;
        const lastPtTime = points[points.length - 1]!.timeSec;
        this.lastRequestedRange = {
          fromSec: Math.min(firstPtTime, queryStart),
          toSec: Math.max(lastPtTime, queryEnd),
          resolution,
        };

        if (this.chartContext) {
          this.chartContext.setData(points, bands, false, undefined, pair.hedgeSideConfig.isRhLong);
        }

        this.updateQuantGauges(stats);
        this.renderHeatmap();
        this.updateLegend(points[points.length - 1] || null);
        this.clearActiveTimeframeButtons();
        if (isLiveEdge && hasLivePrices) {
          this.lastRenderedRhMid = 0;
          this.lastRenderedCoreMid = 0;
          this.scheduleRealtimeUpdate(true);
        }
      }
    } catch (err) {
      if (reqId === this.currentRequestId) {
        console.warn("Failed to fetch viewport historical candles:", err);
      }
    } finally {
      this.isFetchingRange = false;
      this.setRangeLoading(false);

      if (this.pendingRange) {
        const next = this.pendingRange;
        this.pendingRange = null;
        this.fetchRangeDataDebounced(next.fromSec, next.toSec);
      }
    }
  }

  private setRangeLoading(isLoading: boolean): void {
    const el = document.getElementById("chartRangeLoading");
    if (!el) return;
    if (isLoading) {
      el.classList.remove("hidden");
      el.classList.add("flex");
    } else {
      el.classList.add("hidden");
      el.classList.remove("flex");
    }
  }

  private clearActiveTimeframeButtons(): void {
    document.querySelectorAll(".tf-btn").forEach((btn) => {
      btn.className =
        "tf-btn h-full px-2 py-0.5 rounded text-terminal-muted hover:text-white transition cursor-pointer whitespace-nowrap flex items-center justify-center";
    });
  }

  private setLoading(isLoading: boolean, message?: string): void {
    const loader = document.getElementById("chartLoadingOverlay");
    const basisLoader = document.getElementById("basisChartLoadingOverlay");

    if (loader) {
      if (isLoading) {
        loader.classList.remove("hidden");
        loader.classList.add("flex");
        const msgEl = document.getElementById("chartLoadingMessage");
        if (msgEl) {
          msgEl.textContent =
            message ||
            `Syncing ${this.activeSymbol} candles from Robinhood Chain & Lighter Core...`;
        }
      } else {
        loader.classList.add("hidden");
        loader.classList.remove("flex");
      }
    }

    if (basisLoader) {
      if (isLoading) {
        basisLoader.classList.remove("hidden");
        basisLoader.classList.add("flex");
        const basisMsgEl = document.getElementById("basisChartLoadingMessage");
        if (basisMsgEl) {
          basisMsgEl.textContent =
            message || `Calculating ${this.activeSymbol} basis & dispersion bands...`;
        }
      } else {
        basisLoader.classList.add("hidden");
        basisLoader.classList.remove("flex");
      }
    }
  }

  private updateTopMarketStats(pair: AnalyticsMarketPair): void {
    const symEl = document.getElementById("headerSymbol");
    const levEl = document.getElementById("headerLeverage");
    const iconEl = document.getElementById("tickerTokenIcon");
    const imgEl = document.getElementById("tickerTokenImg") as HTMLImageElement | null;
    if (symEl) symEl.textContent = pair.symbol;
    if (levEl) levEl.textContent = pair.leverage;
    if (iconEl) iconEl.textContent = getTokenIcon(pair.symbol);
    if (imgEl && imgEl.dataset.loadedSymbol !== pair.symbol) {
      imgEl.dataset.loadedSymbol = pair.symbol;
      imgEl.style.display = "block";
      if (iconEl) iconEl.style.display = "none";
      imgEl.src = getTokenImageUrl(pair.symbol);
    }

    const markEl = document.getElementById("statMarkPrice");
    const indexEl = document.getElementById("statIndexPrice");
    const changeEl = document.getElementById("stat24hChange");
    const volEl = document.getElementById("stat24hVolume");
    const oiEl = document.getElementById("statOpenInterest");
    const fundingEl = document.getElementById("stat1hFunding");

    if (markEl) markEl.textContent = formatMarketPrice(pair.markPrice);
    if (indexEl) indexEl.textContent = formatMarketPrice(pair.indexPrice);

    if (changeEl) {
      const sign = pair.dailyPriceChange >= 0 ? "+" : "";
      changeEl.textContent = `${sign}${pair.dailyPriceChange.toFixed(2)}%`;
      changeEl.className =
        pair.dailyPriceChange >= 0
          ? "text-xs sm:text-sm font-bold tabular-nums text-terminal-emerald"
          : "text-xs sm:text-sm font-bold tabular-nums text-terminal-coral";
    }

    if (volEl) volEl.textContent = formatMoney(pair.totalVolume24h);
    if (oiEl) oiEl.textContent = formatMoney(pair.openInterestUsd);

    if (fundingEl) {
      const sign = pair.fundingRate1h >= 0 ? "+" : "";
      fundingEl.textContent = `${sign}${pair.fundingRate1h.toFixed(4)}%`;
      fundingEl.className =
        pair.fundingRate1h >= 0
          ? "text-xs sm:text-sm font-bold tabular-nums text-terminal-emerald"
          : "text-xs sm:text-sm font-bold tabular-nums text-terminal-coral";
    }

    this.startFundingCountdown();
  }

  private updateFundingCountdown(): void {
    const now = new Date();
    const minsLeft = 59 - now.getUTCMinutes();
    const secsLeft = 59 - now.getUTCSeconds();
    const el = document.getElementById("statNextFunding");
    if (el) {
      el.textContent = `${String(minsLeft).padStart(2, "0")}:${String(secsLeft).padStart(2, "0")}`;
    }
  }

  private startFundingCountdown(): void {
    this.updateFundingCountdown();
    if (!this.fundingIntervalId) {
      this.fundingIntervalId = setInterval(() => this.updateFundingCountdown(), 1000);
    }
  }

  private updateLegend(point: BasisPoint | null): void {
    if (!this.legendElements) {
      this.legendElements = {
        rhVal: document.getElementById("legendRhPrice"),
        coreVal: document.getElementById("legendCorePrice"),
        basisVal: document.getElementById("legendBasisUsd"),
        bpsVal: document.getElementById("legendBasisBps"),
        timeVal: document.getElementById("legendTimestamp"),
      };
    }

    if (!point) {
      if (this.activePoints.length > 0) {
        point = this.activePoints[this.activePoints.length - 1]!;
      } else {
        return;
      }
    }

    if (
      point.timeSec === this.lastLegendTimeSec &&
      point.rhPrice === this.lastLegendRhPrice &&
      point.corePrice === this.lastLegendCorePrice &&
      point.basisUsd === this.lastLegendBasisUsd
    ) {
      return;
    }
    this.lastLegendTimeSec = point.timeSec;
    this.lastLegendRhPrice = point.rhPrice;
    this.lastLegendCorePrice = point.corePrice;
    this.lastLegendBasisUsd = point.basisUsd;

    const { rhVal, coreVal, basisVal, bpsVal, timeVal } = this.legendElements;

    if (rhVal) rhVal.textContent = `$${point.rhPrice.toFixed(2)}`;
    if (coreVal) coreVal.textContent = `$${point.corePrice.toFixed(2)}`;

    const pair = this.activePair || this.pairs.find((p) => p.symbol === this.activeSymbol);
    const isRhLong = pair ? pair.hedgeSideConfig.isRhLong : true;
    const isEdge = isRhLong ? point.basisUsd <= 0 : point.basisUsd >= 0;

    const sign = point.basisUsd > 0 ? "+" : "";
    if (basisVal) {
      basisVal.textContent = `${sign}$${point.basisUsd.toFixed(3)}`;
      const targetClass = isEdge
        ? "font-bold tabular-nums text-terminal-emerald"
        : "font-bold tabular-nums text-terminal-accent";
      if (basisVal.className !== targetClass) {
        basisVal.className = targetClass;
      }
    }

    if (bpsVal) {
      bpsVal.textContent = `${sign}${point.basisBps.toFixed(2)} bps`;
      const targetClass = isEdge
        ? "font-bold tabular-nums text-terminal-emerald"
        : "font-bold tabular-nums text-terminal-accent";
      if (bpsVal.className !== targetClass) {
        bpsVal.className = targetClass;
      }
    }

    if (timeVal) {
      timeVal.textContent = formatLegendDate(point.timestampMs);
    }
  }

  private updateQuantGauges(stats: QuantStats | null): void {
    if (!stats) return;
    this.currentStats = stats;

    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    const isRhLong = stats.isRhLong ?? (pair ? pair.hedgeSideConfig.isRhLong : true);
    const isEdge = isRhLong ? stats.currentBasisUsd <= 0 : stats.currentBasisUsd >= 0;

    const sign = stats.currentBasisUsd > 0 ? "+" : "";
    const basisEl = document.getElementById("statCurrentBasis");
    const basisBpsEl = document.getElementById("statCurrentBasisBps");
    const meanEl = document.getElementById("statMeanBasis");
    const stdDevEl = document.getElementById("statStdDev");
    const zScoreEl = document.getElementById("statZScore");
    const percentileEl = document.getElementById("statPercentile");
    const verdictEl = document.getElementById("statVerdictBadge");
    const rangeEl = document.getElementById("statRange");

    if (basisEl) {
      basisEl.textContent = `${sign}$${stats.currentBasisUsd.toFixed(3)}`;
      basisEl.className = isEdge
        ? "text-sm font-bold tabular-nums text-terminal-emerald"
        : "text-sm font-bold tabular-nums text-white";
    }

    if (basisBpsEl) {
      basisBpsEl.textContent = `(${sign}${stats.currentBasisBps.toFixed(1)} bps)`;
      basisBpsEl.className = isEdge
        ? "text-[11px] tabular-nums text-terminal-emerald"
        : "text-[11px] tabular-nums text-terminal-muted";
    }

    if (meanEl) {
      const meanSign = stats.meanBasisUsd > 0 ? "+" : "";
      meanEl.textContent = `${meanSign}$${stats.meanBasisUsd.toFixed(3)} (${meanSign}${stats.meanBasisBps.toFixed(1)} bps)`;
    }

    if (stdDevEl) {
      stdDevEl.textContent = `±$${stats.stdDevUsd.toFixed(3)} (±${stats.stdDevBps.toFixed(1)} bps)`;
    }

    if (zScoreEl) {
      const zSign = stats.zScore > 0 ? "+" : "";
      zScoreEl.textContent = `${zSign}${stats.zScore.toFixed(2)}σ`;
      const effZ = stats.effectiveZScore ?? (isRhLong ? stats.zScore : -stats.zScore);
      zScoreEl.className =
        effZ <= 0
          ? "font-bold tabular-nums text-terminal-emerald"
          : effZ <= 1.0
            ? "font-bold tabular-nums text-terminal-primary"
            : effZ <= 2.0
              ? "font-bold tabular-nums text-terminal-amber"
              : "font-bold tabular-nums text-terminal-coral";
    }

    if (percentileEl) {
      percentileEl.textContent = `${stats.percentile.toFixed(1)}%`;
    }

    if (rangeEl) {
      rangeEl.textContent = `($${stats.minBasisUsd.toFixed(2)} .. $${stats.maxBasisUsd.toFixed(2)})`;
    }

    if (verdictEl) {
      const effZ = stats.effectiveZScore ?? (isRhLong ? stats.zScore : -stats.zScore);
      const zStr = effZ <= 0 ? `${effZ.toFixed(2)}σ` : `+${effZ.toFixed(2)}σ`;
      if (stats.signal === "EXCELLENT ENTRY") {
        verdictEl.textContent = `EXCELLENT (${zStr})`;
        verdictEl.className = "text-[11px] font-semibold text-terminal-emerald select-text";
      } else if (stats.signal === "FAIR") {
        verdictEl.textContent = `FAIR (${zStr})`;
        verdictEl.className = "text-[11px] font-semibold text-terminal-primary select-text";
      } else if (stats.signal === "CAUTION") {
        verdictEl.textContent = `CAUTION (${zStr})`;
        verdictEl.className = "text-[11px] font-semibold text-terminal-amber select-text";
      } else {
        verdictEl.textContent = `OVERHEATED (${zStr})`;
        verdictEl.className = "text-[11px] font-semibold text-terminal-coral select-text";
      }
    }
  }

  private scheduleRealtimeUpdate(force = false): void {
    if (force) {
      this.isForceRealtimeUpdate = true;
    }
    const now = performance.now();
    const elapsed = now - this.lastRealtimeFlushTs;

    if (force || elapsed >= this.REALTIME_THROTTLE_MS) {
      if (this.realtimeThrottleTimer !== null) {
        clearTimeout(this.realtimeThrottleTimer);
        this.realtimeThrottleTimer = null;
      }
      this.lastRealtimeFlushTs = now;
      this.flushRealtimeUpdate();
    } else if (this.realtimeThrottleTimer === null) {
      this.realtimeThrottleTimer = setTimeout(() => {
        this.realtimeThrottleTimer = null;
        this.lastRealtimeFlushTs = performance.now();
        this.flushRealtimeUpdate();
      }, this.REALTIME_THROTTLE_MS - elapsed);
    }
  }

  private flushRealtimeUpdate(): void {
    const pair = this.activePair || this.pairs.find((p) => p.symbol === this.activeSymbol);
    if (!pair) return;

    const rhBookValid = this.rhBook?.isSnapshotReceived ?? false;
    const coreBookValid = this.coreBook?.isSnapshotReceived ?? false;

    // 1. Update Top Mark Price for active venue if valid
    if (this.activeVenue === "rh" && rhBookValid && this.lastKnownRhMid > 0) {
      pair.markPrice = this.lastKnownRhMid;
      const markEl = document.getElementById("statMarkPrice");
      if (markEl) markEl.textContent = formatMarketPrice(this.lastKnownRhMid);
    } else if (this.activeVenue === "core" && coreBookValid && this.lastKnownCoreMid > 0) {
      pair.markPrice = this.lastKnownCoreMid;
      const markEl = document.getElementById("statMarkPrice");
      if (markEl) markEl.textContent = formatMarketPrice(this.lastKnownCoreMid);
    }

    // Both books must be valid with fresh snapshot to compute basis
    if (!rhBookValid || !coreBookValid) return;

    const rhPrice = this.lastKnownRhMid;
    const corePrice = this.lastKnownCoreMid;
    if (rhPrice <= 0 || corePrice <= 0) return;

    const tf = TIMEFRAMES[this.activeTimeframe];
    const stepSec =
      this.currentResolutionStepSec || (tf ? getResolutionStepSec(tf.resolution) : 300);
    const nowSec = Math.floor(Date.now() / 1000);
    let timeSec = Math.floor(nowSec / stepSec) * stepSec;
    let isNewBar = false;
    if (this.activePoints.length > 0) {
      const lastPt = this.activePoints[this.activePoints.length - 1]!;
      if (timeSec < lastPt.timeSec) {
        timeSec = lastPt.timeSec;
      } else if (timeSec > lastPt.timeSec) {
        isNewBar = true;
      }
    }

    const isForced = this.isForceRealtimeUpdate;
    this.isForceRealtimeUpdate = false;

    const rhDiff = Math.abs(rhPrice - this.lastRenderedRhMid);
    const coreDiff = Math.abs(corePrice - this.lastRenderedCoreMid);
    if (
      !isForced &&
      !isNewBar &&
      this.lastRenderedRhMid > 0 &&
      this.lastRenderedCoreMid > 0 &&
      rhDiff < 0.0001 &&
      coreDiff < 0.0001
    ) {
      return;
    }
    this.lastRenderedRhMid = rhPrice;
    this.lastRenderedCoreMid = corePrice;

    const basisUsd = rhPrice - corePrice;
    const midPrice = (rhPrice + corePrice) / 2;
    if (midPrice <= 0) return;
    const basisBps = (basisUsd / midPrice) * 10000;

    const isRhLong = pair.hedgeSideConfig.isRhLong;
    const isEdge = isRhLong ? basisUsd <= 0 : basisUsd >= 0;

    // If date filter is active, historical view is frozen, so do not alter gauges or chart
    if (this.dateFilter.isActive) return;

    // 2. Update Quant Gauges
    this.updateRealtimeQuantGauges(basisUsd, basisBps, isRhLong, isEdge);

    // If user has scrolled into historical past, do not append live point to historical chart
    const isHistoricalViewport =
      this.lastRequestedRange !== null && this.lastRequestedRange.toSec < nowSec - stepSec * 3;
    if (isHistoricalViewport) return;

    // Wait for loadData() to finish loading missing candles, avoiding a line spanning a huge time gap
    if (this.activePoints.length > 0) {
      const lastPt = this.activePoints[this.activePoints.length - 1]!;
      if (timeSec - lastPt.timeSec > stepSec * 2) {
        return;
      }
    }

    // 3. Update Chart & Price Lines
    const livePoint: BasisPoint = {
      timeSec,
      timestampMs: Date.now(),
      rhPrice,
      corePrice,
      basisUsd,
      basisBps,
      midPrice,
      rhVolume: 0,
      coreVolume: 0,
    };

    if (this.activePoints.length > 0) {
      const lastPt = this.activePoints[this.activePoints.length - 1]!;
      if (lastPt.timeSec === timeSec) {
        this.activePoints[this.activePoints.length - 1] = livePoint;
      } else if (timeSec > lastPt.timeSec) {
        this.activePoints.push(livePoint);
        const MAX_ACTIVE_POINTS = 2000;
        while (this.activePoints.length > MAX_ACTIVE_POINTS) {
          this.activePoints.shift();
        }
      }
    } else {
      this.activePoints.push(livePoint);
    }

    if (this.chartContext) {
      this.chartContext.updateRealtimePoint(livePoint, true);
      if (!this.chartContext.isUserHovering()) {
        this.updateLegend(livePoint);
      }
    }
  }

  private updateRealtimeQuantGauges(
    basisUsd: number,
    basisBps: number,
    isRhLong: boolean,
    isEdge: boolean,
  ): void {
    const sign = basisUsd > 0 ? "+" : "";
    const basisEl = document.getElementById("statCurrentBasis");
    const basisBpsEl = document.getElementById("statCurrentBasisBps");
    const zScoreEl = document.getElementById("statZScore");
    const percentileEl = document.getElementById("statPercentile");
    const verdictEl = document.getElementById("statVerdictBadge");

    if (basisEl) {
      basisEl.textContent = `${sign}$${basisUsd.toFixed(3)}`;
      basisEl.className = isEdge
        ? "text-sm font-bold tabular-nums text-terminal-emerald"
        : "text-sm font-bold tabular-nums text-white";
    }

    if (basisBpsEl) {
      basisBpsEl.textContent = `(${sign}${basisBps.toFixed(1)} bps)`;
      basisBpsEl.className = isEdge
        ? "text-[11px] tabular-nums text-terminal-emerald"
        : "text-[11px] tabular-nums text-terminal-muted";
    }

    if (this.currentStats) {
      const { meanBasisUsd, stdDevUsd } = this.currentStats;
      const zScore = stdDevUsd > 0.00001 ? (basisUsd - meanBasisUsd) / stdDevUsd : 0;
      const effectiveZScore = isRhLong ? zScore : -zScore;

      if (zScoreEl) {
        const zSign = zScore > 0 ? "+" : "";
        zScoreEl.textContent = `${zSign}${zScore.toFixed(2)}σ`;
        zScoreEl.className =
          effectiveZScore <= 0
            ? "font-bold tabular-nums text-terminal-emerald"
            : effectiveZScore <= 1.0
              ? "font-bold tabular-nums text-terminal-primary"
              : effectiveZScore <= 2.0
                ? "font-bold tabular-nums text-terminal-amber"
                : "font-bold tabular-nums text-terminal-coral";
      }

      if (verdictEl) {
        const zStr =
          effectiveZScore <= 0
            ? `${effectiveZScore.toFixed(2)}σ`
            : `+${effectiveZScore.toFixed(2)}σ`;
        const signal = evaluateSignalVerdict(effectiveZScore);
        if (signal === "EXCELLENT ENTRY") {
          verdictEl.textContent = `EXCELLENT (${zStr})`;
          verdictEl.className = "text-[11px] font-semibold text-terminal-emerald select-text";
        } else if (signal === "FAIR") {
          verdictEl.textContent = `FAIR (${zStr})`;
          verdictEl.className = "text-[11px] font-semibold text-terminal-primary select-text";
        } else if (signal === "CAUTION") {
          verdictEl.textContent = `CAUTION (${zStr})`;
          verdictEl.className = "text-[11px] font-semibold text-terminal-amber select-text";
        } else {
          verdictEl.textContent = `OVERHEATED (${zStr})`;
          verdictEl.className = "text-[11px] font-semibold text-terminal-coral select-text";
        }
      }

      if (percentileEl && this.sortedBasisValues.length > 0) {
        let low = 0;
        let high = this.sortedBasisValues.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (this.sortedBasisValues[mid]! < basisUsd) {
            low = mid + 1;
          } else {
            high = mid;
          }
        }
        const pct = (low / this.sortedBasisValues.length) * 100;
        percentileEl.textContent = `${pct.toFixed(1)}%`;
      }
    }
  }

  private updateHeatmapHover(point: BasisPoint | null): void {
    const container = document.getElementById("heatmapContainer");
    if (!container) return;

    const targetHour =
      point && point.timestampMs ? new Date(point.timestampMs).getHours() : new Date().getHours();

    if (targetHour === this.lastHighlightedHeatmapHour) return;
    this.lastHighlightedHeatmapHour = targetHour;

    highlightHeatmapHour(container, targetHour);
  }

  private renderHeatmap(): void {
    const container = document.getElementById("heatmapContainer");
    if (!container) return;

    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    const isRhLong = pair ? pair.hedgeSideConfig.isRhLong : true;

    const buckets = calculateHourlyBuckets(this.activePoints, undefined, isRhLong);
    const nowLocalHour = new Date().getHours();
    this.lastHighlightedHeatmapHour = nowLocalHour;

    renderHourlyHeatmap(container, buckets, nowLocalHour);
  }

  private getFilteredPairs(): AnalyticsMarketPair[] {
    const list = this.pairs.filter((p) => {
      if (!matchesCategory(p.symbol, this.activeCategory, this.favorites)) {
        return false;
      }

      if (this.searchQuery) {
        const q = this.searchQuery.toUpperCase();
        if (!p.symbol.toUpperCase().includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      let diff = 0;
      if (this.currentSortField === "volume") {
        diff = (a.totalVolume24h || 0) - (b.totalVolume24h || 0);
      } else if (this.currentSortField === "oi") {
        diff = (a.openInterestUsd || 0) - (b.openInterestUsd || 0);
      } else if (this.currentSortField === "change") {
        diff = (a.dailyPriceChange || 0) - (b.dailyPriceChange || 0);
      } else if (this.currentSortField === "price") {
        diff = (a.markPrice || 0) - (b.markPrice || 0);
      } else if (this.currentSortField === "symbol") {
        diff = a.symbol.localeCompare(b.symbol);
      }

      return this.currentSortDirection === "asc" ? diff : -diff;
    });

    return list;
  }

  private updateSortIndicators(): void {
    const labelEl = document.getElementById("currentSortLabel");
    const arrowEl = document.getElementById("currentSortArrow");

    const labels: Record<SortField, string> = {
      volume: "Volume",
      oi: "Open Interest",
      change: "24h Change",
      price: "Last Price",
      symbol: "Market",
    };

    if (labelEl) labelEl.textContent = labels[this.currentSortField];
    if (arrowEl) arrowEl.textContent = this.currentSortDirection === "desc" ? "↓" : "↑";

    const icons: Record<SortField, HTMLElement | null> = {
      symbol: document.getElementById("sortIconSymbol"),
      price: document.getElementById("sortIconPrice"),
      change: document.getElementById("sortIconChange"),
      volume: document.getElementById("sortIconVolume"),
      oi: document.getElementById("sortIconOi"),
    };

    for (const [field, el] of Object.entries(icons) as Array<[SortField, HTMLElement | null]>) {
      if (!el) continue;
      if (field === this.currentSortField) {
        el.textContent = this.currentSortDirection === "desc" ? "↓" : "↑";
        el.className = "text-[9px] text-terminal-accent font-bold opacity-100";
      } else {
        el.textContent = "↕";
        el.className = "text-[9px] text-terminal-muted opacity-40";
      }
    }
  }

  public setSort(field: SortField, dir?: SortDirection): void {
    if (dir) {
      this.currentSortField = field;
      this.currentSortDirection = dir;
    } else if (this.currentSortField === field) {
      this.currentSortDirection = this.currentSortDirection === "asc" ? "desc" : "asc";
    } else {
      this.currentSortField = field;
      this.currentSortDirection = field === "symbol" ? "asc" : "desc";
    }

    this.saveSettings();
    this.updateSortIndicators();
    this.focusedModalRowIndex = 0;
    this.renderTickerSelector();
  }

  private applyVenueStats(): void {
    const venue = this.activeVenue;
    for (const p of this.pairs) {
      const s = venue === "core" ? p.core : p.rh;
      p.markPrice = s.markPrice;
      p.indexPrice = s.indexPrice;
      p.dailyPriceChange = s.dailyPriceChange;
      p.dailyVolumeUsd = s.dailyVolumeUsd;
      p.totalVolume24h = s.dailyVolumeUsd;
      p.openInterestUsd = s.openInterestUsd;
      p.fundingRate1h = s.fundingRate1h;
      p.leverage = s.leverage;
    }
  }

  private updateVenueButtons(): void {
    const rhBtn = document.getElementById("venueBtnRh");
    const coreBtn = document.getElementById("venueBtnCore");
    const tag = this.activeVenue === "core" ? "Core" : "RH";

    if (rhBtn) {
      if (this.activeVenue === "rh") {
        rhBtn.className =
          "venue-btn px-2 py-0.5 rounded bg-terminal-accent text-terminal-bg font-bold cursor-pointer transition flex items-center gap-1";
        const dot = rhBtn.querySelector("span");
        if (dot) dot.className = "w-1.5 h-1.5 rounded-full bg-terminal-bg";
      } else {
        rhBtn.className =
          "venue-btn px-2 py-0.5 rounded text-terminal-muted hover:text-white cursor-pointer transition flex items-center gap-1";
        const dot = rhBtn.querySelector("span");
        if (dot) dot.className = "w-1.5 h-1.5 rounded-full bg-terminal-muted";
      }
    }

    if (coreBtn) {
      if (this.activeVenue === "core") {
        coreBtn.className =
          "venue-btn px-2 py-0.5 rounded bg-terminal-accent text-terminal-bg font-bold cursor-pointer transition flex items-center gap-1";
        const dot = coreBtn.querySelector("span");
        if (dot) dot.className = "w-1.5 h-1.5 rounded-full bg-terminal-bg";
      } else {
        coreBtn.className =
          "venue-btn px-2 py-0.5 rounded text-terminal-muted hover:text-white cursor-pointer transition flex items-center gap-1";
        const dot = coreBtn.querySelector("span");
        if (dot) dot.className = "w-1.5 h-1.5 rounded-full bg-terminal-muted";
      }
    }

    // Update top strip venue toggle buttons (RH / Core) - matches timeframe segmented control styling
    const topRhBtn = document.getElementById("topVenueBtnRh");
    const topCoreBtn = document.getElementById("topVenueBtnCore");
    const activeTopClass =
      "h-full px-2 py-0.5 rounded bg-terminal-border text-white font-bold transition cursor-pointer whitespace-nowrap flex items-center justify-center select-none";
    const inactiveTopClass =
      "h-full px-2 py-0.5 rounded text-terminal-muted hover:text-white transition cursor-pointer whitespace-nowrap flex items-center justify-center select-none";

    if (topRhBtn) {
      topRhBtn.className = this.activeVenue === "rh" ? activeTopClass : inactiveTopClass;
    }
    if (topCoreBtn) {
      topCoreBtn.className = this.activeVenue === "core" ? activeTopClass : inactiveTopClass;
    }

    // Update modal column header tags
    const colPrice = document.getElementById("colVenueTagPrice");
    const colVol = document.getElementById("colVenueTagVol");
    const colOi = document.getElementById("colVenueTagOi");
    if (colPrice) colPrice.textContent = tag;
    if (colVol) colVol.textContent = tag;
    if (colOi) colOi.textContent = tag;
  }

  public setVenue(venue: AnalyticsVenue): void {
    if (this.activeVenue === venue) return;
    this.activeVenue = venue;
    this.applyVenueStats();
    this.saveSettings();
    this.updateVenueButtons();

    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    if (pair) this.updateTopMarketStats(pair);

    this.focusedModalRowIndex = 0;
    this.renderTickerSelector();
  }

  private isModalVisible(): boolean {
    const modal = document.getElementById("tickerModal");
    return !!modal && !modal.classList.contains("hidden");
  }

  private renderRecents(): void {
    const container = document.getElementById("recentsRow");
    const listEl = document.getElementById("recentsList");
    if (!listEl) return;

    if (!this.isModalVisible()) {
      this.isTickerListDirty = true;
      return;
    }

    if (this.recents.length === 0) {
      if (container) container.classList.add("hidden");
      return;
    }
    if (container) container.classList.remove("hidden");

    listEl.innerHTML = "";
    for (const sym of this.recents) {
      const pair = this.pairs.find((p) => p.symbol === sym);
      const icon = getTokenIcon(sym);
      const imgUrl = getTokenImageUrl(sym);
      const chip = document.createElement("a");
      chip.href = `/analytics/${encodeURIComponent(sym)}`;
      const isSelected = sym === this.activeSymbol;
      chip.className = `recent-chip inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[11px] font-mono transition cursor-pointer shrink-0 no-underline ${
        isSelected
          ? "bg-terminal-border border-terminal-accent/50 text-white font-bold"
          : "bg-terminal-bg border-terminal-border hover:border-terminal-muted text-terminal-secondary hover:text-white"
      }`;
      chip.dataset.symbol = sym;

      chip.innerHTML = `
        <div class="w-3.5 h-3.5 rounded-full bg-terminal-surface border border-terminal-border flex items-center justify-center text-[8px] font-bold text-white shrink-0 overflow-hidden relative">
          <img src="${imgUrl}" alt="${sym}" class="w-full h-full object-contain rounded-full" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
          <span class="hidden absolute inset-0 items-center justify-center text-[8px] font-bold text-white bg-terminal-surface">${icon}</span>
        </div>
        <span>${sym}</span>
        ${pair ? `<span class="text-[9px] text-terminal-muted">${pair.leverage}</span>` : ""}
        <span class="text-terminal-muted hover:text-terminal-coral text-[10px] pl-0.5 cursor-pointer chip-remove-btn" title="Remove">✕</span>
      `;

      listEl.appendChild(chip);
    }
  }

  private addToRecents(symbol: string): void {
    this.recents = [symbol, ...this.recents.filter((s) => s !== symbol)].slice(0, 6);
    this.saveSettings();
    this.renderRecents();
  }

  private removeFromRecents(symbol: string, e: Event): void {
    e.stopPropagation();
    e.preventDefault();
    this.recents = this.recents.filter((s) => s !== symbol);
    this.saveSettings();
    this.renderRecents();
  }

  private toggleFavorite(symbol: string, e: Event): void {
    e.stopPropagation();
    e.preventDefault();
    if (this.favorites.has(symbol)) {
      this.favorites.delete(symbol);
    } else {
      this.favorites.add(symbol);
    }
    this.saveSettings();
    this.renderTickerSelector();
  }

  private highlightFocusedRow(shouldScroll = false): void {
    const listEl = document.getElementById("tickerDropdownList");
    if (!listEl) return;

    if (
      this.prevFocusedModalRowIndex >= 0 &&
      this.prevFocusedModalRowIndex < listEl.children.length
    ) {
      const prevRow = listEl.children[this.prevFocusedModalRowIndex] as HTMLElement;
      if (prevRow?.classList) {
        prevRow.classList.remove("bg-terminal-surfaceHover");
      }
    }

    if (this.focusedModalRowIndex >= 0 && this.focusedModalRowIndex < listEl.children.length) {
      const curRow = listEl.children[this.focusedModalRowIndex] as HTMLElement;
      if (curRow?.classList) {
        curRow.classList.add("bg-terminal-surfaceHover");
        if (shouldScroll) {
          curRow.scrollIntoView({ block: "nearest" });
        }
      }
    }
    this.prevFocusedModalRowIndex = this.focusedModalRowIndex;
  }

  private renderTickerSelector(): void {
    const listEl = document.getElementById("tickerDropdownList");
    const countBadge = document.getElementById("marketCountBadge");
    if (!listEl) return;

    if (!this.isModalVisible()) {
      this.isTickerListDirty = true;
      return;
    }
    this.isTickerListDirty = false;

    listEl.innerHTML = "";
    const filtered = this.getFilteredPairs();

    if (countBadge) {
      countBadge.textContent = `${filtered.length} MARKETS`;
    }

    if (filtered.length === 0) {
      listEl.innerHTML =
        '<div class="p-6 text-center text-terminal-muted text-xs">No matching markets found</div>';
      return;
    }

    if (this.focusedModalRowIndex >= filtered.length) {
      this.focusedModalRowIndex = 0;
    }
    this.prevFocusedModalRowIndex = this.focusedModalRowIndex;

    filtered.forEach((p, idx) => {
      const isSelected = p.symbol === this.activeSymbol;
      const isFocused = idx === this.focusedModalRowIndex;
      const isFav = this.favorites.has(p.symbol);
      const icon = getTokenIcon(p.symbol);
      const imgUrl = getTokenImageUrl(p.symbol);
      const catInfo = getCategoryBadge(p.symbol);

      const changeSign = p.dailyPriceChange >= 0 ? "+" : "";
      const changeColor = p.dailyPriceChange >= 0 ? "text-terminal-emerald" : "text-terminal-coral";

      const row = document.createElement("a");
      row.href = `/analytics/${encodeURIComponent(p.symbol)}`;
      row.className = `ticker-modal-row grid grid-cols-12 items-center px-3 py-2 text-xs font-mono transition cursor-pointer no-underline ${
        isFocused ? "bg-terminal-surfaceHover" : ""
      } ${
        isSelected
          ? "bg-terminal-border/40 text-white font-bold"
          : "hover:bg-terminal-surfaceHover text-terminal-secondary"
      }`;
      row.dataset.index = String(idx);
      row.dataset.symbol = p.symbol;

      row.innerHTML = `
        <div class="col-span-5 sm:col-span-4 flex items-center gap-2 overflow-hidden">
          <span class="text-xs cursor-pointer select-none fav-star-btn ${isFav ? "text-terminal-amber" : "text-terminal-muted hover:text-terminal-amber"}" title="${isFav ? "Remove Favorite" : "Add to Favorites"}">★</span>
          <div class="w-5 h-5 rounded-full bg-terminal-surface border border-terminal-border flex items-center justify-center text-[9px] font-bold text-white shrink-0 overflow-hidden relative">
            <img src="${imgUrl}" alt="${p.symbol}" class="w-full h-full object-contain rounded-full" loading="lazy" onerror="this.style.display='none'; if(this.nextElementSibling) this.nextElementSibling.style.display='flex';" />
            <span class="hidden absolute inset-0 items-center justify-center text-[9px] font-bold text-white bg-terminal-surface">${icon}</span>
          </div>
          <span class="${isSelected ? "text-white font-bold" : "text-terminal-primary font-semibold"} truncate">${p.symbol}</span>
          <span class="text-[10px] text-terminal-muted px-1 rounded bg-terminal-bg border border-terminal-border shrink-0">${p.leverage}</span>
          <span class="text-[9px] text-terminal-muted px-1 py-0.5 rounded bg-terminal-bg border border-terminal-border/70 shrink-0 hidden sm:inline" title="${catInfo.label}">${catInfo.shortLabel}</span>
        </div>
        <div class="col-span-4 sm:col-span-2 text-right tabular-nums text-white font-semibold">${formatMarketPrice(p.markPrice)}</div>
        <div class="col-span-3 sm:col-span-2 text-right tabular-nums font-bold ${changeColor}">${changeSign}${p.dailyPriceChange.toFixed(2)}%</div>
        <div class="hidden sm:block sm:col-span-2 text-right tabular-nums text-terminal-secondary">${formatMoney(p.totalVolume24h)}</div>
        <div class="hidden sm:block sm:col-span-2 text-right tabular-nums text-terminal-muted">${formatMoney(p.openInterestUsd)}</div>
      `;

      listEl.appendChild(row);
    });
  }

  public selectSymbol(symbol: string, pushHistory = true): void {
    if (this.activeSymbol === symbol) {
      if (pushHistory) this.updateUrl(false);
      return;
    }
    this.currentRequestId++;
    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }
    this.pendingRange = null;
    const prevPair = this.activePair || this.pairs.find((p) => p.symbol === this.activeSymbol);
    this.activeSymbol = symbol;
    this.saveSettings();
    this.addToRecents(symbol);
    if (pushHistory) {
      this.updateUrl(true);
    }
    this.renderTickerSelector();
    const pair = this.pairs.find((p) => p.symbol === symbol);
    if (pair) {
      this.orderBookUI?.setSymbol(symbol, pair.markPrice);
    } else {
      this.orderBookUI?.clear(symbol);
      this.restartTierTracking(null);
    }
    this.isRhBookDirty = false;
    this.isCoreBookDirty = false;
    if (pair) {
      this.activePair = pair;
      this.activeRhMarketId = pair.rhMarketId;
      this.activeCoreMarketId = pair.coreMarketId;
      this.updateTopMarketStats(pair);
      this.updateWsSubscriptions(prevPair, pair);
      this.restartTierTracking(pair);
      this.rhBook = null;
      this.coreBook = null;
      this.lastKnownRhMid = pair.rh.markPrice;
      this.lastKnownCoreMid = pair.core.markPrice;
      this.lastRenderedRhMid = 0;
      this.lastRenderedCoreMid = 0;
      this.lastLegendTimeSec = null;
      this.lastLegendRhPrice = null;
      this.lastLegendCorePrice = null;
      this.lastLegendBasisUsd = null;
    }
    void this.refreshTopStats();
    this.loadData();
  }

  public setTimeframe(tf: TimeframeId): void {
    if (this.dateFilter.isActive) {
      this.dateFilter.isActive = false;
      this.updateDateFilterUI();
    }
    this.activeTimeframe = tf;
    this.saveSettings();
    this.updateTimeframeButtons();
    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }
    this.pendingRange = null;
    this.loadData();
  }

  private updateTimeframeButtons(): void {
    document.querySelectorAll(".tf-btn").forEach((btn) => {
      const id = (btn as HTMLElement).dataset.tf;
      if (id === this.activeTimeframe) {
        btn.className =
          "tf-btn h-full px-2 py-0.5 rounded bg-terminal-border text-white font-bold transition cursor-pointer whitespace-nowrap flex items-center justify-center";
      } else {
        btn.className =
          "tf-btn h-full px-2 py-0.5 rounded text-terminal-muted hover:text-white transition cursor-pointer whitespace-nowrap flex items-center justify-center";
      }
    });
  }

  // --- DISPERSION BANDS CONTROLS ---

  public toggleBands(): void {
    this.showBands = !this.showBands;
    this.saveSettings();
    this.updateBandsButton();
    if (this.chartContext) {
      this.chartContext.setShowBands(this.showBands);
    }
  }

  private updateBandsButton(): void {
    const btn = document.getElementById("toggleBandsBtn");
    if (!btn) return;
    if (this.showBands) {
      btn.className =
        "text-[9px] px-1.5 py-0.5 rounded border border-terminal-accent/50 bg-terminal-accent/15 text-terminal-accent font-bold transition cursor-pointer";
    } else {
      btn.className =
        "text-[9px] px-1.5 py-0.5 rounded border border-terminal-border hover:border-terminal-muted text-terminal-muted hover:text-white transition cursor-pointer";
    }
  }

  // --- DRAGGABLE CHART RESIZERS ---

  private setupResizeHandle(
    handleId: string,
    containerId: string,
    storageKey: string,
    defaultHeight: number,
    minHeight: number,
    maxHeight: number,
  ): void {
    const handle = document.getElementById(handleId);
    const container = document.getElementById(containerId);
    if (!handle || !container) return;

    // Double-click to reset to default height
    handle.addEventListener("dblclick", () => {
      container.style.height = `${defaultHeight}px`;
      const cssVar = containerId === "priceChartContainer" ? "--price-chart-h" : "--basis-chart-h";
      document.documentElement.style.setProperty(cssVar, `${defaultHeight}px`);
      try {
        localStorage.removeItem(storageKey);
      } catch {}
    });

    let startY = 0;
    let startHeight = 0;
    let isDragging = false;
    let pendingHeight: number | null = null;
    let resizeRafId: number | null = null;

    const onPointerMove = (e: PointerEvent) => {
      if (!isDragging) return;
      const deltaY = e.clientY - startY;
      pendingHeight = Math.max(minHeight, Math.min(maxHeight, Math.round(startHeight + deltaY)));
      if (resizeRafId === null) {
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = null;
          if (pendingHeight !== null && isDragging) {
            container.style.height = `${pendingHeight}px`;
          }
        });
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!isDragging) return;
      isDragging = false;
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId);
        resizeRafId = null;
      }
      if (pendingHeight !== null) {
        container.style.height = `${pendingHeight}px`;
        pendingHeight = null;
      }
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {}
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");

      const finalHeight = parseInt(container.style.height, 10) || container.clientHeight;
      if (finalHeight >= minHeight && finalHeight <= maxHeight) {
        const cssVar =
          containerId === "priceChartContainer" ? "--price-chart-h" : "--basis-chart-h";
        document.documentElement.style.setProperty(cssVar, `${finalHeight}px`);
        try {
          localStorage.setItem(storageKey, String(finalHeight));
        } catch {}
      }
    };

    handle.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      isDragging = true;
      startY = e.clientY;
      startHeight = container.clientHeight;
      pendingHeight = null;

      try {
        handle.setPointerCapture(e.pointerId);
      } catch {}

      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
    });

    handle.addEventListener("pointermove", onPointerMove);
    handle.addEventListener("pointerup", onPointerUp);
    handle.addEventListener("pointercancel", onPointerUp);
  }

  private setupChartResizers(): void {
    this.setupResizeHandle(
      "priceChartResizeHandle",
      "priceChartContainer",
      "analytics_price_chart_h",
      340,
      180,
      1200,
    );

    this.setupResizeHandle(
      "basisChartResizeHandle",
      "basisChartContainer",
      "analytics_basis_chart_h",
      220,
      120,
      800,
    );
  }

  // --- DATE & DAY-OF-WEEK FILTER ---

  private getLocalDateString(d: Date): string {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  private getDayStartTimestampSec(dateStr: string): number {
    const [y, m, d] = dateStr.split("-").map(Number);
    return Math.floor(new Date(y, m - 1, d, 0, 0, 0, 0).getTime() / 1000);
  }

  private getDayEndTimestampSec(dateStr: string): number {
    const [y, m, d] = dateStr.split("-").map(Number);
    return Math.floor(new Date(y, m - 1, d, 23, 59, 59, 999).getTime() / 1000);
  }

  public openDateFilterModal(): void {
    const modal = document.getElementById("dateFilterModal");
    if (!modal) return;

    const fromInput = document.getElementById("dateFilterFromInput") as HTMLInputElement | null;
    const toInput = document.getElementById("dateFilterToInput") as HTMLInputElement | null;
    const now = new Date();

    if (this.dateFilter.isActive && this.dateFilter.fromDate && this.dateFilter.toDate) {
      if (fromInput) fromInput.value = this.dateFilter.fromDate;
      if (toInput) toInput.value = this.dateFilter.toDate;
      this.modalSelectedDays = new Set(this.dateFilter.daysOfWeek);
      this.modalSelectedPreset = this.dateFilter.activePresetId || this.detectMatchingPreset();
    } else {
      if (fromInput && !fromInput.value) {
        const d30 = new Date(Date.now() - 30 * 86400000);
        fromInput.value = this.getLocalDateString(d30);
      }
      if (toInput && !toInput.value) {
        toInput.value = this.getLocalDateString(now);
      }
      // Default to weekends (Sat: 6, Sun: 0)
      this.modalSelectedDays = new Set([0, 6]);
      this.modalSelectedPreset = null;
    }

    this.updateModalDayPills();
    this.updateModalPresetUi();
    modal.classList.remove("hidden");
    modal.classList.add("flex");
  }

  public closeDateFilterModal(): void {
    const modal = document.getElementById("dateFilterModal");
    modal?.classList.add("hidden");
    modal?.classList.remove("flex");
  }

  private updateModalDayPills(): void {
    document.querySelectorAll(".dow-btn").forEach((btn) => {
      const d = parseInt((btn as HTMLElement).dataset.day || "", 10);
      if (this.modalSelectedDays.has(d)) {
        btn.className =
          "dow-btn py-1.5 rounded border border-terminal-accent/50 bg-terminal-accent text-terminal-bg text-[11px] font-bold text-center transition cursor-pointer";
      } else {
        btn.className =
          "dow-btn py-1.5 rounded border border-terminal-border bg-terminal-bg text-terminal-muted hover:text-white text-[11px] font-bold text-center transition cursor-pointer";
      }
    });
  }

  private handleDatePresetClick(preset: string): void {
    this.modalSelectedPreset = preset;
    const now = new Date();
    const todayStr = this.getLocalDateString(now);
    const fromInput = document.getElementById("dateFilterFromInput") as HTMLInputElement | null;
    const toInput = document.getElementById("dateFilterToInput") as HTMLInputElement | null;
    const day = now.getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat

    switch (preset) {
      // Row 1: Weekends (Sat & Sun)
      case "weekends-30d": {
        const d30 = new Date(now.getTime() - 30 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d30);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 6]);
        break;
      }
      case "weekends-21d": {
        const d21 = new Date(now.getTime() - 21 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d21);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 6]);
        break;
      }
      case "weekends-14d": {
        const d14 = new Date(now.getTime() - 14 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d14);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 6]);
        break;
      }
      case "weekends-last": {
        // Most recent Saturday & Sunday
        let satDate: Date;
        let sunDate: Date;
        if (day === 0) {
          // Sunday: yesterday (Sat) & today (Sun)
          sunDate = now;
          satDate = new Date(now.getTime() - 86400000);
        } else if (day === 6) {
          // Saturday: today (Sat) & tomorrow (Sun)
          satDate = now;
          sunDate = new Date(now.getTime() + 86400000);
        } else {
          // Weekday (1..5): preceding Sunday and Saturday
          const diffToSun = day;
          sunDate = new Date(now.getTime() - diffToSun * 86400000);
          satDate = new Date(now.getTime() - (diffToSun + 1) * 86400000);
        }
        if (fromInput) fromInput.value = this.getLocalDateString(satDate);
        if (toInput) toInput.value = this.getLocalDateString(sunDate);
        this.modalSelectedDays = new Set([0, 6]);
        break;
      }

      // Row 2: Weekdays (Mon–Fri)
      case "weekdays-30d": {
        const d30 = new Date(now.getTime() - 30 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d30);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([1, 2, 3, 4, 5]);
        break;
      }
      case "weekdays-21d": {
        const d21 = new Date(now.getTime() - 21 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d21);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([1, 2, 3, 4, 5]);
        break;
      }
      case "weekdays-14d": {
        const d14 = new Date(now.getTime() - 14 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d14);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([1, 2, 3, 4, 5]);
        break;
      }
      case "weekdays-last": {
        // Most recent completed or active business week (Mon..Fri)
        let fromDate: Date;
        let toDate: Date = now;
        if (day === 0) {
          // Sunday: preceding Mon..Fri (6 to 2 days ago)
          fromDate = new Date(now.getTime() - 6 * 86400000);
          toDate = new Date(now.getTime() - 2 * 86400000);
        } else if (day === 6) {
          // Saturday: preceding Mon..Fri (5 to 1 days ago)
          fromDate = new Date(now.getTime() - 5 * 86400000);
          toDate = new Date(now.getTime() - 1 * 86400000);
        } else if (day === 1) {
          // Monday: preceding full business week (7 to 3 days ago)
          fromDate = new Date(now.getTime() - 7 * 86400000);
          toDate = new Date(now.getTime() - 3 * 86400000);
        } else {
          // Tue..Fri: Monday of current week through today
          const diffToMon = day - 1;
          fromDate = new Date(now.getTime() - diffToMon * 86400000);
          toDate = now;
        }
        if (fromInput) fromInput.value = this.getLocalDateString(fromDate);
        if (toInput) toInput.value = this.getLocalDateString(toDate);
        this.modalSelectedDays = new Set([1, 2, 3, 4, 5]);
        break;
      }

      // Row 3: All Days
      case "all-30d": {
        const d30 = new Date(now.getTime() - 30 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d30);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
        break;
      }
      case "all-21d": {
        const d21 = new Date(now.getTime() - 21 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d21);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
        break;
      }
      case "all-14d": {
        const d14 = new Date(now.getTime() - 14 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d14);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
        break;
      }
      case "all-7d": {
        const d7 = new Date(now.getTime() - 7 * 86400000);
        if (fromInput) fromInput.value = this.getLocalDateString(d7);
        if (toInput) toInput.value = todayStr;
        this.modalSelectedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
        break;
      }
    }

    this.updateModalDayPills();
    this.updateModalPresetUi();
  }

  private detectMatchingPreset(): string | null {
    if (!this.dateFilter.isActive || !this.dateFilter.fromDate || !this.dateFilter.toDate) {
      return null;
    }
    const days = this.dateFilter.daysOfWeek;
    const isWeekends = days.size === 2 && days.has(0) && days.has(6);
    const isWeekdays = days.size === 5 && [1, 2, 3, 4, 5].every((d) => days.has(d));
    const isAll = days.size === 7;

    const from = this.dateFilter.fromDate;
    const to = this.dateFilter.toDate;
    const now = new Date();
    const todayStr = this.getLocalDateString(now);

    if (to === todayStr) {
      const fromTs = new Date(from).getTime();
      const toTs = new Date(to).getTime();
      const diffDays = Math.round((toTs - fromTs) / 86400000);

      if (isWeekends) {
        if (diffDays === 30) return "weekends-30d";
        if (diffDays === 21) return "weekends-21d";
        if (diffDays === 14) return "weekends-14d";
      } else if (isWeekdays) {
        if (diffDays === 30) return "weekdays-30d";
        if (diffDays === 21) return "weekdays-21d";
        if (diffDays === 14) return "weekdays-14d";
      } else if (isAll) {
        if (diffDays === 30) return "all-30d";
        if (diffDays === 21) return "all-21d";
        if (diffDays === 14) return "all-14d";
        if (diffDays === 7) return "all-7d";
      }
    }
    return null;
  }

  private updateModalPresetUi(): void {
    document.querySelectorAll(".date-preset-btn").forEach((btn) => {
      const el = btn as HTMLElement;
      const presetId = el.dataset.preset;
      const isSelected = presetId === this.modalSelectedPreset;

      const isWeekend = presetId?.startsWith("weekends");
      const isWeekday = presetId?.startsWith("weekdays");

      const titleEl = el.querySelector(".preset-title") as HTMLElement | null;
      const subEl = el.querySelector(".preset-sub") as HTMLElement | null;

      if (isSelected) {
        if (isWeekend) {
          el.className =
            "date-preset-btn date-preset-active px-2 py-1.5 rounded border-2 border-terminal-emerald bg-terminal-emerald/20 ring-1 ring-terminal-emerald text-center transition cursor-pointer select-none shadow-md";
          if (titleEl) titleEl.className = "preset-title text-white font-black text-xs";
          if (subEl) subEl.className = "preset-sub text-terminal-emerald font-bold text-[9px]";
        } else if (isWeekday) {
          el.className =
            "date-preset-btn date-preset-active px-2 py-1.5 rounded border-2 border-terminal-accent bg-terminal-accent/20 ring-1 ring-terminal-accent text-center transition cursor-pointer select-none shadow-md";
          if (titleEl) titleEl.className = "preset-title text-white font-black text-xs";
          if (subEl) subEl.className = "preset-sub text-terminal-accent font-bold text-[9px]";
        } else {
          el.className =
            "date-preset-btn date-preset-active px-2 py-1.5 rounded border-2 border-white/80 bg-white/20 ring-1 ring-white/60 text-center transition cursor-pointer select-none shadow-md";
          if (titleEl) titleEl.className = "preset-title text-white font-black text-xs";
          if (subEl) subEl.className = "preset-sub text-white font-bold text-[9px]";
        }
      } else {
        if (isWeekend) {
          el.className =
            "date-preset-btn px-2 py-1.5 rounded border border-terminal-border hover:border-terminal-emerald/60 bg-terminal-bg hover:bg-terminal-surface text-center transition cursor-pointer select-none";
          if (titleEl) titleEl.className = "preset-title text-terminal-emerald font-bold text-xs";
          if (subEl) subEl.className = "preset-sub text-[9px] text-terminal-muted";
        } else if (isWeekday) {
          el.className =
            "date-preset-btn px-2 py-1.5 rounded border border-terminal-border hover:border-terminal-accent/60 bg-terminal-bg hover:bg-terminal-surface text-center transition cursor-pointer select-none";
          if (titleEl) titleEl.className = "preset-title text-terminal-primary font-bold text-xs";
          if (subEl) subEl.className = "preset-sub text-[9px] text-terminal-muted";
        } else {
          el.className =
            "date-preset-btn px-2 py-1.5 rounded border border-terminal-border hover:border-terminal-muted text-center bg-terminal-bg hover:bg-terminal-surface transition cursor-pointer select-none";
          if (titleEl) titleEl.className = "preset-title text-white font-bold text-xs";
          if (subEl) subEl.className = "preset-sub text-[9px] text-terminal-muted";
        }
      }
    });
  }

  private updateDateFilterUI(): void {
    const banner = document.getElementById("activeFilterBanner");
    const summaryEl = document.getElementById("filterSummaryText");
    const countEl = document.getElementById("filterStatsCount");
    const activeDot = document.getElementById("dateFilterActiveDot");
    const btn = document.getElementById("openDateFilterBtn");

    if (this.dateFilter.isActive) {
      if (banner) {
        banner.classList.remove("hidden");
        banner.classList.add("flex");
      }
      if (activeDot) activeDot.classList.remove("hidden");
      if (btn) {
        btn.className =
          "h-[26px] inline-flex items-center gap-1.5 px-2.5 rounded border border-terminal-accent bg-terminal-accent/15 text-terminal-accent font-bold transition cursor-pointer text-[11px] font-mono select-none shrink-0";
      }

      let daysLabel = "Custom Days";
      const isWeekends =
        this.dateFilter.daysOfWeek.size === 2 &&
        this.dateFilter.daysOfWeek.has(0) &&
        this.dateFilter.daysOfWeek.has(6);
      const isWeekdays =
        this.dateFilter.daysOfWeek.size === 5 &&
        [1, 2, 3, 4, 5].every((d) => this.dateFilter.daysOfWeek.has(d));
      const isAll = this.dateFilter.daysOfWeek.size === 7;

      if (isWeekends) daysLabel = "Weekends (Sat, Sun)";
      else if (isWeekdays) daysLabel = "Weekdays (Mon–Fri)";
      else if (isAll) daysLabel = "All Days";
      else {
        const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        daysLabel = Array.from(this.dateFilter.daysOfWeek)
          .toSorted((a, b) => a - b)
          .map((d) => names[d])
          .join(", ");
      }

      if (summaryEl) {
        summaryEl.textContent = `${daysLabel} · ${this.dateFilter.fromDate} .. ${this.dateFilter.toDate}`;
      }
      if (countEl) {
        const stepLabel = this.dateFilter.resolution ? ` · ${this.dateFilter.resolution} step` : "";
        countEl.textContent = `(${this.activePoints.length} points${stepLabel})`;
      }
    } else {
      if (banner) {
        banner.classList.add("hidden");
        banner.classList.remove("flex");
      }
      if (activeDot) activeDot.classList.add("hidden");
      if (btn) {
        btn.className =
          "h-[26px] inline-flex items-center gap-1.5 px-2.5 rounded border border-terminal-border bg-terminal-bg hover:border-terminal-muted text-terminal-muted hover:text-white transition cursor-pointer text-[11px] font-mono select-none shrink-0";
      }
    }
  }

  public async applyDateFilter(config: DateFilterConfig): Promise<void> {
    const pair = this.pairs.find((p) => p.symbol === this.activeSymbol);
    if (!pair) return;

    if (!config.fromDate || !config.toDate) return;
    const fromSec = this.getDayStartTimestampSec(config.fromDate);
    const toSec = this.getDayEndTimestampSec(config.toDate);
    if (toSec <= fromSec) {
      alert("End date must be greater than or equal to Start date.");
      return;
    }

    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }

    this.setLoading(true);
    const reqId = ++this.currentRequestId;
    const currentSymbol = pair.symbol;

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const { intervals, totalActiveDays } = computeDateFilterIntervals(
        config.fromDate,
        config.toDate,
        config.daysOfWeek,
        nowSec,
      );

      if (totalActiveDays === 0 || intervals.length === 0) {
        alert("No historical days match the selected date and day-of-week filter.");
        return;
      }

      // Compute optimal resolution and step strictly based on how many active days we parse
      const { resolution, stepSec } = chooseDateFilterResolution(totalActiveDays);

      // Split into parallel chunks respecting the exchange limit (max 400 candles per query)
      const chunks = splitIntervalsIntoApiChunks(intervals, stepSec, 400);

      const chunkResults = await Promise.all(
        chunks.map(async (chunk) => {
          try {
            const [rh, core] = await Promise.all([
              fetchRawCandles(
                CONFIG.RH_API_URL,
                pair.rhMarketId,
                resolution,
                chunk.startSec,
                chunk.endSec,
                chunk.countBack,
              ),
              fetchRawCandles(
                CONFIG.CORE_API_URL,
                pair.coreMarketId,
                resolution,
                chunk.startSec,
                chunk.endSec,
                chunk.countBack,
              ),
            ]);
            return { rh, core };
          } catch (err) {
            console.warn(
              `[Analytics] Chunk fetch failed (${chunk.startSec}..${chunk.endSec}):`,
              err,
            );
            return { rh: [] as RawCandle[], core: [] as RawCandle[] };
          }
        }),
      );

      if (reqId !== this.currentRequestId || this.activeSymbol !== currentSymbol) {
        return;
      }

      const rawRh: RawCandle[] = [];
      const rawCore: RawCandle[] = [];
      for (const res of chunkResults) {
        rawRh.push(...res.rh);
        rawCore.push(...res.core);
      }

      const uniqueRh = dedupeAndSortCandles(rawRh);
      const uniqueCore = dedupeAndSortCandles(rawCore);

      const allPoints = alignCandlesToBasisPoints(uniqueRh, uniqueCore);

      // Filter points: only include timestamps in range and matching selected days of week
      const filtered = allPoints.filter((pt) => {
        if (pt.timeSec < fromSec || pt.timeSec > toSec) return false;
        const d = new Date(pt.timestampMs);
        const dow = d.getDay(); // 0 = Sun, 6 = Sat
        return config.daysOfWeek.has(dow);
      });

      if (filtered.length === 0) {
        alert("No historical candles found matching the selected date and day-of-week filter.");
        return;
      }

      const stats = calculateQuantStats(filtered, pair.hedgeSideConfig.isRhLong);
      const bands = calculateRollingBands(filtered, 20);

      this.dateFilter = { ...config, isActive: true, resolution };
      this.activePoints = filtered;
      this.currentStats = stats;
      this.sortedBasisValues = stats?.sortedBasisValues || [];
      this.lastLegendTimeSec = null;
      this.lastLegendRhPrice = null;
      this.lastLegendCorePrice = null;
      this.lastLegendBasisUsd = null;

      if (this.chartContext) {
        this.chartContext.setData(filtered, bands, true, undefined, pair.hedgeSideConfig.isRhLong);
      }

      this.updateQuantGauges(stats);
      this.renderHeatmap();
      this.updateTopMarketStats(this.pairs.find((p) => p.symbol === this.activeSymbol) || pair);
      this.updateLegend(filtered[filtered.length - 1] || null);
      this.clearActiveTimeframeButtons();
      this.updateDateFilterUI();
      this.closeDateFilterModal();
    } catch (err) {
      if (reqId === this.currentRequestId) {
        console.error("Failed to apply date filter:", err);
      }
    } finally {
      if (reqId === this.currentRequestId) {
        this.setLoading(false);
      }
    }
  }

  public clearDateFilter(): void {
    this.dateFilter.isActive = false;
    this.updateDateFilterUI();
    this.setTimeframe(this.activeTimeframe);
  }

  private closeTickerModal(): void {
    const modal = document.getElementById("tickerModal");
    modal?.classList.add("hidden");
    modal?.classList.remove("flex");
  }

  private openTickerModal(): void {
    const modal = document.getElementById("tickerModal");
    const input = document.getElementById("tickerSearchInput") as HTMLInputElement | null;
    const listEl = document.getElementById("tickerDropdownList");
    modal?.classList.remove("hidden");
    modal?.classList.add("flex");
    input?.focus();
    input?.select();
    this.focusedModalRowIndex = 0;
    if (listEl) {
      listEl.scrollTop = 0;
    }
    if (this.isTickerListDirty) {
      this.renderRecents();
      this.renderTickerSelector();
    } else {
      this.highlightFocusedRow(true);
    }
  }

  private setupEventListeners(): void {
    // Browser back/forward navigation support for /analytics/:ticker
    window.addEventListener("popstate", this.onPopState);

    // Font selector
    initFontSelector({
      onFontChange: (_font, stack) => {
        if (this.chartContext) {
          this.chartContext.priceChart.applyOptions({ layout: { fontFamily: stack } });
          this.chartContext.basisChart.applyOptions({ layout: { fontFamily: stack } });
        }
      },
    });

    // Ticker select button
    document.getElementById("tickerSelectBtn")?.addEventListener("click", () => {
      this.openTickerModal();
    });

    // Modal close buttons
    document.getElementById("closeTickerModalBtn")?.addEventListener("click", () => {
      this.closeTickerModal();
    });

    document.getElementById("tickerModalBackdrop")?.addEventListener("click", () => {
      this.closeTickerModal();
    });

    // Delegated event listeners for ticker dropdown rows
    const tickerListEl = document.getElementById("tickerDropdownList");
    tickerListEl?.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const row = target.closest(".ticker-modal-row") as HTMLElement | null;
      if (!row) return;
      const symbol = row.dataset.symbol;
      if (!symbol) return;

      if (target.classList.contains("fav-star-btn")) {
        e.preventDefault();
        this.toggleFavorite(symbol, e);
        return;
      }

      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }

      e.preventDefault();
      this.closeTickerModal();
      this.selectSymbol(symbol);
    });

    tickerListEl?.addEventListener("mouseover", (e) => {
      const target = e.target as HTMLElement;
      const row = target.closest(".ticker-modal-row") as HTMLElement | null;
      if (!row) return;
      const idx = parseInt(row.dataset.index || "", 10);
      if (!isNaN(idx) && idx !== this.focusedModalRowIndex) {
        this.focusedModalRowIndex = idx;
        this.highlightFocusedRow(false);
      }
    });

    // Delegated event listeners for recent chips
    const recentsListEl = document.getElementById("recentsList");
    recentsListEl?.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      const chip = target.closest(".recent-chip") as HTMLElement | null;
      if (!chip) return;
      const sym = chip.dataset.symbol;
      if (!sym) return;

      if (target.classList.contains("chip-remove-btn")) {
        e.preventDefault();
        this.removeFromRecents(sym, e);
        return;
      }

      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }

      e.preventDefault();
      this.closeTickerModal();
      this.selectSymbol(sym);
    });

    // Search input in modal
    const searchInput = document.getElementById("tickerSearchInput") as HTMLInputElement | null;
    const clearBtn = document.getElementById("clearSearchBtn");

    searchInput?.addEventListener("input", (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value.trim();
      if (clearBtn) {
        if (this.searchQuery) {
          clearBtn.classList.remove("hidden");
        } else {
          clearBtn.classList.add("hidden");
        }
      }
      this.focusedModalRowIndex = 0;
      this.renderTickerSelector();
    });

    clearBtn?.addEventListener("click", () => {
      if (searchInput) searchInput.value = "";
      this.searchQuery = "";
      clearBtn.classList.add("hidden");
      this.focusedModalRowIndex = 0;
      this.renderTickerSelector();
      searchInput?.focus();
    });

    // Modal category tabs (Populated dynamically from shared MARKET_CATEGORIES_WITH_FAVORITES)
    this.initCategoryTabs();

    // Keyboard navigation in search input
    searchInput?.addEventListener("keydown", (e) => {
      const filtered = this.getFilteredPairs();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (filtered.length > 0) {
          this.focusedModalRowIndex = (this.focusedModalRowIndex + 1) % filtered.length;
          this.highlightFocusedRow(true);
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (filtered.length > 0) {
          this.focusedModalRowIndex =
            (this.focusedModalRowIndex - 1 + filtered.length) % filtered.length;
          this.highlightFocusedRow(true);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (filtered[this.focusedModalRowIndex]) {
          const sym = filtered[this.focusedModalRowIndex].symbol;
          this.closeTickerModal();
          this.selectSymbol(sym);
        }
      } else if (e.key === "Escape") {
        this.closeTickerModal();
      }
    });

    // Timeframe buttons
    document.querySelectorAll(".tf-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tf = (btn as HTMLElement).dataset.tf as TimeframeId;
        if (tf && TIMEFRAMES[tf]) {
          this.setTimeframe(tf);
        }
      });
    });

    // Refresh button
    document.getElementById("refreshBtn")?.addEventListener("click", () => {
      void this.refreshTopStats();
      this.loadData();
    });

    // Column header sort buttons
    document.querySelectorAll(".sort-col-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sort = (btn as HTMLElement).dataset.sort as SortField;
        if (sort) {
          this.setSort(sort);
        }
      });
    });

    // Modal sort dropdown toggle
    const sortMenuBtn = document.getElementById("modalSortMenuBtn");
    const sortDropdown = document.getElementById("modalSortDropdown");

    sortMenuBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      sortDropdown?.classList.toggle("hidden");
    });

    // Modal sort options
    document.querySelectorAll(".sort-option").forEach((opt) => {
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        const sort = (opt as HTMLElement).dataset.sort as SortField;
        if (sort) {
          this.setSort(sort);
          sortDropdown?.classList.add("hidden");
        }
      });
    });

    // Close sort dropdown when clicking outside
    document.addEventListener("click", this.onDocumentClick);

    // Venue switcher toggle buttons (Modal)
    document.getElementById("venueBtnRh")?.addEventListener("click", () => {
      this.setVenue("rh");
    });
    document.getElementById("venueBtnCore")?.addEventListener("click", () => {
      this.setVenue("core");
    });

    // Venue switcher toggle buttons (Top Strip)
    document.getElementById("topVenueBtnRh")?.addEventListener("click", () => {
      this.setVenue("rh");
    });
    document.getElementById("topVenueBtnCore")?.addEventListener("click", () => {
      this.setVenue("core");
    });

    // Dispersion bands toggle button
    document.getElementById("toggleBandsBtn")?.addEventListener("click", () => {
      this.toggleBands();
    });

    // Date & Day-of-Week filter controls
    document.getElementById("openDateFilterBtn")?.addEventListener("click", () => {
      this.openDateFilterModal();
    });
    document.getElementById("closeDateFilterModalBtn")?.addEventListener("click", () => {
      this.closeDateFilterModal();
    });
    document.getElementById("cancelDateFilterModalBtn")?.addEventListener("click", () => {
      this.closeDateFilterModal();
    });
    document.getElementById("dateFilterModalBackdrop")?.addEventListener("click", () => {
      this.closeDateFilterModal();
    });
    document.getElementById("clearFilterBtn")?.addEventListener("click", () => {
      this.clearDateFilter();
    });
    document.getElementById("resetDateFilterModalBtn")?.addEventListener("click", () => {
      this.modalSelectedPreset = null;
      this.updateModalPresetUi();
      this.clearDateFilter();
      this.closeDateFilterModal();
    });

    document.getElementById("applyDateFilterModalBtn")?.addEventListener("click", () => {
      const fromInput = document.getElementById("dateFilterFromInput") as HTMLInputElement | null;
      const toInput = document.getElementById("dateFilterToInput") as HTMLInputElement | null;
      const fromDate = fromInput?.value || "";
      const toDate = toInput?.value || "";

      if (!fromDate || !toDate) {
        alert("Please select both From and To dates.");
        return;
      }

      if (this.modalSelectedDays.size === 0) {
        alert("Please select at least one day of the week.");
        return;
      }

      this.applyDateFilter({
        isActive: true,
        fromDate,
        toDate,
        daysOfWeek: new Set(this.modalSelectedDays),
        activePresetId: this.modalSelectedPreset || undefined,
      });
    });

    // Reset preset highlight when user manually modifies dates
    const onDateInputChange = () => {
      this.modalSelectedPreset = null;
      this.updateModalPresetUi();
    };
    document.getElementById("dateFilterFromInput")?.addEventListener("input", onDateInputChange);
    document.getElementById("dateFilterToInput")?.addEventListener("input", onDateInputChange);

    // Date presets
    document.querySelectorAll(".date-preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = (btn as HTMLElement).dataset.preset;
        if (preset) {
          this.handleDatePresetClick(preset);
        }
      });
    });

    // Day of week quick filters
    document.getElementById("dayFilterQuickAll")?.addEventListener("click", () => {
      this.modalSelectedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
      this.modalSelectedPreset = null;
      this.updateModalDayPills();
      this.updateModalPresetUi();
    });
    document.getElementById("dayFilterQuickWeekends")?.addEventListener("click", () => {
      this.modalSelectedDays = new Set([0, 6]);
      this.modalSelectedPreset = null;
      this.updateModalDayPills();
      this.updateModalPresetUi();
    });
    document.getElementById("dayFilterQuickWeekdays")?.addEventListener("click", () => {
      this.modalSelectedDays = new Set([1, 2, 3, 4, 5]);
      this.modalSelectedPreset = null;
      this.updateModalDayPills();
      this.updateModalPresetUi();
    });

    // Individual day pills
    document.querySelectorAll(".dow-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = parseInt((btn as HTMLElement).dataset.day || "", 10);
        if (!isNaN(d)) {
          if (this.modalSelectedDays.has(d)) {
            if (this.modalSelectedDays.size > 1) {
              this.modalSelectedDays.delete(d);
            }
          } else {
            this.modalSelectedDays.add(d);
          }
          this.modalSelectedPreset = null;
          this.updateModalDayPills();
          this.updateModalPresetUi();
        }
      });
    });

    // Global hotkey '/' to search ticker, Escape to close
    document.addEventListener("keydown", this.onDocumentKeyDown);
    window.addEventListener("beforeunload", this.onBeforeUnload);

    // Tab visibility & bfcache restoration
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("pageshow", this.onPageShow);

    for (const event of L3_ACTIVITY_EVENTS) {
      window.addEventListener(event, this.onUserActivity, { passive: true });
    }
  }

  public destroy(): void {
    window.removeEventListener("popstate", this.onPopState);
    document.removeEventListener("click", this.onDocumentClick);
    document.removeEventListener("keydown", this.onDocumentKeyDown);
    window.removeEventListener("beforeunload", this.onBeforeUnload);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("pageshow", this.onPageShow);
    for (const event of L3_ACTIVITY_EVENTS) {
      window.removeEventListener(event, this.onUserActivity);
    }

    if (this.realtimeThrottleTimer !== null) {
      clearTimeout(this.realtimeThrottleTimer);
      this.realtimeThrottleTimer = null;
    }
    this.l3Poller?.stop();
    this.l3Poller = null;
    if (this.wsManager) {
      this.wsManager.disconnectAll();
      this.wsManager = null;
    }
    if (this.fundingIntervalId) {
      clearInterval(this.fundingIntervalId);
      this.fundingIntervalId = null;
    }
    if (this.topStatsRefreshIntervalId) {
      clearInterval(this.topStatsRefreshIntervalId);
      this.topStatsRefreshIntervalId = null;
    }
    if (this.rangeDebounceTimer) {
      clearTimeout(this.rangeDebounceTimer);
      this.rangeDebounceTimer = null;
    }
    if (this.orderBookRafId !== null) {
      cancelAnimationFrame(this.orderBookRafId);
      this.orderBookRafId = null;
    }
    if (this.orderBookUI) {
      this.orderBookUI.destroy();
      this.orderBookUI = null;
    }
    if (this.chartContext) {
      this.chartContext.destroy();
      this.chartContext = null;
    }
  }
}
