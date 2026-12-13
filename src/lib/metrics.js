/**
 * Pure financial and Facebook Ads metric calculation functions.
 * No Chrome extension APIs here so everything can run directly in unit tests.
 */

export const KPI_CARD_DEFS = [
  { id: "spend", label: "Спенд" },
  { id: "conv", label: "Конверсии" },
  { id: "revenue", label: "Доход" },
  { id: "profit", label: "Профит" },
  { id: "roi", label: "ROI" },
  { id: "cpa", label: "CPA" },
  { id: "forecast", label: "Прогноз спенда" },
  { id: "ctr", label: "CTR" },
  { id: "cpm", label: "CPM" },
  { id: "cpc", label: "CPC" },
  { id: "clicks", label: "Клики" },
  { id: "impressions", label: "Показы" },
  { id: "accounts", label: "Кабинеты" },
  { id: "limitUse", label: "Лимит загружен" },
];

const CURRENCY_OFFSETS = {
  JPY: 1,
  KRW: 1,
  VND: 1,
  CLP: 1,
  ISK: 1,
  HUF: 1,
  PYG: 1,
  RWF: 1,
  UGX: 1,
};

/**
 * Convert FB Graph API minor-unit string/number (e.g. cents) to major units.
 */
export function parseMinorUnits(value, currency = "USD") {
  if (value === null || value === undefined || value === "") return 0;
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const offset = CURRENCY_OFFSETS[currency] || 100;
  return num / offset;
}

/**
 * Convert an amount between currencies using USD-based fxRates (1 USD = rate * CUR).
 * If toCurrency is falsy ("" = keep account currency) or matches fromCurrency, returns amount.
 */
/**
 * Approximate units per 1 USD for currencies Facebook ad accounts can use (late-2025 levels).
 * Used only when the user's rates (manual or auto-updated) have no entry for a currency,
 * so an amount is never shown 1:1 as dollars. The UI flags these as approximate.
 */
export const FALLBACK_FX_RATES = {
  AED: 3.67, ARS: 1400, AUD: 1.53, BDT: 122, BGN: 1.68, BOB: 6.91, BRL: 5.4, CAD: 1.39, CHF: 0.8,
  CLP: 940, CNY: 7.1, COP: 3900, CRC: 505, CZK: 21, DKK: 6.4, DZD: 130, EGP: 48, EUR: 0.86,
  GBP: 0.75, GEL: 2.7, GTQ: 7.7, HKD: 7.78, HNL: 26, HUF: 335, IDR: 16500, ILS: 3.3, INR: 88,
  ISK: 122, JPY: 150, KES: 129, KRW: 1400, KZT: 530, LKR: 300, MAD: 9.1, MOP: 8.0, MXN: 18.5,
  MYR: 4.2, NGN: 1480, NIO: 36.7, NOK: 10, NZD: 1.72, PEN: 3.4, PHP: 58, PKR: 282, PLN: 3.65,
  PYG: 7100, QAR: 3.64, RON: 4.35, RSD: 100, RUB: 80, SAR: 3.75, SEK: 9.4, SGD: 1.29, THB: 32.5,
  TRY: 42, TWD: 30.5, UAH: 41.5, UYU: 40, UZS: 12000, VES: 200, VND: 26300, ZAR: 17.5,
};

/**
 * Where a currency's rate comes from: "base" (USD), "user" (manual or auto-updated rates),
 * "approx" (built-in fallback) or "missing" (unknown currency).
 */
export function fxStatus(currency, fxRates = {}) {
  const cur = String(currency || "").toUpperCase();
  if (!cur || cur === "USD") return { rate: 1, source: "base" };
  const user = Number(fxRates?.[cur]);
  if (Number.isFinite(user) && user > 0) return { rate: user, source: "user" };
  const approx = Number(FALLBACK_FX_RATES[cur]);
  if (Number.isFinite(approx) && approx > 0) return { rate: approx, source: "approx" };
  return { rate: null, source: "missing" };
}

export function convertCurrency(amount, fromCurrency = "USD", toCurrency = "USD", fxRates = {}) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return 0;
  if (!toCurrency || !fromCurrency || fromCurrency === toCurrency) {
    return num;
  }

  // Unknown rate → 0 (the UI warns about it). Never pass the amount through as if it were dollars:
  // ₫1 305 688 must not become $1 305 688.
  const from = fxStatus(fromCurrency, fxRates);
  if (!from.rate) return 0;
  const amountUsd = num / from.rate;

  const to = fxStatus(toCurrency, fxRates);
  if (!to.rate) return 0;
  return amountUsd * to.rate;
}

/**
 * Extract conversion count from FB insights `actions` array for the selected `conversionEvent`.
 */
export function extractConversions(actions, conversionEvent) {
  if (!conversionEvent || !Array.isArray(actions)) return 0;
  let total = 0;
  for (const item of actions) {
    if (item && item.action_type === conversionEvent) {
      const val = Number(item.value);
      if (Number.isFinite(val)) total += val;
    }
  }
  return total;
}

/**
 * Extract conversion value from FB insights `action_values` array for the selected `conversionEvent`.
 */
export function extractActionValue(actionValues, conversionEvent) {
  if (!conversionEvent || !Array.isArray(actionValues)) return 0;
  let total = 0;
  for (const item of actionValues) {
    if (item && item.action_type === conversionEvent) {
      const val = Number(item.value);
      if (Number.isFinite(val)) total += val;
    }
  }
  return total;
}

/**
 * Conversion events a vertical can track. Facebook reports one standard event under several
 * action_types (pixel / all channels / omni), so each event lists them in priority order and the
 * FIRST one present in a row is used: summing them would count the same conversion twice.
 */
export const EVENT_CATALOG = {
  purchase: { label: "Purchase", types: ["offsite_conversion.fb_pixel_purchase", "purchase", "omni_purchase"] },
  lead: { label: "Lead", types: ["offsite_conversion.fb_pixel_lead", "lead"] },
  complete_registration: {
    label: "CompleteRegistration",
    types: ["offsite_conversion.fb_pixel_complete_registration", "complete_registration", "omni_complete_registration"],
  },
  subscribe: { label: "Subscribe", types: ["subscribe_website", "subscribe_total", "offsite_conversion.fb_pixel_subscribe"] },
  contact: { label: "Contact", types: ["contact_website", "contact_total", "offsite_conversion.fb_pixel_contact"] },
  start_trial: { label: "StartTrial", types: ["start_trial_website", "start_trial_total", "offsite_conversion.fb_pixel_start_trial"] },
  submit_application: {
    label: "SubmitApplication",
    types: ["submit_application_website", "submit_application_total", "offsite_conversion.fb_pixel_submit_application"],
  },
  initiate_checkout: {
    label: "InitiateCheckout",
    types: ["offsite_conversion.fb_pixel_initiate_checkout", "initiate_checkout", "omni_initiated_checkout"],
  },
  add_to_cart: { label: "AddToCart", types: ["offsite_conversion.fb_pixel_add_to_cart", "add_to_cart", "omni_add_to_cart"] },
  view_content: { label: "ViewContent", types: ["offsite_conversion.fb_pixel_view_content", "view_content", "omni_view_content"] },
  app_install: { label: "App install", types: ["mobile_app_install", "app_install", "omni_app_install"] },
  custom: { label: "Custom pixel events", types: ["offsite_conversion.fb_pixel_custom"] },
};

/** Events of the template types (used until the user edits them in «Типы»). */
export const DEFAULT_VERTICAL_EVENTS = {
  pwa: {
    events: [
      { key: "purchase", label: "Депозиты" },
      { key: "lead", label: "Инсталлы" },
      { key: "complete_registration", label: "Регистрации" },
    ],
    primary: "purchase",
    revenue: { mode: "value", event: "purchase" },
  },
  nutra: {
    events: [{ key: "lead", label: "Лиды" }],
    primary: "lead",
    revenue: { mode: "payout", event: "lead" },
  },
  sxemka: {
    events: [
      { key: "subscribe", label: "Подписки" },
      { key: "purchase", label: "Продажи" },
      { key: "contact", label: "Диалоги" },
    ],
    primary: "subscribe",
    revenue: { mode: "value", event: "purchase" },
  },
};

/** action_types for an event key: a catalog key, or "custom:<action_type>" for any raw type. */
export function eventTypes(key) {
  if (!key) return [];
  if (key.startsWith("custom:")) return [key.slice(7)].filter(Boolean);
  return EVENT_CATALOG[key]?.types || [];
}

/** Sum of the first action_type (in priority order) that is present in an actions array. */
export function pickEventValue(items, types) {
  if (!Array.isArray(items) || !types?.length) return 0;
  for (const t of types) {
    let found = false;
    let total = 0;
    for (const it of items) {
      if (it?.action_type === t) {
        const v = Number(it.value);
        if (Number.isFinite(v)) total += v;
        found = true;
      }
    }
    if (found) return total;
  }
  return 0;
}

/**
 * Which events to count, which one is «Конверсии» and how revenue is computed.
 * Vertical config (or its built-in default) wins; campaigns without a type use the global settings.
 */
export function resolveEventPlan({ verticalId = null, verticals = [], settings = {} } = {}) {
  const v = verticalId ? (verticals || []).find((x) => x?.id === verticalId) : null;
  const cfg = v && Array.isArray(v.events) ? v : v ? DEFAULT_VERTICAL_EVENTS[v.id] : null;
  if (cfg && Array.isArray(cfg.events) && cfg.events.length) {
    const events = cfg.events
      .filter((e) => e?.key)
      .map((e) => ({ key: e.key, label: e.label || EVENT_CATALOG[e.key]?.label || e.key, types: eventTypes(e.key) }));
    const keys = new Set(events.map((e) => e.key));
    const primary = keys.has(cfg.primary) ? cfg.primary : events[0]?.key;
    const revEvent = keys.has(cfg.revenue?.event) ? cfg.revenue.event : primary;
    return {
      source: "vertical",
      events,
      primary,
      revenueMode: cfg.revenue?.mode === "value" ? "value" : "payout",
      revenueEvent: revEvent,
    };
  }
  const conv = settings.conversionEvent || "";
  return {
    source: "global",
    events: conv ? [{ key: "conv", label: "Конверсии", types: [conv] }] : [],
    primary: conv ? "conv" : null,
    revenueMode: settings.revenueMode === "value" ? "value" : "payout",
    revenueEvent: conv ? "conv" : null,
  };
}

/**
 * Conversions of one insight row under a plan: per-event counts and values (USD),
 * the primary conversion count and revenue (USD).
 */
export function evaluateConversions({ insight, plan, accountCurrency = "USD", fxRates = {}, payoutUsd = 0 }) {
  const events = {};
  for (const ev of plan?.events || []) {
    const count = pickEventValue(insight?.actions, ev.types);
    const valueAcc = pickEventValue(insight?.action_values, ev.types);
    events[ev.key] = { label: ev.label, count, valueUsd: convertCurrency(valueAcc, accountCurrency, "USD", fxRates) };
  }
  const conv = plan?.primary ? events[plan.primary]?.count || 0 : 0;
  const rev = plan?.revenueEvent ? events[plan.revenueEvent] : null;
  const revenueUsd = !rev
    ? 0
    : plan.revenueMode === "value"
      ? rev.valueUsd
      : (rev.count || 0) * (Number(payoutUsd) || 0);
  return { conv, revenueUsd, events };
}

/** Adds per-event counts/values of `src` into `dst` (both { key: {label,count,valueUsd} }). */
export function mergeEvents(dst, src) {
  for (const [k, e] of Object.entries(src || {})) {
    if (!dst[k]) dst[k] = { label: e.label, count: 0, valueUsd: 0 };
    dst[k].count += e.count || 0;
    dst[k].valueUsd += e.valueUsd || 0;
  }
  return dst;
}

/**
 * Conversions + revenue (USD) of one row (campaign or account insight) with payout and event plan
 * resolved from the stored state: one call for background, alerts and history.
 */
export function rowConversions({ row, accountCurrency = "USD", accountId, campaignId = null, verticalId = null, state = {} }) {
  const settings = state.settings || {};
  const payoutUsd = resolvePayout({
    campaignId,
    verticalId,
    accountId,
    categoryId: state.accountCategory?.[accountId],
    payouts: state.payouts || {},
    defaultPayout: settings.defaultPayout,
  });
  const plan = resolveEventPlan({ verticalId, verticals: state.verticals, settings });
  return { ...evaluateConversions({ insight: row, plan, accountCurrency, fxRates: settings.fxRates, payoutUsd }), payoutUsd };
}

/** True when at least one conversion source is configured (a global event or vertical events). */
export function hasConversionSetup(state) {
  if (state?.settings?.conversionEvent) return true;
  return (state?.verticals || []).some((v) => resolveEventPlan({ verticalId: v.id, verticals: state.verticals }).events.length);
}

/**
 * Resolve vertical ID for a campaign (or account) in priority order:
 * campaignVertical[id] -> keyword match in campaignName -> accountVertical[accountId] -> null.
 */
export function resolveVertical({
  campaignId,
  campaignName,
  accountId,
  verticals = [],
  campaignVertical = {},
  accountVertical = {},
}) {
  const validIds = new Set((verticals || []).map((v) => v.id));

  if (campaignId && campaignVertical?.[campaignId] && validIds.has(campaignVertical[campaignId])) {
    return campaignVertical[campaignId];
  }

  const nameLower = String(campaignName || "").toLowerCase();
  if (nameLower) {
    for (const v of verticals || []) {
      if (!v?.id || !Array.isArray(v.keywords)) continue;
      for (const kw of v.keywords) {
        const clean = String(kw || "").trim().toLowerCase();
        if (clean && nameLower.includes(clean)) {
          return v.id;
        }
      }
    }
  }

  if (accountId && accountVertical?.[accountId] && validIds.has(accountVertical[accountId])) {
    return accountVertical[accountId];
  }

  return null;
}

/**
 * Resolve payout (USD per conversion) using priority:
 * campaign -> vertical -> account -> category -> defaultPayout.
 */
export function resolvePayout({
  campaignId,
  verticalId,
  accountId,
  categoryId,
  payouts = {},
  defaultPayout = 0,
}) {
  const isSet = (v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v));

  if (campaignId && payouts.byCampaign && isSet(payouts.byCampaign[campaignId])) {
    return Number(payouts.byCampaign[campaignId]);
  }
  if (verticalId && payouts.byVertical && isSet(payouts.byVertical[verticalId])) {
    return Number(payouts.byVertical[verticalId]);
  }
  if (accountId && payouts.byAccount && isSet(payouts.byAccount[accountId])) {
    return Number(payouts.byAccount[accountId]);
  }
  if (categoryId && payouts.byCategory && isSet(payouts.byCategory[categoryId])) {
    return Number(payouts.byCategory[categoryId]);
  }
  return Number.isFinite(Number(defaultPayout)) ? Number(defaultPayout) : 0;
}

/**
 * Compute revenue in USD from either payout mode or pixel action_values mode.
 */
export function computeRevenue({
  conversions = 0,
  payoutUsd = 0,
  actionValueUsd = 0,
  revenueMode = "payout",
}) {
  if (revenueMode === "value") {
    return Number.isFinite(Number(actionValueUsd)) ? Number(actionValueUsd) : 0;
  }
  const conv = Number(conversions) || 0;
  const payout = Number(payoutUsd) || 0;
  return conv * payout;
}

/**
 * Compute core performance metrics (profit, ROI %, CPA, CTR %, CPM, CPC) from spend, conversions, revenue, impressions, clicks.
 */
export function computeMetrics({ spend = 0, conversions = 0, revenue = 0, impressions = 0, clicks = 0 }) {
  const s = Number.isFinite(Number(spend)) ? Number(spend) : 0;
  const c = Number.isFinite(Number(conversions)) ? Number(conversions) : 0;
  const r = Number.isFinite(Number(revenue)) ? Number(revenue) : 0;
  const imp = Number.isFinite(Number(impressions)) ? Number(impressions) : 0;
  const clk = Number.isFinite(Number(clicks)) ? Number(clicks) : 0;
  const profit = r - s;
  const roi = s > 0 ? ((r - s) / s) * 100 : null;
  const cpa = c > 0 ? s / c : null;
  const ctr = imp > 0 ? (clk / imp) * 100 : null;
  const cpm = imp > 0 ? (s / imp) * 1000 : null;
  const cpc = clk > 0 ? s / clk : null;
  return {
    spend: s,
    conv: c,
    revenue: r,
    profit,
    roi,
    cpa,
    impressions: imp,
    clicks: clk,
    ctr,
    cpm,
    cpc,
  };
}

/**
 * Compute full account/campaign metrics in target display currency.
 */
export function evaluateEntityMetrics({
  insight,
  accountCurrency = "USD",
  displayCurrency = "USD",
  fxRates = {},
  conversionEvent = "",
  revenueMode = "payout",
  payoutUsd = 0,
  plan = null,
}) {
  const spendAcc = Number(insight?.spend) || 0;
  const impressions = Number(insight?.impressions) || 0;
  const clicks = Number(insight?.clicks) || 0;
  const usePlan = plan || resolveEventPlan({ settings: { conversionEvent, revenueMode } });
  const { conv, revenueUsd, events } = evaluateConversions({
    insight,
    plan: usePlan,
    accountCurrency,
    fxRates,
    payoutUsd,
  });

  const spendUsd = convertCurrency(spendAcc, accountCurrency, "USD", fxRates);
  const targetCurrency = displayCurrency || accountCurrency;
  const spend = convertCurrency(spendUsd, "USD", targetCurrency, fxRates);
  const revenue = convertCurrency(revenueUsd, "USD", targetCurrency, fxRates);

  return {
    ...computeMetrics({ spend, conversions: conv, revenue, impressions, clicks }),
    spendUsd,
    revenueUsd,
    profitUsd: revenueUsd - spendUsd,
    payoutUsd,
    events,
    plan: usePlan,
    currency: targetCurrency,
  };
}

/**
 * Compute daily spend forecast: spend / elapsed share of the local day.
 * Returns null before 01:00 local time.
 */
export function computeSpendForecast(spend = 0, now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  const h = d.getHours();
  if (h < 1) return null;
  const elapsedSeconds = h * 3600 + d.getMinutes() * 60 + d.getSeconds();
  if (elapsedSeconds <= 0) return null;
  const elapsedShare = elapsedSeconds / 86400;
  const num = Number(spend);
  if (!Number.isFinite(num)) return 0;
  return num / elapsedShare;
}

/**
 * Aggregate campaign rows by resolved vertical type.
 * Returns { byVertical: { [vId|"none"]: metrics }, total: metrics, currency }.
 */
export function aggregateCampaignsByVertical({
  campaigns = [],
  accountsMap = new Map(),
  verticals = [],
  campaignVertical = {},
  accountVertical = {},
  accountCategory = {},
  payouts = {},
  settings = {},
}) {
  const fx = settings.fxRates || {};
  const targetCur = settings.displayCurrency || "USD";
  const convEvent = settings.conversionEvent || "";
  const revMode = settings.revenueMode || "payout";
  const defPayout = settings.defaultPayout ?? 0;

  const buckets = {};
  const ensureBucket = (key) => {
    if (!buckets[key]) {
      buckets[key] = {
        verticalId: key,
        spendUsd: 0,
        conv: 0,
        revenueUsd: 0,
        impressions: 0,
        clicks: 0,
        campaignCount: 0,
        accountIds: new Set(),
        events: {},
      };
    }
    return buckets[key];
  };

  let totSpendUsd = 0;
  let totConv = 0;
  let totRevUsd = 0;
  let totImp = 0;
  let totClicks = 0;
  const totEvents = {};

  for (const c of campaigns || []) {
    const acc = accountsMap instanceof Map ? accountsMap.get(c.accountId) : accountsMap?.[c.accountId];
    const accCur = acc?.currency || "USD";
    const vId = resolveVertical({
      campaignId: c.campaignId,
      campaignName: c.campaignName,
      accountId: c.accountId,
      verticals,
      campaignVertical,
      accountVertical,
    });
    const vKey = vId || "none";
    const payoutUsd = resolvePayout({
      campaignId: c.campaignId,
      verticalId: vId,
      accountId: c.accountId,
      categoryId: accountCategory?.[c.accountId],
      payouts,
      defaultPayout: defPayout,
    });

    const m = evaluateEntityMetrics({
      insight: c,
      accountCurrency: accCur,
      displayCurrency: targetCur,
      fxRates: fx,
      payoutUsd,
      plan: resolveEventPlan({ verticalId: vId, verticals, settings: { conversionEvent: convEvent, revenueMode: revMode } }),
    });

    const b = ensureBucket(vKey);
    mergeEvents(b.events, m.events);
    mergeEvents(totEvents, m.events);
    b.spendUsd += m.spendUsd;
    b.conv += m.conv;
    b.revenueUsd += m.revenueUsd;
    b.impressions += m.impressions;
    b.clicks += m.clicks;
    b.campaignCount += 1;
    if (c.accountId) b.accountIds.add(c.accountId);

    totSpendUsd += m.spendUsd;
    totConv += m.conv;
    totRevUsd += m.revenueUsd;
    totImp += m.impressions;
    totClicks += m.clicks;
  }

  const finalize = (raw) => {
    const spend = convertCurrency(raw.spendUsd, "USD", targetCur, fx);
    const revenue = convertCurrency(raw.revenueUsd, "USD", targetCur, fx);
    const m = computeMetrics({
      spend,
      conversions: raw.conv,
      revenue,
      impressions: raw.impressions,
      clicks: raw.clicks,
    });
    return {
      ...m,
      spendUsd: raw.spendUsd,
      revenueUsd: raw.revenueUsd,
      profitUsd: raw.revenueUsd - raw.spendUsd,
      sharePct: totSpendUsd > 0 ? (raw.spendUsd / totSpendUsd) * 100 : 0,
      campaignCount: raw.campaignCount,
      accountIds: raw.accountIds ? Array.from(raw.accountIds) : [],
      // Per-event counts with cost per event (in display currency) and value.
      events: Object.fromEntries(
        Object.entries(raw.events || {}).map(([k, e]) => [
          k,
          {
            ...e,
            cost: e.count > 0 ? spend / e.count : null,
            value: convertCurrency(e.valueUsd, "USD", targetCur, fx),
          },
        ])
      ),
      currency: targetCur,
    };
  };

  const byVertical = {};
  for (const [k, b] of Object.entries(buckets)) {
    byVertical[k] = finalize(b);
  }

  return {
    byVertical,
    total: finalize({
      spendUsd: totSpendUsd,
      conv: totConv,
      revenueUsd: totRevUsd,
      impressions: totImp,
      clicks: totClicks,
      events: totEvents,
      campaignCount: (campaigns || []).length,
    }),
    currency: targetCur,
  };
}

/**
 * Collect and rank discovered conversion action_types across accounts' insights.
 * Pixel events are listed first, followed by standard purchase/lead/registration events.
 */
export function collectActionTypes(accounts = []) {
  const counts = {};
  for (const acc of accounts) {
    const periods = acc?.insights || {};
    for (const p of Object.keys(periods)) {
      const actions = periods[p]?.actions;
      if (!Array.isArray(actions)) continue;
      for (const a of actions) {
        if (!a?.action_type) continue;
        counts[a.action_type] = (counts[a.action_type] || 0) + 1;
      }
    }
  }

  const priority = (type) => {
    if (type.startsWith("offsite_conversion.fb_pixel_")) return 0;
    if (type.startsWith("offsite_conversion.custom.")) return 1;
    if (type === "purchase" || type === "lead" || type === "complete_registration") return 2;
    if (type.startsWith("offsite_conversion.")) return 3;
    return 4;
  };

  return Object.entries(counts)
    .map(([actionType, count]) => ({ actionType, count }))
    .sort((a, b) => {
      const pa = priority(a.actionType);
      const pb = priority(b.actionType);
      if (pa !== pb) return pa - pb;
      if (b.count !== a.count) return b.count - a.count;
      return a.actionType.localeCompare(b.actionType);
    });
}

/**
 * Relative change (%) between current and previous values.
 */
export function computeDeltaPct(current, previous) {
  const c = Number(current);
  const p = Number(previous);
  if (!Number.isFinite(c) || !Number.isFinite(p) || p === 0) return null;
  return ((c - p) / Math.abs(p)) * 100;
}
