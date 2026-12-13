/**
 * Facebook Ads domain logic:
 * token validation, ad accounts, insights batching, campaign stats,
 * history backfill, disapproved ads, and FX rate fetching.
 */

import { graphGet, graphGetAll, graphBatch, GraphApiError } from "./graph.js";
import {
  parseMinorUnits,
  convertCurrency,
  extractConversions,
  extractActionValue,
  resolveVertical,
  resolvePayout,
  computeRevenue,
  collectActionTypes,
  rowConversions,
} from "./metrics.js";
import { getLocalDateKey } from "./format.js";
import { planTzQueries, planSameHour, parseHourBucket, zonedToUtc, addInsightRow } from "./tz.js";

const ACCOUNT_FIELDS = [
  "id",
  "account_id",
  "name",
  "account_status",
  "disable_reason",
  "currency",
  "timezone_name",
  "amount_spent",
  "spend_cap",
  "balance",
  "adtrust_dsl",
  "business{id,name}",
  "funding_source_details",
  "created_time",
].join(",");

const INSIGHT_FIELDS = "spend,impressions,clicks,ctr,cpm,actions,action_values";
const CAMPAIGN_FIELDS =
  "campaign_id,campaign_name,spend,impressions,clicks,actions,action_values";

export const ALL_PERIODS = ["today", "yesterday", "last_7d", "last_30d"];

/** "YYYY-MM-DD" for `date` in an IANA timezone (falls back to the browser's zone). */
function ymdInZone(date, timeZone) {
  const opts = { year: "numeric", month: "2-digit", day: "2-digit" };
  try {
    return new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: timeZone || undefined }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-CA", opts).format(date);
  }
}

/** Calendar date `days` before the given "YYYY-MM-DD" (pure date math, no timezone drift). */
function shiftYmd(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - days));
  return dt.toISOString().slice(0, 10);
}

const RANGE_DAYS = { last_7d: 7, last_30d: 30 };

/**
 * Query-string part for a period. Facebook's last_7d / last_30d presets END YESTERDAY, so today's
 * spend was missing from «7д» / «30д». These use an explicit time_range that includes today,
 * in the ad account's own timezone (as Ads Manager reports it).
 */
export function periodQuery(period, timeZone, now = new Date()) {
  const days = RANGE_DAYS[period];
  if (!days) return `date_preset=${encodeURIComponent(period)}`;
  const until = ymdInZone(now, timeZone);
  const since = shiftYmd(until, days - 1);
  return `time_range=${encodeURIComponent(JSON.stringify({ since, until }))}`;
}

/** Same as periodQuery, as an object for graphGet params. */
export function periodParams(period, timeZone, now = new Date()) {
  const days = RANGE_DAYS[period];
  if (!days) return { date_preset: period };
  const until = ymdInZone(now, timeZone);
  return { time_range: JSON.stringify({ since: shiftYmd(until, days - 1), until }) };
}

/**
 * Validate a FB token by checking /me and /me/adaccounts?limit=1.
 */
export async function validateToken(token, apiVersion = "v23.0") {
  try {
    const me = await graphGet(
      "me",
      { fields: "id,name" },
      { token, apiVersion, timeoutMs: 8000 }
    );
    await graphGet(
      "me/adaccounts",
      { limit: 1, fields: "id" },
      { token, apiVersion, timeoutMs: 8000 }
    );
    return {
      valid: true,
      user: { id: me.id, name: me.name || `FB ${me.id}` },
      error: null,
    };
  } catch (err) {
    return {
      valid: false,
      user: null,
      error: err instanceof GraphApiError ? err.ruMessage : "Не удалось проверить токен",
      rawError: err,
    };
  }
}

export function normalizeAccount(raw, prevAccount = null) {
  const currency = raw.currency || "USD";
  const spendCapNum = Number(raw.spend_cap);
  const dslNum = raw.adtrust_dsl !== undefined && raw.adtrust_dsl !== null ? Number(raw.adtrust_dsl) : null;

  return {
    id: raw.id,
    accountId: raw.account_id || String(raw.id || "").replace(/^act_/, ""),
    name: raw.name || raw.id,
    status: Number(raw.account_status) || 0,
    disableReason: Number(raw.disable_reason) || 0,
    currency,
    timezone: raw.timezone_name || "",
    amountSpent: parseMinorUnits(raw.amount_spent, currency),
    spendCap: Number.isFinite(spendCapNum) && spendCapNum > 0 ? parseMinorUnits(spendCapNum, currency) : null,
    balance: parseMinorUnits(raw.balance, currency),
    adtrustDsl: Number.isFinite(dslNum) ? dslNum : null,
    businessId: raw.business?.id || "",
    businessName: raw.business?.name || "",
    fundingSource: raw.funding_source_details?.display_string || "",
    createdTime: raw.created_time || "",
    insights: prevAccount?.insights ? { ...prevAccount.insights } : {},
    disabledChecked: Boolean(prevAccount?.disabledChecked),
    disapprovedCount: prevAccount?.disapprovedCount ?? 0,
  };
}

/**
 * Fetch all ad accounts for the active token.
 */
export async function loadAdAccounts(token, opts = {}) {
  const rawAccounts = await graphGetAll(
    "me/adaccounts",
    { limit: 200, fields: ACCOUNT_FIELDS },
    { ...opts, token }
  );
  const prevMap = new Map((opts.prevAccounts || []).map((a) => [a.id, a]));
  return rawAccounts.map((raw) => normalizeAccount(raw, prevMap.get(raw.id) || null));
}

function normalizeInsightRow(row) {
  if (!row) {
    return {
      spend: 0,
      impressions: 0,
      clicks: 0,
      ctr: 0,
      cpm: 0,
      actions: [],
      action_values: [],
    };
  }
  return {
    spend: Number(row.spend) || 0,
    impressions: Number(row.impressions) || 0,
    clicks: Number(row.clicks) || 0,
    ctr: Number(row.ctr) || 0,
    cpm: Number(row.cpm) || 0,
    actions: Array.isArray(row.actions) ? row.actions : [],
    action_values: Array.isArray(row.action_values) ? row.action_values : [],
  };
}

/**
 * Rows for (account, period) targets re-bucketed into the report timezone (see tz.js).
 * Returns Map(index → merged rows): one row at account level, one per campaign at campaign level.
 */
async function loadTzRows(targets, level, token, opts = {}) {
  const fields = level === "campaign" ? CAMPAIGN_FIELDS : "spend,impressions,clicks,actions,action_values";
  const levelQ = level === "campaign" ? "level=campaign&" : "";
  const range = (since, until) => `time_range=${encodeURIComponent(JSON.stringify({ since, until }))}`;
  const requests = [];
  targets.forEach((t, i) => {
    const { plan, acc } = t;
    if (plan.full) {
      requests.push({
        key: `${i}::full`,
        relativeUrl: `${acc.id}/insights?${levelQ}${range(plan.full.since, plan.full.until)}&fields=${fields}&limit=500`,
      });
    }
    plan.hourly.forEach((d, j) =>
      requests.push({
        key: `${i}::h${j}::${d}`,
        relativeUrl: `${acc.id}/insights?${levelQ}${range(d, d)}&breakdowns=hourly_stats_aggregated_by_advertiser_time_zone&fields=${fields}&limit=500`,
      }),
    );
  });

  const merged = new Map(targets.map((_, i) => [i, new Map()]));
  if (requests.length === 0) return merged;
  const responses = await graphBatch(requests, { ...opts, token });
  for (const resp of responses) {
    const [idx, part, date] = resp.key.split("::");
    const t = targets[Number(idx)];
    if (!t) continue;
    if (!resp.ok) {
      t.failed = true;
      continue;
    }
    const rows = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
    const nextUrl = resp.data?.paging?.next;
    if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
      try {
        rows.push(...(await graphGetAll(nextUrl, {}, { ...opts, token })));
      } catch (err) {
        if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) throw err;
        t.failed = true;
      }
    }
    const bucket = merged.get(Number(idx));
    for (const r of rows) {
      let late = false; // in the hour still in progress (planSameHour)
      if (part !== "full") {
        const hour = parseHourBucket(r.hourly_stats_aggregated_by_advertiser_time_zone);
        if (hour === null) continue;
        const at = zonedToUtc(date, hour, t.acc.timezone);
        if (at < t.plan.start || at >= t.plan.end) continue;
        late = t.plan.splitAt !== undefined && at >= t.plan.splitAt;
      }
      const key = (level === "campaign" ? r.campaign_id : "acc") + (late ? "|late" : "");
      if (!bucket.has(key)) bucket.set(key, {});
      addInsightRow(bucket.get(key), r);
    }
  }
  return merged;
}

/**
 * Batch-fetch insights across given date_presets for eligible accounts.
 * Skips CLOSED (101) accounts and DISABLED (2) accounts that were already checked once with 0 spend.
 */
export async function loadInsightsForAccounts(accounts, periods, token, opts = {}) {
  const requests = [];
  const targetAccounts = [];
  const tzTargets = []; // periods re-bucketed into the report timezone

  for (const acc of accounts) {
    if (acc.status === 101) continue; // CLOSED
    if (acc.status === 2 && acc.disabledChecked) continue; // DISABLED already queried once
    targetAccounts.push(acc);
    for (const p of periods) {
      const plan = planTzQueries(p, opts.reportTz, acc.timezone);
      if (plan) {
        tzTargets.push({ acc, period: p, plan });
        continue;
      }
      requests.push({
        key: `${acc.id}::${p}`,
        relativeUrl: `${acc.id}/insights?${periodQuery(p, acc.timezone)}&fields=${INSIGHT_FIELDS}`,
      });
    }
  }

  if (requests.length === 0 && tzTargets.length === 0) return accounts;

  const responses = requests.length ? await graphBatch(requests, { ...opts, token }) : [];
  const accMap = new Map(accounts.map((a) => [a.id, a]));

  if (tzTargets.length) {
    const tzRows = await loadTzRows(tzTargets, "account", token, opts);
    tzTargets.forEach((t, i) => {
      if (t.failed) return; // keep the previous value rather than a partial sum
      t.acc.insights[t.period] = normalizeInsightRow(tzRows.get(i)?.get("acc") || null);
    });
  }

  for (const resp of responses) {
    const [accId, period] = resp.key.split("::");
    const acc = accMap.get(accId);
    if (!acc) continue;
    if (resp.ok) {
      const row = Array.isArray(resp.data?.data) ? resp.data.data[0] : null;
      acc.insights[period] = normalizeInsightRow(row);
    }
  }

  // Mark DISABLED accounts as checked if they had 0 spend across queried periods
  for (const acc of opts.markDisabled === false ? [] : targetAccounts) {
    if (acc.status === 2) {
      const hasAnySpend = ALL_PERIODS.some((p) => (acc.insights[p]?.spend || 0) > 0);
      if (!hasAnySpend) {
        acc.disabledChecked = true;
      }
    } else {
      acc.disabledChecked = false;
    }
  }

  return accounts;
}

function normalizeCampaignRow(r, accountId) {
  return {
    accountId,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name || r.campaign_id,
    spend: Number(r.spend) || 0,
    impressions: Number(r.impressions) || 0,
    clicks: Number(r.clicks) || 0,
    actions: Array.isArray(r.actions) ? r.actions : [],
    action_values: Array.isArray(r.action_values) ? r.action_values : [],
  };
}

/**
 * True when «Вчера», 7д and 30д must be loaded again: never loaded, older than `maxAgeMs`,
 * or a new day has started in the report zone (or in an account's own zone) since then.
 */
export function needsFullRefresh(snapshot, reportTz = "", now = Date.now(), maxAgeMs = 20 * 60000) {
  const fullAt = Number(snapshot?.fullAt || 0);
  if (!fullAt || now - fullAt > maxAgeMs) return true;
  const zones = reportTz ? [reportTz] : [...new Set((snapshot.accounts || []).map((a) => a.timezone))];
  return zones.some((z) => ymdInZone(new Date(fullAt), z) !== ymdInZone(new Date(now), z));
}

/**
 * Fetch campaign-level insights for a single ad account and period.
 */
export async function loadCampaignInsights(accountId, period, token, opts = {}) {
  const plan = planTzQueries(period, opts.reportTz, opts.timeZone);
  if (plan) {
    const target = { acc: { id: accountId, timezone: opts.timeZone }, period, plan };
    const tzRows = await loadTzRows([target], "campaign", token, opts);
    return [...(tzRows.get(0)?.values() || [])].filter((r) => r.campaign_id).map((r) => normalizeCampaignRow(r, accountId));
  }
  const rows = await graphGetAll(
    `${accountId}/insights`,
    {
      level: "campaign",
      ...periodParams(period, opts.timeZone),
      fields: CAMPAIGN_FIELDS,
      limit: 500,
    },
    { ...opts, token }
  );

  return rows.map((r) => normalizeCampaignRow(r, accountId));
}

/**
 * Batch-fetch campaign-level insights across given periods for accounts with spend > 0 in that period.
 * Returns { [period]: Array<{ accountId, campaignId, campaignName, spend, impressions, clicks, actions, action_values }> }.
 */
export async function loadCampaignInsightsForAccounts(accounts, periods, token, opts = {}) {
  const out = {};
  for (const p of periods) out[p] = [];

  const requests = [];
  const tzTargets = [];
  for (const p of periods) {
    for (const acc of accounts) {
      if ((acc.insights?.[p]?.spend || 0) <= 0) continue;
      const plan = planTzQueries(p, opts.reportTz, acc.timezone);
      if (plan) {
        tzTargets.push({ acc, period: p, plan });
        continue;
      }
      requests.push({
        key: `${acc.id}::${p}`,
        relativeUrl: `${acc.id}/insights?level=campaign&${periodQuery(p, acc.timezone)}&fields=${CAMPAIGN_FIELDS}&limit=500`,
      });
    }
  }

  if (requests.length === 0 && tzTargets.length === 0) return out;

  if (tzTargets.length) {
    const tzRows = await loadTzRows(tzTargets, "campaign", token, opts);
    tzTargets.forEach((t, i) => {
      for (const row of tzRows.get(i)?.values() || []) {
        if (row.campaign_id) out[t.period].push(normalizeCampaignRow(row, t.acc.id));
      }
    });
  }

  const responses = requests.length ? await graphBatch(requests, { ...opts, token }) : [];
  for (const resp of responses) {
    if (!resp.ok) continue;
    const [accountId, period] = resp.key.split("::");
    if (!out[period]) out[period] = [];
    const rows = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
    const nextUrl = resp.data?.paging?.next;
    if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
      try {
        const extra = await graphGetAll(nextUrl, {}, { ...opts, token });
        rows.push(...extra);
      } catch (err) {
        if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) {
          throw err;
        }
      }
    }
    for (const r of rows) {
      out[period].push(normalizeCampaignRow(r, accountId));
    }
  }

  return out;
}

/**
 * Campaign rows of yesterday up to this same clock time, for a fair comparison with today.
 * One hourly query per account and hour: `prev` (the last result) is reused within the hour.
 * Accounts that failed are listed in `failed`, so both sides of the comparison can skip them.
 */
export async function loadSameHourYesterday(accounts, token, opts = {}) {
  const { prev = null, reportTz = "", now = Date.now() } = opts;
  const byAccount = {};
  const targets = [];
  for (const acc of accounts) {
    const plan = planSameHour(reportTz, acc.timezone, now);
    const old = prev?.byAccount?.[acc.id];
    if (old?.key === plan.key) byAccount[acc.id] = { ...old, share: plan.share };
    else targets.push({ acc, plan });
  }
  const merged = await loadTzRows(targets, "campaign", token, opts);
  const failed = [];
  targets.forEach((t, i) => {
    if (t.failed) {
      failed.push(t.acc.id);
      return;
    }
    const entry = { key: t.plan.key, share: t.plan.share, done: [], late: [] };
    for (const [key, row] of merged.get(i) || []) {
      if (row.campaign_id) entry[key.endsWith("|late") ? "late" : "done"].push(normalizeCampaignRow(row, t.acc.id));
    }
    byAccount[t.acc.id] = entry;
  });
  return { at: now, reportTz, byAccount, failed };
}

/** One row per campaign from loadSameHourYesterday: finished hours + the elapsed share of the current one. */
export function sameHourRows(sameHour) {
  const out = new Map();
  const add = (row, share) => {
    if (!out.has(row.campaignId)) {
      out.set(row.campaignId, { accountId: row.accountId, campaignId: row.campaignId, campaignName: row.campaignName });
    }
    const scaled = (list) => list.map((a) => ({ ...a, value: Number(a.value) * share }));
    addInsightRow(out.get(row.campaignId), {
      spend: row.spend * share,
      impressions: row.impressions * share,
      clicks: row.clicks * share,
      actions: scaled(row.actions),
      action_values: scaled(row.action_values),
    });
  };
  for (const entry of Object.values(sameHour?.byAccount || {})) {
    for (const r of entry.done) add(r, 1);
    for (const r of entry.late) add(r, entry.share);
  }
  return [...out.values()];
}

/**
 * Compute USD history entry { spend, conv, revenue } for one insight row.
 */
export function buildHistoryEntry({
  insight,
  account,
  settings,
  payouts,
  accountCategory,
  verticals = [],
  campaignId = null,
  verticalId = null,
}) {
  const spendAcc = Number(insight?.spend) || 0;
  const spend = convertCurrency(spendAcc, account.currency, "USD", settings.fxRates);
  const { conv, revenueUsd } = rowConversions({
    row: insight,
    accountCurrency: account.currency,
    accountId: account.id,
    campaignId,
    verticalId,
    state: { settings, payouts, accountCategory, verticals },
  });
  return { spend, conv, revenue: revenueUsd };
}

function addBucket(target, key, entry) {
  if (!target[key]) {
    target[key] = { spend: 0, conv: 0, revenue: 0 };
  }
  target[key].spend += Number(entry.spend) || 0;
  target[key].conv += Number(entry.conv) || 0;
  target[key].revenue += Number(entry.revenue) || 0;
}

function recomputeDayByVertical(dayObj, accountVertical = {}) {
  const byVertical = {};
  for (const [key, entry] of Object.entries(dayObj || {})) {
    if (key === "byVertical" || !entry || typeof entry !== "object") continue;
    if (entry.byVertical && typeof entry.byVertical === "object") {
      for (const [vKey, vals] of Object.entries(entry.byVertical)) {
        addBucket(byVertical, vKey, vals);
      }
    } else {
      const vKey = accountVertical?.[key] || "none";
      addBucket(byVertical, vKey, entry);
    }
  }
  return byVertical;
}

/**
 * Backfill last_30d daily campaign-level insights for accounts not backfilled in the last 20 hours.
 */
export async function backfillHistoryForAccounts({
  accounts,
  history,
  lastBackfillAt = {},
  settings,
  payouts,
  accountCategory,
  verticals = [],
  campaignVertical = {},
  accountVertical = {},
  token,
  opts = {},
  maxAccounts = 25,
}) {
  const now = Date.now();
  const staleCutoff = now - 20 * 3600 * 1000;
  const eligible = accounts.filter(
    (a) => a.status !== 101 && !(a.status === 2 && a.disabledChecked) && (lastBackfillAt[a.id] || 0) < staleCutoff
  );

  const batchSlice = eligible.slice(0, maxAccounts);
  if (batchSlice.length === 0) {
    return { history, lastBackfillAt };
  }

  const requests = batchSlice.map((acc) => ({
    key: acc.id,
    relativeUrl: `${acc.id}/insights?level=campaign&date_preset=last_30d&time_increment=1&fields=campaign_id,campaign_name,spend,actions,action_values&limit=500`,
  }));

  const responses = await graphBatch(requests, { ...opts, token });
  const accMap = new Map(batchSlice.map((a) => [a.id, a]));
  const nextHistory = { ...history };
  const nextBackfillAt = { ...lastBackfillAt };
  const touchedDates = new Set();

  for (const resp of responses) {
    if (!resp.ok) continue;
    const acc = accMap.get(resp.key);
    if (!acc) continue;
    nextBackfillAt[acc.id] = now;

    const rows = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
    const nextUrl = resp.data?.paging?.next;
    if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
      try {
        const extra = await graphGetAll(nextUrl, {}, { ...opts, token });
        rows.push(...extra);
      } catch (err) {
        if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) {
          throw err;
        }
      }
    }

    const byDate = new Map();
    for (const row of rows) {
      const dateKey = row.date_start;
      if (!dateKey) continue;
      if (!byDate.has(dateKey)) {
        byDate.set(dateKey, { spend: 0, conv: 0, revenue: 0, byVertical: {} });
      }
      const verticalId = resolveVertical({
        campaignId: row.campaign_id,
        campaignName: row.campaign_name,
        accountId: acc.id,
        verticals,
        campaignVertical,
        accountVertical,
      });
      const entry = buildHistoryEntry({
        insight: row,
        account: acc,
        settings,
        payouts,
        accountCategory,
        verticals,
        campaignId: row.campaign_id,
        verticalId,
      });
      const accDay = byDate.get(dateKey);
      accDay.spend += entry.spend;
      accDay.conv += entry.conv;
      accDay.revenue += entry.revenue;
      addBucket(accDay.byVertical, verticalId || "none", entry);
    }

    for (const [dateKey, accDay] of byDate.entries()) {
      nextHistory[dateKey] = { ...(nextHistory[dateKey] || {}), [acc.id]: accDay };
      touchedDates.add(dateKey);
    }
  }

  for (const dateKey of touchedDates) {
    nextHistory[dateKey] = {
      ...nextHistory[dateKey],
      byVertical: recomputeDayByVertical(nextHistory[dateKey], accountVertical),
    };
  }

  return { history: nextHistory, lastBackfillAt: nextBackfillAt };
}

/**
 * Update today's slice of history from current snapshot accounts and today's campaigns.
 */
export function updateTodayHistory({
  history,
  accounts,
  campaignsToday = null,
  settings,
  payouts,
  accountCategory,
  verticals = [],
  campaignVertical = {},
  accountVertical = {},
  now = Date.now(),
}) {
  const todayKey = getLocalDateKey(now);
  const nextHistory = { ...history };
  const dayData = { ...(nextHistory[todayKey] || {}) };

  const campaignsByAcc = new Map();
  if (Array.isArray(campaignsToday)) {
    for (const c of campaignsToday) {
      if (!c?.accountId) continue;
      if (!campaignsByAcc.has(c.accountId)) campaignsByAcc.set(c.accountId, []);
      campaignsByAcc.get(c.accountId).push(c);
    }
  }

  for (const acc of accounts) {
    const accCampaigns = campaignsByAcc.get(acc.id);
    if (accCampaigns && accCampaigns.length > 0) {
      const accDay = { spend: 0, conv: 0, revenue: 0, byVertical: {} };
      for (const c of accCampaigns) {
        const verticalId = resolveVertical({
          campaignId: c.campaignId,
          campaignName: c.campaignName,
          accountId: acc.id,
          verticals,
          campaignVertical,
          accountVertical,
        });
        const entry = buildHistoryEntry({
          insight: c,
          account: acc,
          settings,
          payouts,
          accountCategory,
          verticals,
          campaignId: c.campaignId,
          verticalId,
        });
        accDay.spend += entry.spend;
        accDay.conv += entry.conv;
        accDay.revenue += entry.revenue;
        addBucket(accDay.byVertical, verticalId || "none", entry);
      }
      if (accDay.spend > 0 || accDay.conv > 0 || accDay.revenue > 0 || dayData[acc.id]) {
        dayData[acc.id] = accDay;
      }
      continue;
    }

    const todayInsight = acc.insights?.today;
    if (!todayInsight) continue;
    const vId = accountVertical?.[acc.id] || null;
    const entry = buildHistoryEntry({
      insight: todayInsight,
      account: acc,
      settings,
      payouts,
      accountCategory,
      verticals,
      verticalId: vId,
    });
    if (entry.spend > 0 || entry.conv > 0 || entry.revenue > 0 || dayData[acc.id]) {
      const byV = {};
      if (entry.spend > 0 || entry.conv > 0 || entry.revenue > 0) {
        byV[vId || "none"] = { ...entry };
      }
      dayData[acc.id] = { ...entry, byVertical: byV };
    }
  }

  dayData.byVertical = recomputeDayByVertical(dayData, accountVertical);
  nextHistory[todayKey] = dayData;
  return nextHistory;
}

/**
 * Load disapproved ads for active accounts (status === 1).
 * Returns { [actId]: [{ id, name, campaignName, feedback }] }.
 */
export async function loadDisapprovedAds(accounts, token, opts = {}) {
  const active = accounts.filter((a) => a.status === 1);
  if (active.length === 0) return {};

  const filtering = encodeURIComponent(
    JSON.stringify([{ field: "effective_status", operator: "IN", value: ["DISAPPROVED"] }])
  );
  const requests = active.map((acc) => ({
    key: acc.id,
    relativeUrl: `${acc.id}/ads?fields=id,name,campaign{name},ad_review_feedback&filtering=${filtering}&limit=50`,
  }));

  const responses = await graphBatch(requests, { ...opts, token });
  const byAccount = {};

  for (const resp of responses) {
    if (!resp.ok) continue;
    const ads = Array.isArray(resp.data?.data) ? resp.data.data : [];
    byAccount[resp.key] = ads.map((ad) => ({
      id: ad.id,
      name: ad.name || ad.id,
      campaignName: ad.campaign?.name || "",
      feedback:
        ad.ad_review_feedback?.global
          ? Object.values(ad.ad_review_feedback.global).join("; ")
          : "",
    }));
  }

  return byAccount;
}

/**
 * Fetch fresh USD FX rates from open.er-api.com.
 */
export async function fetchFxRates() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/USD", {
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    if (!json || json.result !== "success" || !json.rates) {
      throw new Error("Некорректный ответ сервиса курсов валют");
    }
    return {
      rates: json.rates,
      updatedAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export { collectActionTypes };
