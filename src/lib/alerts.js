/**
 * Pure alert diff engine + Chrome notification & Telegram senders.
 */

import {
  getStatusInfo,
  getDisableReasonLabel,
  formatMoney,
  formatPct,
  formatNumber,
  getLocalDateKey,
  escapeHtml,
} from "./format.js";
import {
  convertCurrency,
  extractConversions,
  extractActionValue,
  resolveVertical,
  resolvePayout,
  computeRevenue,
  rowConversions,
  hasConversionSetup,
  resolveEventPlan,
  computeMetrics,
} from "./metrics.js";
import { zonedParts } from "./tz.js";

function isAccountMuted(mutedMap, accountId, now) {
  const until = Number(mutedMap?.[accountId] || 0);
  return until > now;
}

/**
 * Pure diff between previous and current account snapshots.
 * Returns { events, nextAlertState }.
 */
export function diffAlerts({
  prevSnapshot,
  nextSnapshot,
  settings = {},
  payouts = {},
  accountCategory = {},
  accountVertical = {},
  verticals = [],
  alertsConfig = {},
  fxRates = {},
  alertState = {},
  disapprovedByAccount = null,
  now = Date.now(),
}) {
  const nextState = {
    ...alertState,
    dedupe: { ...(alertState?.dedupe || {}) },
    seenDisapproved: { ...(alertState?.seenDisapproved || {}) },
  };

  if (!alertsConfig.enabled) {
    return { events: [], nextAlertState: nextState };
  }

  const todayKey = getLocalDateKey(now);
  const prevAccounts = prevSnapshot?.accounts || [];
  const nextAccounts = nextSnapshot?.accounts || [];
  const prevMap = new Map(prevAccounts.map((a) => [a.id, a]));
  const events = [];

  const pushOnce = (dedupeKey, event) => {
    if (nextState.dedupe[dedupeKey]) return false;
    nextState.dedupe[dedupeKey] = now;
    events.push({ ...event, at: now });
    return true;
  };

  for (const acc of nextAccounts) {
    if (isAccountMuted(alertsConfig.muted, acc.id, now)) {
      continue;
    }

    const prev = prevMap.get(acc.id);
    const accLabel = `${acc.name} (${acc.id})`;
    const statusInfo = getStatusInfo(acc.status);

    // 1. Status change
    if (alertsConfig.onStatusChange && prev && prev.status !== acc.status) {
      const prevLabel = getStatusInfo(prev.status).label;
      const reason = acc.status === 2 ? getDisableReasonLabel(acc.disableReason) : "";
      const reasonSuffix = reason ? ` — ${reason}` : "";
      const isCritical = [2, 3, 7, 9].includes(acc.status);
      pushOnce(`${todayKey}:${acc.id}:status:${acc.status}`, {
        type: "status_change",
        severity: isCritical ? "danger" : "info",
        accountId: acc.id,
        accountName: acc.name,
        text: `${accLabel}: статус «${prevLabel}» → «${statusInfo.label}»${reasonSuffix}`,
      });
    }

    // 2. Billing issue (UNSETTLED = 3, PENDING_SETTLEMENT = 8, IN_GRACE_PERIOD = 9)
    const isBillingStatus = [3, 8, 9].includes(acc.status);
    const wasBillingStatus = prev ? [3, 8, 9].includes(prev.status) : false;
    if (alertsConfig.onBillingIssue && isBillingStatus && !wasBillingStatus) {
      pushOnce(`${todayKey}:${acc.id}:billing:${acc.status}`, {
        type: "billing_issue",
        severity: "warn",
        accountId: acc.id,
        accountName: acc.name,
        text: `${accLabel}: проблема с биллингом — ${statusInfo.label}`,
      });
    }

    // 3. Daily limit & Spend cap percentage
    const limitPct = Number(alertsConfig.limitPct);
    if (Number.isFinite(limitPct) && limitPct > 0) {
      const todaySpend = Number(acc.insights?.today?.spend || 0);
      if (acc.adtrustDsl > 0 && todaySpend > 0) {
        const pct = (todaySpend / acc.adtrustDsl) * 100;
        if (pct >= limitPct) {
          pushOnce(`${todayKey}:${acc.id}:daily_limit_pct`, {
            type: "limit_pct",
            severity: "warn",
            accountId: acc.id,
            accountName: acc.name,
            text: `${accLabel}: дневной спенд ${formatMoney(todaySpend, acc.currency)} достиг ${Math.round(pct)}% от лимита (${formatMoney(acc.adtrustDsl, acc.currency)})`,
          });
        }
      }

      if (acc.spendCap > 0 && acc.amountSpent > 0) {
        const capPct = (acc.amountSpent / acc.spendCap) * 100;
        if (capPct >= limitPct) {
          pushOnce(`${todayKey}:${acc.id}:spend_cap_pct`, {
            type: "limit_pct",
            severity: "warn",
            accountId: acc.id,
            accountName: acc.name,
            text: `${accLabel}: общий спенд ${formatMoney(acc.amountSpent, acc.currency)} достиг ${Math.round(capPct)}% от spend cap (${formatMoney(acc.spendCap, acc.currency)})`,
          });
        }
      }
    }

    // 4. Daily limit (adtrust_dsl) changed
    if (
      alertsConfig.onLimitChange &&
      prev &&
      prev.adtrustDsl !== null &&
      acc.adtrustDsl !== null &&
      prev.adtrustDsl !== acc.adtrustDsl
    ) {
      const fmtLimit = (v) => (v === -1 ? "безлимит" : formatMoney(v, acc.currency, { decimals: 0 }));
      let verb = "изменился";
      if (acc.adtrustDsl === -1 || (prev.adtrustDsl >= 0 && acc.adtrustDsl > prev.adtrustDsl)) {
        verb = "вырос";
      } else if (prev.adtrustDsl === -1 || acc.adtrustDsl < prev.adtrustDsl) {
        verb = "снизился";
      }
      pushOnce(`${todayKey}:${acc.id}:limit_change:${prev.adtrustDsl}->${acc.adtrustDsl}`, {
        type: "limit_change",
        severity: verb === "снизился" ? "warn" : "info",
        accountId: acc.id,
        accountName: acc.name,
        text: `${accLabel}: Лимит ${verb} ${fmtLimit(prev.adtrustDsl)} → ${fmtLimit(acc.adtrustDsl)}`,
      });
    }

    // 5. New disapproved ads
    if (alertsConfig.onDisapproved && disapprovedByAccount && Array.isArray(disapprovedByAccount[acc.id])) {
      const ads = disapprovedByAccount[acc.id];
      const prevSeen = new Set(nextState.seenDisapproved[acc.id] || []);
      const freshAds = ads.filter((ad) => ad?.id && !prevSeen.has(ad.id));
      if (freshAds.length > 0) {
        for (const ad of freshAds) {
          prevSeen.add(ad.id);
        }
        nextState.seenDisapproved[acc.id] = Array.from(prevSeen).slice(-200);
        const sample = freshAds[0];
        const detail =
          freshAds.length === 1 ? `объявление «${sample.name}»` : `${freshAds.length} объявл. (напр. «${sample.name}»)`;
        events.push({
          at: now,
          type: "disapproved",
          severity: "danger",
          accountId: acc.id,
          accountName: acc.name,
          text: `${accLabel}: отклонено ${detail}`,
        });
      } else {
        // Keep seen list trimmed to current disapproved IDs + recent
        nextState.seenDisapproved[acc.id] = ads.map((a) => a.id).slice(-200);
      }
    }

    // 6. ROI below threshold
    const roiThreshold = alertsConfig.roiBelow;
    if (
      roiThreshold !== null &&
      roiThreshold !== "" &&
      Number.isFinite(Number(roiThreshold)) &&
      hasConversionSetup({ settings, verticals })
    ) {
      const todayInsight = acc.insights?.today;
      const spendAcc = Number(todayInsight?.spend || 0);
      const spendUsd = convertCurrency(spendAcc, acc.currency, "USD", fxRates);
      const minSpend = Number(alertsConfig.minSpend) || 0;

      if (spendUsd >= minSpend && spendUsd > 0) {
        const { conv, revenueUsd } = rowConversions({
          row: todayInsight,
          accountCurrency: acc.currency,
          accountId: acc.id,
          verticalId: accountVertical?.[acc.id] || null,
          state: { settings, payouts, accountCategory, verticals },
        });
        const metrics = computeMetrics({ spend: spendUsd, conversions: conv, revenue: revenueUsd });

        if (metrics.roi !== null && metrics.roi < Number(roiThreshold)) {
          pushOnce(`${todayKey}:${acc.id}:roi_below`, {
            type: "roi_below",
            severity: "warn",
            accountId: acc.id,
            accountName: acc.name,
            text: `${accLabel}: ROI сегодня ${formatPct(metrics.roi)} (ниже ${roiThreshold}%) при спенде ${formatMoney(spendUsd, "USD")}`,
          });
        }
      }
    }
  }

  return { events, nextAlertState: nextState };
}

/**
 * «Слив»: a campaign spent the threshold today and has no conversions yet.
 * Repeats only when its spend doubles (threshold ×2, ×4, …), so one campaign does not spam.
 * `campaigns` must be freshly loaded today rows: stale rows would raise false alarms.
 */
export function diffBurnAlerts({
  campaigns = [],
  accounts = [],
  state = {},
  settings = state.settings || {},
  alertsConfig = {},
  alertState = {},
  now = Date.now(),
}) {
  const nextAlertState = { ...alertState, dedupe: { ...(alertState?.dedupe || {}) } };
  const config = alertsConfig?.burn || {};
  const threshold = Number(config.spend);
  if (!alertsConfig.enabled || !config.on || !(threshold > 0)) return { events: [], nextAlertState };

  const accMap = new Map(accounts.map((a) => [a.id, a]));
  const events = [];
  for (const c of Array.isArray(campaigns) ? campaigns : []) {
    const acc = accMap.get(c?.accountId);
    if (!acc || !c.campaignId || isAccountMuted(alertsConfig.muted, acc.id, now)) continue;

    const spendUsd = convertCurrency(Number(c.spend || 0), acc.currency, "USD", settings.fxRates || {});
    if (spendUsd < threshold) continue;

    const verticalId = resolveVertical({
      campaignId: c.campaignId,
      campaignName: c.campaignName,
      accountId: acc.id,
      verticals: state.verticals,
      campaignVertical: state.campaignVertical,
      accountVertical: state.accountVertical,
    });
    const plan = resolveEventPlan({ verticalId, verticals: state.verticals, settings });
    if (!plan.primary) continue; // no conversion event is set: "0 conversions" would mean nothing
    const { conv, events: counts } = rowConversions({
      row: c,
      accountCurrency: acc.currency,
      accountId: acc.id,
      campaignId: c.campaignId,
      verticalId,
      state: { ...state, settings },
    });
    if (conv > 0) continue;

    // The day of the numbers: report timezone if set, otherwise the account's own.
    const day = zonedParts(now, settings.reportTz || acc.timezone || "UTC").ymd;
    const level = Math.floor(Math.log2(spendUsd / threshold));
    const dedupeKey = `${day}:${c.campaignId}:burn:${level}`;
    if (nextAlertState.dedupe[dedupeKey]) continue;
    nextAlertState.dedupe[dedupeKey] = now;

    const label = plan.events.find((e) => e.key === plan.primary)?.label || "Конверсии";
    const others = Object.entries(counts)
      .filter(([key, e]) => key !== plan.primary && e.count > 0)
      .map(([, e]) => `${e.label}: ${formatNumber(e.count)}`);
    events.push({
      at: now,
      type: "burn",
      severity: level >= 1 ? "danger" : "warn",
      accountId: acc.id,
      accountName: acc.name,
      campaignId: c.campaignId,
      text: `Слив: «${c.campaignName}» (${acc.name}) — спенд сегодня ${formatMoney(spendUsd, "USD")}, ${label}: 0${others.length ? ` · ${others.join(", ")}` : ""}`,
    });
  }
  return { events, nextAlertState };
}

/**
 * Build once-per-day alerts for pixels that were active during the last 24h
 * but have not fired within the configured silence window.
 */
export function diffPixelSilentAlerts({ pixels = [], alertsConfig = {}, alertState = {}, now = Date.now() }) {
  const nextAlertState = {
    ...alertState,
    dedupe: { ...(alertState?.dedupe || {}) },
  };
  const config = alertsConfig?.pixelSilent || {};
  if (!alertsConfig.enabled || !config.on) {
    return { events: [], nextAlertState };
  }

  const configuredHours = Number(config.hours);
  const thresholdHours = Number.isFinite(configuredHours) && configuredHours > 0 ? configuredHours : 3;
  const thresholdMs = thresholdHours * 3600 * 1000;
  const todayKey = getLocalDateKey(now);
  const events = [];

  for (const pixel of Array.isArray(pixels) ? pixels : []) {
    const pixelId = String(pixel?.id || "");
    if (!pixelId) continue;

    const eventRows = Array.isArray(pixel?.stats?.events)
      ? pixel.stats.events
      : Array.isArray(pixel?.events)
        ? pixel.events
        : [];
    const fallback24h = eventRows.reduce((sum, row) => sum + (Number(row?.count24h) || 0), 0);
    const total24h = Number(pixel?.stats?.total24h ?? pixel?.total24h ?? fallback24h) || 0;
    if (total24h <= 0) continue;

    const rawFiredAt = pixel?.lastFiredTime;
    let firedAt;
    if (
      typeof rawFiredAt === "number" ||
      (typeof rawFiredAt === "string" && /^\d+(?:\.\d+)?$/.test(rawFiredAt.trim()))
    ) {
      const numeric = Number(rawFiredAt);
      firedAt = numeric < 100_000_000_000 ? numeric * 1000 : numeric;
    } else {
      firedAt = Date.parse(String(rawFiredAt || ""));
    }
    if (!Number.isFinite(firedAt)) continue;
    const silentMs = now - firedAt;
    if (silentMs <= thresholdMs) continue;

    const dedupeKey = `${todayKey}:${pixelId}:pixel_silent`;
    if (nextAlertState.dedupe[dedupeKey]) continue;
    nextAlertState.dedupe[dedupeKey] = now;

    const silentHours = Math.max(1, Math.floor(silentMs / 3600000));
    const name = String(pixel?.name || pixelId);
    events.push({
      at: now,
      type: "pixel_silent",
      severity: "warn",
      accountId: pixelId,
      accountName: name,
      pixelId,
      text: `Пиксель «${name}» молчит ${silentHours} ч`,
    });
  }

  return { events, nextAlertState };
}

export function createTokenExpiredEvent(profile, now = Date.now()) {
  return {
    at: now,
    type: "token_expired",
    severity: "danger",
    accountId: profile?.id || "profile",
    accountName: profile?.name || "Профиль FB",
    text: `Профиль «${profile?.name || "FB"}»: токен истёк (ошибка 190). Требуется повторный перехват или ввод токена.`,
  };
}

/**
 * Send HTML message via Telegram Bot API.
 */
export async function sendTelegramMessage(botToken, chatId, htmlText) {
  if (!botToken || !chatId) {
    throw new Error("Укажите Bot Token и Chat ID");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(data?.description || `Telegram HTTP ${res.status}`);
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dispatch Chrome notifications and optional Telegram alerts for alert events.
 */
export async function dispatchAlerts(events, alertsConfig) {
  if (!Array.isArray(events) || events.length === 0) return;

  const iconUrl =
    typeof chrome !== "undefined" && chrome.runtime?.getURL
      ? chrome.runtime.getURL("icons/icon128.png")
      : "../icons/icon128.png";

  for (const ev of events.slice(0, 6)) {
    if (typeof chrome !== "undefined" && chrome.notifications?.create) {
      try {
        await chrome.notifications.create(`lt_${ev.type}_${ev.campaignId || ev.accountId}_${ev.at}`, {
          type: "basic",
          iconUrl,
          title: "LThelper",
          message: ev.text,
          priority: ev.severity === "danger" ? 2 : 1,
        });
      } catch {
        // Ignore notification permission errors silently
      }
    }
  }

  const tg = alertsConfig?.telegram;
  if (tg?.on && tg.botToken && tg.chatId) {
    const lines = events.map((ev) => {
      const icon = ev.severity === "danger" ? "🔴" : ev.severity === "warn" ? "🟡" : "🔵";
      return `${icon} ${escapeHtml(ev.text)}`;
    });
    const html = `<b>LThelper — Алерты</b>\n${lines.join("\n")}`;
    try {
      await sendTelegramMessage(tg.botToken, tg.chatId, html);
    } catch {
      // Telegram failure shouldn't crash background refresh
    }
  }
}

/**
 * Build daily Telegram summary HTML for today's totals, top-5 accounts by spend, and bans of the day.
 */
export function buildDailyReportHtml({
  snapshot,
  settings = {},
  payouts = {},
  accountCategory = {},
  verticals = [],
  campaignVertical = {},
  accountVertical = {},
  alertLog = [],
  now = Date.now(),
}) {
  const accounts = snapshot?.accounts || [];
  const targetCur = settings.displayCurrency || "USD";
  const fx = settings.fxRates || {};
  const campaignsToday = Array.isArray(snapshot?.campaigns?.today) ? snapshot.campaigns.today : null;
  const campaignsByAcc = new Map();
  if (campaignsToday) {
    for (const c of campaignsToday) {
      if (!c?.accountId) continue;
      if (!campaignsByAcc.has(c.accountId)) campaignsByAcc.set(c.accountId, []);
      campaignsByAcc.get(c.accountId).push(c);
    }
  }

  let totalSpendUsd = 0;
  let totalConv = 0;
  let totalRevUsd = 0;
  const rows = [];

  for (const acc of accounts) {
    const accCampaigns = campaignsByAcc.get(acc.id);
    let spendUsd = 0;
    let conv = 0;
    let revUsd = 0;

    if (accCampaigns && accCampaigns.length > 0) {
      for (const c of accCampaigns) {
        const spU = convertCurrency(Number(c.spend || 0), acc.currency, "USD", fx);
        const vId = resolveVertical({
          campaignId: c.campaignId,
          campaignName: c.campaignName,
          accountId: acc.id,
          verticals,
          campaignVertical,
          accountVertical,
        });
        const { conv: cv, revenueUsd: rU } = rowConversions({
          row: c,
          accountCurrency: acc.currency,
          accountId: acc.id,
          campaignId: c.campaignId,
          verticalId: vId,
          state: { settings, payouts, accountCategory, verticals },
        });
        spendUsd += spU;
        conv += cv;
        revUsd += rU;
      }
    } else {
      const todayInsight = acc.insights?.today;
      const spendAcc = Number(todayInsight?.spend || 0);
      spendUsd = convertCurrency(spendAcc, acc.currency, "USD", fx);
      const r = rowConversions({
        row: todayInsight,
        accountCurrency: acc.currency,
        accountId: acc.id,
        verticalId: accountVertical?.[acc.id] || null,
        state: { settings, payouts, accountCategory, verticals },
      });
      conv = r.conv;
      revUsd = r.revenueUsd;
    }

    totalSpendUsd += spendUsd;
    totalConv += conv;
    totalRevUsd += revUsd;

    if (spendUsd > 0 || conv > 0) {
      const profitUsd = revUsd - spendUsd;
      const roi = spendUsd > 0 ? (profitUsd / spendUsd) * 100 : null;
      rows.push({ acc, spendUsd, conv, revUsd, profitUsd, roi });
    }
  }

  const totalSpend = convertCurrency(totalSpendUsd, "USD", targetCur, fx);
  const totalRev = convertCurrency(totalRevUsd, "USD", targetCur, fx);
  const totals = computeMetrics({ spend: totalSpend, conversions: totalConv, revenue: totalRev });

  rows.sort((a, b) => b.spendUsd - a.spendUsd);
  const top5 = rows.slice(0, 5);

  const todayKey = getLocalDateKey(now);
  const todayBans = alertLog.filter(
    (item) =>
      item?.type === "status_change" &&
      getLocalDateKey(item.at) === todayKey &&
      /Забанен|DISABLED/i.test(item.text || ""),
  );

  const lines = [
    `<b>📊 LThelper — Сводка за ${escapeHtml(todayKey)}</b>`,
    ``,
    `💸 Спенд: <b>${escapeHtml(formatMoney(totals.spend, targetCur))}</b>`,
    `🎯 Конверсии: <b>${escapeHtml(formatNumber(totals.conv))}</b>`,
    `💰 Доход: <b>${escapeHtml(formatMoney(totals.revenue, targetCur))}</b>`,
    `📈 Профит: <b>${escapeHtml(formatMoney(totals.profit, targetCur, { signed: true }))}</b> (ROI ${escapeHtml(formatPct(totals.roi))})`,
  ];

  if (top5.length > 0) {
    lines.push(``, `<b>Топ-5 кабинетов по спенду:</b>`);
    for (const r of top5) {
      const sp = convertCurrency(r.spendUsd, "USD", targetCur, fx);
      const pr = convertCurrency(r.profitUsd, "USD", targetCur, fx);
      lines.push(
        `• ${escapeHtml(r.acc.name)}: ${escapeHtml(formatMoney(sp, targetCur))} | ${r.conv} лид. | ${escapeHtml(formatMoney(pr, targetCur, { signed: true }))} (${escapeHtml(formatPct(r.roi))})`,
      );
    }
  }

  if (todayBans.length > 0) {
    lines.push(``, `<b>🔴 Баны за день (${todayBans.length}):</b>`);
    for (const ban of todayBans.slice(0, 10)) {
      lines.push(`• ${escapeHtml(ban.text)}`);
    }
  } else {
    lines.push(``, `✅ Новых банов за сегодня не зафиксировано.`);
  }

  return lines.join("\n");
}
