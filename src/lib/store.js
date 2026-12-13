/**
 * chrome.storage.local wrapper with schema defaults, migrations, serialized updates,
 * and settings export/import helpers.
 */

import { getLocalDateKey } from "./format.js";

export const SCHEMA_VERSION = 4;
export const MAX_HISTORY_DAYS = 120;
export const MAX_ALERT_LOG = 300;
export const MAX_WRITE_LOG = 200;

/** Ready-made types offered in «Типы». Nothing is added until the user picks one. */
export const VERTICAL_TEMPLATES = [
  { id: "pwa", name: "PWA", color: "#8B5CF6", keywords: ["pwa"] },
  { id: "nutra", name: "NUTRA", color: "#22C55E", keywords: ["nutra"] },
  { id: "sxemka", name: "SXEMKA", color: "#F59E0B", keywords: ["sxem", "схем"] },
];

export const DEFAULT_KPI_CARDS = ["spend", "profit", "roi", "conv", "cpa", "forecast", "ctr", "cpm", "accounts"];

/**
 * Before schema v4 the three template types were added on install. Drops those the user never set up:
 * no edits, no events, no payout and no account or campaign assigned by hand.
 */
function dropUntouchedTemplates(verticals, { payouts, accountVertical, campaignVertical } = {}) {
  const assigned = new Set([...Object.values(accountVertical || {}), ...Object.values(campaignVertical || {})]);
  return verticals.filter((v) => {
    const t = VERTICAL_TEMPLATES.find((x) => x.id === v?.id);
    if (!t) return true;
    const payout = payouts?.byVertical?.[v.id];
    return (
      v.name !== t.name ||
      String(v.color).toLowerCase() !== t.color.toLowerCase() ||
      (v.keywords || []).join() !== t.keywords.join() ||
      Array.isArray(v.events) ||
      (payout !== undefined && payout !== null && payout !== "") ||
      assigned.has(v.id)
    );
  });
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const DEFAULT_FX_RATES = {
  USD: 1,
  EUR: 0.92,
  GBP: 0.79,
  UAH: 41.2,
  RUB: 98.0,
  KZT: 495.0,
  UZS: 12800.0,
  TRY: 34.5,
  PLN: 4.0,
  BRL: 5.7,
  CAD: 1.39,
  AUD: 1.53,
};

export function createDefaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    profiles: [],
    activeProfileId: null,
    apiVersion: "v23.0",
    settings: {
      refreshMin: 15,
      displayCurrency: "USD",
      fxRates: { ...DEFAULT_FX_RATES },
      fxAuto: false,
      fxUpdatedAt: 0,
      conversionEvent: "",
      revenueMode: "payout",
      reportTz: "", // "" = each account's own timezone; else IANA zone (e.g. Asia/Tashkent)
      defaultPayout: 0,
      hideClosed: false,
      theme: "dark",
      kpiCards: [...DEFAULT_KPI_CARDS],
      columns: {
        category: true,
        spend: true,
        limit: true,
        balance: true,
        conv: true,
        revenue: true,
        profit: true,
        roi: true,
        cpa: true,
      },
    },
    payouts: {
      byVertical: {},
      byCategory: {},
      byAccount: {},
      byCampaign: {},
    },
    verticals: [],
    accountVertical: {},
    campaignVertical: {},
    categories: [],
    accountCategory: {},
    notes: {},
    alerts: {
      enabled: true,
      onStatusChange: true,
      onBillingIssue: true,
      onDisapproved: true,
      limitPct: 85,
      onLimitChange: true,
      roiBelow: null,
      minSpend: 20,
      dailyReport: { on: false, hour: 23 },
      telegram: { on: false, botToken: "", chatId: "" },
      muted: {},
      pixelSilent: { on: true, hours: 3 },
      burn: { on: true, spend: 20 },
    },
    snapshot: {
      at: 0,
      profileId: null,
      accounts: [],
      discoveredEvents: [],
    },
    pixels: {
      at: 0,
      profileId: null,
      businesses: [],
      items: [],
    },
    capiTokens: {},
    writeLog: [],
    history: {},
    alertLog: [],
    alertState: {
      dedupe: {},
      seenDisapproved: {},
      lastDailyReportDate: "",
      tokenExpiredAlerted: {},
      lastDisapprovedCheckAt: 0,
      lastBackfillAt: {},
      lastPixelCheckAt: {},
    },
    rateLimit: {
      pausedUntil: 0,
      reason: "",
    },
  };
}

export function migrateState(raw) {
  const def = createDefaultState();
  if (!raw || typeof raw !== "object") return def;

  const settings = {
    ...def.settings,
    ...(raw.settings || {}),
    fxRates: { ...def.settings.fxRates, ...(raw.settings?.fxRates || {}) },
    columns: { ...def.settings.columns, ...(raw.settings?.columns || {}) },
    kpiCards: Array.isArray(raw.settings?.kpiCards) ? [...raw.settings.kpiCards] : [...DEFAULT_KPI_CARDS],
  };

  const alerts = {
    ...def.alerts,
    ...(raw.alerts || {}),
    dailyReport: { ...def.alerts.dailyReport, ...(raw.alerts?.dailyReport || {}) },
    telegram: { ...def.alerts.telegram, ...(raw.alerts?.telegram || {}) },
    muted: { ...(raw.alerts?.muted || {}) },
    pixelSilent: {
      ...def.alerts.pixelSilent,
      ...(isRecord(raw.alerts?.pixelSilent) ? raw.alerts.pixelSilent : {}),
    },
    burn: { ...def.alerts.burn, ...(isRecord(raw.alerts?.burn) ? raw.alerts.burn : {}) },
  };

  const payouts = {
    byVertical: { ...(raw.payouts?.byVertical || {}) },
    byCategory: { ...(raw.payouts?.byCategory || {}) },
    byAccount: { ...(raw.payouts?.byAccount || {}) },
    byCampaign: { ...(raw.payouts?.byCampaign || {}) },
  };

  const savedVerticals = Array.isArray(raw.verticals) ? raw.verticals : [];
  const verticals = (Number(raw.schemaVersion || 1) < 4 ? dropUntouchedTemplates(savedVerticals, raw) : savedVerticals).map(
    (v) => ({
      id: String(v.id || ""),
      name: String(v.name || ""),
      color: String(v.color || "#8B5CF6"),
      keywords: Array.isArray(v.keywords) ? v.keywords.map((k) => String(k)) : [],
      // Per-type events (v0.4): kept only when set, otherwise the built-in defaults apply.
      ...(Array.isArray(v.events)
        ? {
            events: v.events
              .filter((e) => e && typeof e.key === "string" && e.key)
              .map((e) => ({ key: String(e.key), label: String(e.label || "") })),
            primary: v.primary ? String(v.primary) : null,
            revenue: {
              mode: v.revenue?.mode === "value" ? "value" : "payout",
              event: v.revenue?.event ? String(v.revenue.event) : null,
            },
          }
        : {}),
    }),
  );

  const alertState = {
    ...def.alertState,
    ...(raw.alertState || {}),
    dedupe: { ...(raw.alertState?.dedupe || {}) },
    seenDisapproved: { ...(raw.alertState?.seenDisapproved || {}) },
    tokenExpiredAlerted: { ...(raw.alertState?.tokenExpiredAlerted || {}) },
    lastBackfillAt: { ...(raw.alertState?.lastBackfillAt || {}) },
    lastPixelCheckAt: { ...(raw.alertState?.lastPixelCheckAt || {}) },
  };

  const snapshot = {
    ...def.snapshot,
    ...(raw.snapshot || {}),
    accounts: Array.isArray(raw.snapshot?.accounts) ? raw.snapshot.accounts : [],
    discoveredEvents: Array.isArray(raw.snapshot?.discoveredEvents) ? raw.snapshot.discoveredEvents : [],
  };
  if (raw.snapshot?.campaigns && typeof raw.snapshot.campaigns === "object") {
    snapshot.campaigns = raw.snapshot.campaigns;
  }

  const rawPixels = isRecord(raw.pixels) ? raw.pixels : {};
  const pixels = {
    ...def.pixels,
    ...rawPixels,
    businesses: Array.isArray(rawPixels.businesses) ? rawPixels.businesses : [],
    items: Array.isArray(rawPixels.items) ? rawPixels.items : [],
  };

  const capiTokens = isRecord(raw.capiTokens) ? { ...raw.capiTokens } : {};

  return {
    ...def,
    ...raw,
    schemaVersion: SCHEMA_VERSION,
    // igToken / igTokenAt: retired in v0.6.5, removed from storage.
    profiles: (Array.isArray(raw.profiles) ? raw.profiles : []).map(({ igToken, igTokenAt, ...p }) => p),
    settings,
    payouts,
    verticals,
    accountVertical: { ...(raw.accountVertical || {}) },
    campaignVertical: { ...(raw.campaignVertical || {}) },
    categories: Array.isArray(raw.categories) ? raw.categories : [],
    accountCategory: { ...(raw.accountCategory || {}) },
    notes: { ...(raw.notes || {}) },
    alerts,
    snapshot,
    pixels,
    capiTokens,
    writeLog: Array.isArray(raw.writeLog) ? raw.writeLog.slice(-MAX_WRITE_LOG) : [],
    history: raw.history && typeof raw.history === "object" ? { ...raw.history } : {},
    alertLog: Array.isArray(raw.alertLog) ? raw.alertLog.slice(-MAX_ALERT_LOG) : [],
    alertState,
    rateLimit: { ...def.rateLimit, ...(raw.rateLimit || {}) },
  };
}

let writeQueue = Promise.resolve();

export async function getState() {
  const stored = await chrome.storage.local.get(null);
  if (!stored || Object.keys(stored).length === 0) {
    const def = createDefaultState();
    await chrome.storage.local.set(def);
    return def;
  }
  return migrateState(stored);
}

export function setState(patch) {
  writeQueue = writeQueue.then(async () => {
    const current = await getState();
    const next = migrateState({ ...current, ...patch });
    await chrome.storage.local.set(next);
    return next;
  });
  return writeQueue;
}

export function updateState(updater) {
  writeQueue = writeQueue.then(async () => {
    const { schemaVersion } = await chrome.storage.local.get("schemaVersion");
    const current = await getState();
    const updated = (await updater(current)) || current;
    const next = migrateState(updated);
    // A settings change must not rewrite megabytes of snapshot and history.
    const toWrite = { ...next };
    if (schemaVersion === SCHEMA_VERSION) {
      for (const key of ["snapshot", "history", "pixels", "alertLog"]) {
        if (updated[key] === current[key]) delete toWrite[key];
      }
    }
    await chrome.storage.local.set(toWrite);
    return next;
  });
  return writeQueue;
}

export function pruneHistory(history, maxDays = MAX_HISTORY_DAYS, now = Date.now()) {
  if (!history || typeof history !== "object") return {};
  const cutoff = getLocalDateKey(now - maxDays * 86400 * 1000);
  const next = {};
  for (const [dateKey, dayData] of Object.entries(history)) {
    if (dateKey >= cutoff && dayData && typeof dayData === "object") {
      next[dateKey] = dayData;
    }
  }
  return next;
}

export function pruneAlertLog(alertLog, max = MAX_ALERT_LOG) {
  if (!Array.isArray(alertLog)) return [];
  return alertLog.slice(-max);
}

export function pruneDedupeMap(dedupe = {}, now = Date.now()) {
  const cutoff = now - 3 * 86400 * 1000;
  const next = {};
  for (const [k, ts] of Object.entries(dedupe)) {
    if (Number(ts) > cutoff) {
      next[k] = ts;
    }
  }
  return next;
}

export function getActiveProfile(state) {
  if (!state?.profiles?.length) return null;
  return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
}

export function exportConfigJson(state, includeTokens = false) {
  const payload = {
    app: "LThelper",
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    apiVersion: state.apiVersion,
    settings: state.settings,
    payouts: state.payouts,
    verticals: state.verticals,
    accountVertical: state.accountVertical,
    campaignVertical: state.campaignVertical,
    categories: state.categories,
    accountCategory: state.accountCategory,
    notes: state.notes,
    // The Telegram bot token is a secret too: only exported when tokens are explicitly included.
    alerts: includeTokens
      ? state.alerts
      : { ...state.alerts, telegram: { ...(state.alerts?.telegram || {}), botToken: "" } },
  };
  if (includeTokens) {
    payload.profiles = state.profiles;
    payload.activeProfileId = state.activeProfileId;
    payload.capiTokens = { ...(state.capiTokens || {}) };
  }
  return JSON.stringify(payload, null, 2);
}

export function mergeImportedConfig(state, rawJson) {
  const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== "object" || parsed.app !== "LThelper") {
    throw new Error("Некорректный файл настроек LThelper");
  }
  const merged = {
    ...state,
    apiVersion: parsed.apiVersion || state.apiVersion,
    settings: parsed.settings ? { ...state.settings, ...parsed.settings } : state.settings,
    payouts: parsed.payouts ? { ...state.payouts, ...parsed.payouts } : state.payouts,
    verticals: !Array.isArray(parsed.verticals)
      ? state.verticals
      : Number(parsed.schemaVersion || 1) < 4
      ? dropUntouchedTemplates(parsed.verticals, parsed)
      : parsed.verticals,
    accountVertical: parsed.accountVertical || state.accountVertical,
    campaignVertical: parsed.campaignVertical || state.campaignVertical,
    categories: Array.isArray(parsed.categories) ? parsed.categories : state.categories,
    accountCategory: parsed.accountCategory || state.accountCategory,
    notes: parsed.notes || state.notes,
    alerts: parsed.alerts
      ? {
          ...state.alerts,
          ...parsed.alerts,
          // A backup exported without tokens has an empty bot token: keep the one already saved.
          telegram: {
            ...(state.alerts?.telegram || {}),
            ...(isRecord(parsed.alerts.telegram) ? parsed.alerts.telegram : {}),
            botToken: parsed.alerts.telegram?.botToken || state.alerts?.telegram?.botToken || "",
          },
          pixelSilent: {
            ...(state.alerts?.pixelSilent || {}),
            ...(isRecord(parsed.alerts.pixelSilent) ? parsed.alerts.pixelSilent : {}),
          },
        }
      : state.alerts,
  };
  if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
    merged.profiles = parsed.profiles;
    merged.activeProfileId = parsed.activeProfileId || parsed.profiles[0].id;
  }
  if (isRecord(parsed.capiTokens)) {
    merged.capiTokens = {
      ...(state.capiTokens || {}),
      ...parsed.capiTokens,
    };
  }
  return migrateState(merged);
}
