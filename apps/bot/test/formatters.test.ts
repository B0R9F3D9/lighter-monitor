import { describe, expect, it } from "bun:test";
import {
  formatPositionsFooter,
  formatPositionsReport,
  formatPositionsSummary,
  formatUsd,
} from "../src/bot/formatters";
import { PositionRiskAnalysis } from "../src/types";

describe("formatPositionsReport", () => {
  it("should format empty positions correctly with network badge", () => {
    const text = formatPositionsReport("rh", 31704, "Основной", 100.5, []);
    expect(text).toContain("#31704 (Основной)");
    expect(text).toContain("[RH]");
    expect(text).toContain("$100.50");
    expect(text).toContain("Нет открытых позиций");
  });

  it("should format active positions with status badges and without mId", () => {
    const pos: PositionRiskAnalysis = {
      marketId: 40,
      symbol: "XAU",
      isLong: true,
      size: 3.1,
      posValue: 13229.064,
      entryPrice: 4282.65,
      markPrice: 4267.44,
      liqPrice: 4168.39,
      unrealizedPnl: -47.16,
      distancePercent: 0.8,
      tier: "CRITICAL_2",
    };

    const text = formatPositionsReport("mainnet", 749329, null, 51.32, [pos], 1.5);
    expect(text).toContain("#749329");
    expect(text).toContain("[Mainnet]");
    expect(text).toContain("🟢 LONG <b>XAU</b> • <b>3.1</b>");
    expect(text).not.toContain("mId");
    expect(text).toContain("Вход: $4,282.65 ➔ Марк: $4,267.44");
    expect(text).toContain("Ликвидация: $4,168.39 (🛡0.80%)");
    expect(text).not.toContain("[КРИТИЧНО]");
    expect(text).not.toContain("[ОПАСНО]");
    expect(text).toContain("📉 -$47.16");
  });

  it("omits the zero margin split for an account with no positions", () => {
    const text = formatPositionsReport("rh", 31886, null, 100.5, [], 1.5, {
      equity: 100.5,
      margin: 100.5,
      freeCollateral: 100.5,
      allocatedMargin: 0,
      unrealizedPnl: 0,
    });

    expect(text).toContain("Equity: $100.50");
    expect(text).toContain("Баланс: $100.50");
    expect(text).not.toContain("в марже");
  });

  it("shows equity and split free/allocated margin when balance is provided", () => {
    const pos: PositionRiskAnalysis = {
      marketId: 1,
      symbol: "BTC",
      isLong: true,
      size: 0.153,
      posValue: 7319.2293,
      entryPrice: 47743.1,
      markPrice: 47842.0,
      liqPrice: 39962.87,
      unrealizedPnl: 14.53508,
      distancePercent: 16.5,
      tier: "SAFE",
    };

    const text = formatPositionsReport("rh", 31886, null, 2.228, [pos], 1.5, {
      equity: 1280.510021,
      margin: 1265.974942,
      freeCollateral: 2.228058,
      allocatedMargin: 1263.746884,
      unrealizedPnl: 14.53508,
    });

    expect(text).toContain("Equity: $1280.51");
    expect(text).toContain("Баланс: $1265.97");
    expect(text).toContain("свободно $2.23");
    expect(text).toContain("в марже $1263.75");
  });
});

describe("formatPositionsFooter", () => {
  it("does not claim everything is updated when one account came from cache", () => {
    const footer = formatPositionsFooter({
      freshCount: 1,
      cachedCount: 1,
      oldestCachedAt: 1797168000, // 2026-12-13 14:40:00 UTC
      nowSec: 1797168840,
    });

    expect(footer).toContain("Частично обновлено: 1 из кэша");
    expect(footer).toContain("самый старый");
    expect(footer).toContain("UTC");
    expect(footer).not.toContain("Обновлено:");
  });

  it("does not claim everything is updated when a tracked account is unavailable", () => {
    const footer = formatPositionsFooter({
      freshCount: 1,
      cachedCount: 0,
      failedCount: 1,
      nowSec: 1797168840,
    });
    expect(footer).toContain("Частично обновлено: 1 недоступно");
    expect(footer).not.toContain("Обновлено:");
  });

  it("does not invent a cache timestamp when nothing is available", () => {
    const footer = formatPositionsFooter({
      freshCount: 0,
      cachedCount: 0,
      failedCount: 2,
      nowSec: 1797168840,
    });
    expect(footer).toContain("Нет доступных данных");
    expect(footer).not.toContain("Кэш от:");
  });

  it("uses the updated footer only when all cards are fresh", () => {
    const footer = formatPositionsFooter({
      freshCount: 2,
      cachedCount: 0,
      nowSec: 1797168840,
    });
    expect(footer).toContain("Обновлено:");
    expect(footer).not.toContain("Частично обновлено");
  });
});

describe("formatUsd", () => {
  it("puts the minus before the dollar sign and normalizes negative zero", () => {
    expect(formatUsd(-0.01)).toBe("-$0.01");
    expect(formatUsd(-0.0001)).toBe("$0.00");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(100.5)).toBe("$100.50");
  });
});

describe("formatPositionsSummary", () => {
  it("is hidden when no account produced data", () => {
    expect(
      formatPositionsSummary({
        accountCount: 0,
        positionCount: 0,
        equity: 0,
        margin: 0,
        freeCollateral: 0,
        allocatedMargin: 0,
        unrealizedPnl: 0,
      }),
    ).toBe("");
  });

  it("omits the zero margin split when there are no positions", () => {
    const text = formatPositionsSummary({
      accountCount: 2,
      positionCount: 0,
      equity: 100.5,
      margin: 100.5,
      freeCollateral: 100.5,
      allocatedMargin: 0,
      unrealizedPnl: 0,
    });
    expect(text).toContain("Equity: <b>$100.50</b>");
    expect(text).toContain("Баланс: <b>$100.50</b>");
    expect(text).not.toContain("в марже");
  });
});
