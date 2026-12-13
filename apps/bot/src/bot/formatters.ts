import { InlineKeyboard } from "grammy";
import {
  AccountBalanceSummary,
  PositionRiskAnalysis,
  LighterNetwork,
  PriceStepAlertParams,
  SpreadAlertParams,
  SpreadTargetRow,
  SPREAD_DIRECTIONS,
  SPREAD_UNITS,
} from "../types";
import { CONFIG } from "../config";
import {
  formatSmartPrice,
  formatPriceFine,
  computeSpreadBasis,
  formatCompactUsd,
  formatCompactSize,
} from "../lighter/math";

function formatUtcClock(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString("ru-RU", {
    timeZone: "UTC",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Formats USD without producing "$-0.00" or a negative zero. */
export function formatUsd(value: number): string {
  const normalized = Math.abs(value) < 0.005 ? 0 : value;
  const sign = normalized < 0 ? "-" : "";
  return `${sign}$${Math.abs(normalized).toFixed(2)}`;
}

/**
 * Builds the footer for the /positions summary. A mixed fresh/cache result is
 * explicitly called out instead of pretending the whole report is fresh.
 */
export function formatPositionsFooter(params: {
  freshCount: number;
  cachedCount: number;
  failedCount?: number;
  oldestCachedAt?: number;
  nowSec: number;
  isRateLimited?: boolean;
}): string {
  const {
    freshCount,
    cachedCount,
    failedCount = 0,
    oldestCachedAt = 0,
    nowSec,
    isRateLimited,
  } = params;

  let footer = "";
  if (freshCount > 0 && cachedCount === 0 && failedCount === 0) {
    footer = `\n\n🕒 <i>Обновлено: ${formatUtcClock(nowSec)} UTC</i>`;
  } else if (freshCount > 0) {
    const parts: string[] = [];
    if (cachedCount > 0) {
      const cacheTime =
        oldestCachedAt > 0 ? ` (самый старый ${formatUtcClock(oldestCachedAt)} UTC)` : "";
      parts.push(`${cachedCount} из кэша${cacheTime}`);
    }
    if (failedCount > 0) parts.push(`${failedCount} недоступно`);
    footer = `\n\n🕒 <i>Частично обновлено: ${parts.join(", ")}</i>`;
  } else if (cachedCount > 0) {
    footer =
      oldestCachedAt > 0
        ? `\n\n🕒 <i>Кэш от: ${formatUtcClock(oldestCachedAt)} UTC</i>`
        : `\n\n🕒 <i>Кэш (время неизвестно)</i>`;
    if (failedCount > 0) footer += `\n⚠️ <i>${failedCount} акк. недоступно</i>`;
  } else {
    footer = `\n\n⚠️ <i>Нет доступных данных по аккаунтам</i>`;
  }

  if (isRateLimited) {
    footer += `\n⚠️ <i>Биржа временно перегружена запросами. Показаны последние сохраненные данные.</i>`;
  }
  return footer;
}

/**
 * Formats the aggregate "ИТОГО" block. Returns an empty string when no
 * account produced any data, so an outage never renders Equity: $0.00.
 */
export function formatPositionsSummary(params: {
  accountCount: number;
  positionCount: number;
  equity: number;
  margin: number;
  freeCollateral: number;
  allocatedMargin: number;
  unrealizedPnl: number;
}): string {
  if (params.accountCount <= 0) return "";

  const pnlSign = params.unrealizedPnl >= 0 ? "📈 +" : "📉 -";
  const pnl = `${pnlSign}$${Math.abs(params.unrealizedPnl).toFixed(2)}`;
  const showMarginSplit = params.positionCount > 0 || params.allocatedMargin > 0.005;
  const balanceLine = showMarginSplit
    ? `• Баланс: <b>${formatUsd(params.margin)}</b> (свободно ${formatUsd(params.freeCollateral)} / в марже ${formatUsd(params.allocatedMargin)})`
    : `• Баланс: <b>${formatUsd(params.margin)}</b>`;

  return (
    `📊 <b>ИТОГО:</b>\n` +
    `• Equity: <b>${formatUsd(params.equity)}</b>\n` +
    `• UnPnL: <b>${pnl}</b>\n` +
    balanceLine
  );
}

export function formatPositionsReport(
  network: LighterNetwork,
  accountIndex: number,
  alias: string | null,
  collateral: number,
  positions: PositionRiskAnalysis[],
  _userThreshold: number = 1.5,
  balance?: AccountBalanceSummary,
): string {
  const badge = CONFIG.NETWORKS[network]?.badge || `[${network.toUpperCase()}]`;
  const title = alias ? `<b>#${accountIndex} (${alias})</b>` : `<b>#${accountIndex}</b>`;

  let text: string;
  if (balance) {
    text = `💼 ${title} <code>${badge}</code> • <b>Equity: ${formatUsd(balance.equity)}</b>\n`;
    const showMarginSplit = positions.length > 0 || balance.allocatedMargin > 0.005;
    text += showMarginSplit
      ? `• Баланс: ${formatUsd(balance.margin)} (свободно ${formatUsd(balance.freeCollateral)} / в марже ${formatUsd(balance.allocatedMargin)})\n\n`
      : `• Баланс: ${formatUsd(balance.margin)}\n\n`;
  } else {
    // Backward-compatible path for callers/tests that only know collateral.
    text = `💼 ${title} <code>${badge}</code> • <b>${formatUsd(collateral)}</b>\n\n`;
  }

  if (positions.length === 0) {
    text += `<i>Нет открытых позиций</i>\n`;
    return text;
  }

  for (const pos of positions) {
    const sideBadge = pos.isLong ? "🟢 LONG" : "🔴 SHORT";
    text += `${sideBadge} <b>${pos.symbol}</b> • <b>${pos.size}</b>\n`;
    text += `• Вход: $${formatSmartPrice(pos.entryPrice)} ➔ Марк: $${formatSmartPrice(pos.markPrice)}\n`;
    const pnlSign = pos.unrealizedPnl >= 0 ? "📈 +" : "📉 -";
    const pnlFormatted = `${pnlSign}$${Math.abs(pos.unrealizedPnl).toFixed(2)}`;
    text += `• UnPnL: <b>${pnlFormatted}</b>\n`;

    if (pos.liqPrice > 0 && pos.distancePercent !== null) {
      text += `• Ликвидация: $${formatSmartPrice(pos.liqPrice)} (🛡${pos.distancePercent.toFixed(2)}%)\n`;
    } else {
      text += `• Ликвидация: <i>нет риска</i> 🛡\n`;
    }
    text += `\n`;
  }
  return text;
}

export function formatPriceStepAlert(params: PriceStepAlertParams): string {
  const badge = CONFIG.NETWORKS[params.network]?.badge || `[${params.network.toUpperCase()}]`;
  const accTitle = params.alias
    ? `<b>#${params.accountIndex} (${params.alias})</b>`
    : `<b>#${params.accountIndex}</b>`;
  const sideBadge = params.isLong ? "🟢 LONG" : "🔴 SHORT";

  // Стрелка и знак шага
  const stepArrow = params.priceDeltaPercent > 0 ? "↗️ +" : "↘️ ";

  // Общее отклонение от входа
  const totalMovePercent =
    params.entryPrice > 0
      ? ((params.currentPrice - params.entryPrice) / params.entryPrice) * 100
      : 0;
  const totalSign = totalMovePercent > 0 ? "+" : "";

  // Форматирование PnL
  const pnlSign = params.unrealizedPnl >= 0 ? "📈 +" : "📉 -";
  const pnlFormatted = `${pnlSign}$${Math.abs(params.unrealizedPnl).toFixed(2)}`;

  // Блок ликвидации
  let liqSection = `• Ликвидация: <i>нет риска</i> 🛡`;
  if (params.liqPrice > 0 && params.distancePercent !== null) {
    liqSection = `• Ликвидация: <b>$${formatSmartPrice(params.liqPrice)}</b> (до неё <b>${params.distancePercent.toFixed(2)}%</b>)`;
  }

  return (
    `⚡️ <b>${params.symbol} ${badge} — $${formatSmartPrice(params.currentPrice)}</b>\n` +
    `💼 ${accTitle} • ${sideBadge}\n\n` +
    `• Импульс: <b>${stepArrow}${params.priceDeltaPercent.toFixed(2)}%</b> (с $${formatSmartPrice(params.baselinePrice)})\n` +
    `• Позиция: <b>${pnlFormatted}</b> (${totalSign}${totalMovePercent.toFixed(2)}% от $${formatSmartPrice(params.entryPrice)})\n` +
    `${liqSection}`
  );
}

// ==========================================
// ФОРМАТТЕРЫ ТАРГЕТОВ СПРЕДА RH vs CORE
// ==========================================

export function formatTicksWord(val: number): string {
  const mod10 = val % 10;
  const mod100 = val % 100;
  if (mod100 >= 11 && mod100 <= 19) return "тиков";
  if (mod10 === 1) return "тик";
  if (mod10 >= 2 && mod10 <= 4) return "тика";
  return "тиков";
}

export function formatSpreadAlert(params: SpreadAlertParams): string {
  const dirArrow =
    params.direction === SPREAD_DIRECTIONS.RH_CHEAPER ? "RH &lt; Core" : "RH &gt; Core";
  const dirIcon = params.direction === SPREAD_DIRECTIONS.RH_CHEAPER ? "🟢" : "🔵";

  const targetStr =
    params.unit === SPREAD_UNITS.BPS
      ? `${params.targetDelta.toFixed(1)} bps`
      : `$${params.targetDelta.toFixed(3)}`;

  let lines = `🎯 <b>${params.symbol} • Таргет достигнут!</b>\n\n`;
  lines += `${dirIcon} <b>Условие:</b> ${dirArrow} на ≥${targetStr}\n`;

  if (params.orderBook) {
    const ob = params.orderBook;
    const bpsSign = ob.execBps >= 0 ? "+" : "";
    const usdSign = ob.execUsd >= 0 ? "+" : "-";

    const rhUsd = ob.rhPrice * ob.rhSize;
    const coreUsd = ob.corePrice * ob.coreSize;

    lines += `📊 <b>Исполняемый спред стакана:</b> <code>${bpsSign}${ob.execBps.toFixed(2)} bps</code> (<code>${usdSign}$${Math.abs(ob.execUsd).toFixed(3)}</code>)\n`;
    lines += `• 🟠 RH ${ob.rhType}: $${formatPriceFine(ob.rhPrice)} (объём: ${formatCompactSize(ob.rhSize)} ${params.symbol} / ${formatCompactUsd(rhUsd)})\n`;
    lines += `• ⚡️ Core ${ob.coreType}: $${formatPriceFine(ob.corePrice)} (объём: ${formatCompactSize(ob.coreSize)} ${params.symbol} / ${formatCompactUsd(coreUsd)})`;
  } else {
    const basisSign = params.basisSigned >= 0 ? "+" : "-";
    const bpsSign = params.basisBps >= 0 ? "+" : "";
    lines += `📊 <b>Базис:</b> <b>${basisSign}$${Math.abs(params.basisSigned).toFixed(3)}</b> (<code>${bpsSign}${params.basisBps.toFixed(2)} bps</code>)\n`;
    lines += `• 🟠 RH: $${formatPriceFine(params.rhPrice)}\n`;
    lines += `• ⚡️ Core: $${formatPriceFine(params.corePrice)}`;
  }

  const ticks = params.confirmedTicks || params.minTicks;
  if (ticks) {
    if (ticks === 1) {
      lines += `\n\n⏱ <i>Моментальный алерт (1 тик, крон 1 раз/мин)</i>`;
    } else {
      lines += `\n\n⏱ <i>Подтверждено: ${ticks} ${formatTicksWord(ticks)} подряд (крон 1 раз/мин)</i>`;
    }
  }

  return lines;
}

export function getSpreadAlertKeyboard(targetId: number | string, symbol: string): InlineKeyboard {
  return new InlineKeyboard()
    .text("🔕 1ч", `sp_sym_mute:${symbol}:3600`)
    .text("🔕 4ч", `sp_sym_mute:${symbol}:14400`)
    .row()
    .text("🔕 24ч", `sp_sym_mute:${symbol}:86400`)
    .text("⏸ Выкл", `sp_sym_mute:${symbol}:off`);
}

export function formatSpreadHubView(
  targets: SpreadTargetRow[],
  quotes: Map<string, { rhPrice: number; corePrice: number }>,
  _isMutedAll: boolean = false,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const uniqueSymbols = Array.from(new Set(targets.map((t) => t.symbol)));

  const dateObj = new Date(nowSec * 1000);
  const timeStr = dateObj.toLocaleTimeString("ru-RU", {
    timeZone: "UTC",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  if (targets.length === 0) {
    let emptyText =
      `<i>У вас пока нет настроенных таргетов спреда.</i>\n\n` +
      `Нажмите <b>✏️ Изменить</b> ниже, чтобы выбрать токен (например, SPY, QQQ, XAU, NVDA, AAPL) ` +
      `и настроить уведомления о спреде!`;

    emptyText += `\n\n🕒 <i>Обновлено: ${timeStr} UTC</i>`;
    return emptyText;
  }

  const separator = "\n─────────────\n";
  const cards: string[] = [];

  for (const sym of uniqueSymbols) {
    const symTargets = targets.filter((t) => t.symbol === sym);
    const quote = quotes.get(sym);

    let card = `<b>${sym}</b>`;
    if (quote && quote.rhPrice > 0 && quote.corePrice > 0) {
      const { basisUsd, basisBps } = computeSpreadBasis(quote.rhPrice, quote.corePrice);
      const sign = basisUsd >= 0 ? "+" : "-";
      card += ` • Базис: <b>${sign}$${Math.abs(basisUsd).toFixed(3)}</b> (<code>${basisBps >= 0 ? "+" : ""}${basisBps.toFixed(2)} bps</code>)\n`;
      card += `• 🟠 RH: $${formatPriceFine(quote.rhPrice)}\n`;
      card += `• ⚡️ Core: $${formatPriceFine(quote.corePrice)}\n\n`;
    } else {
      card += `\n\n`;
    }

    const targetLines: string[] = [];
    for (const t of symTargets) {
      const isRhCheaper = t.direction === SPREAD_DIRECTIONS.RH_CHEAPER;
      const dirIcon = isRhCheaper ? "🟢" : "🔵";
      const dirText = isRhCheaper ? "RH &lt; Core" : "RH &gt; Core";
      let targetVal = "";
      const refPrice = quote && quote.corePrice > 0 ? quote.corePrice : quote?.rhPrice || 0;

      const sign = isRhCheaper ? "-" : "+";
      if (t.unit === SPREAD_UNITS.BPS) {
        if (refPrice > 0) {
          const cents = (refPrice * t.target_delta) / 10000;
          const centsFormatted = cents >= 1 ? cents.toFixed(2) : cents.toFixed(3);
          targetVal = `${t.target_delta.toFixed(1)} bps (${sign}$${centsFormatted})`;
        } else {
          targetVal = `${t.target_delta.toFixed(1)} bps`;
        }
      } else {
        if (refPrice > 0) {
          const bps = (t.target_delta / refPrice) * 10000;
          targetVal = `$${t.target_delta.toFixed(2)} (${sign}${bps.toFixed(1)} bps)`;
        } else {
          targetVal = `$${t.target_delta.toFixed(2)}`;
        }
      }

      const effectiveMutedUntil = Math.max(t.muted_until || 0, t.symbol_muted_until || 0);
      let statusBadge = "";
      if (t.is_active === 0) {
        statusBadge = " [⏸ Выключен]";
      } else if (effectiveMutedUntil > nowSec) {
        if (effectiveMutedUntil >= 2000000000) {
          statusBadge = " [⏸ Выключен]";
        } else {
          const leftMin = Math.ceil((effectiveMutedUntil - nowSec) / 60);
          statusBadge = ` [🔕 еще ${leftMin}м]`;
        }
      } else if (t.armed === 0) {
        statusBadge = " [⏳ Ждет отката]";
      }

      targetLines.push(`${dirIcon} ${dirText} на <b>≥${targetVal}</b>${statusBadge}`);
    }

    card += targetLines.join("\n");
    cards.push(card.trim());
  }

  let text = cards.join(separator);
  if (_isMutedAll) {
    text = `🔕 <i>Все таргеты спреда заглушены в настройках.</i>\n\n` + text;
  }
  text += `\n\n🕒 <i>Обновлено: ${timeStr} UTC</i>`;

  return text;
}
