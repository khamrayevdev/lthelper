/**
 * Аналитика (On-demand breakdown analytics: По часам, Гео, Плейсменты, Креативы).
 */

import { getActiveProfile } from "../../src/lib/store.js";
import { periodQuery } from "../../src/lib/fb.js";
import { graphGet, graphGetAll, graphBatch, GraphApiError } from "../../src/lib/graph.js";
import {
  convertCurrency,
  evaluateEntityMetrics,
  resolveVertical,
  resolvePayout,
  computeMetrics,
  resolveEventPlan,
  hasConversionSetup,
} from "../../src/lib/metrics.js";
import {
  formatMoney,
  formatNumber,
  formatPct,
  PERIOD_LABELS,
} from "../../src/lib/format.js";
import { creativeName, creativeKey, creativeGroups } from "../../src/lib/creatives.js";
import { h, mount } from "../components/dom.js";
import { buildSortableTable } from "../components/table.js";
import { renderHourlyChart } from "../components/chart.js";

const SUBTABS = [
  { key: "hourly", label: "По часам" },
  { key: "geo", label: "Гео" },
  { key: "placements", label: "Плейсменты" },
  { key: "creatives", label: "Креативы" },
];

const BREAKDOWN_FIELDS =
  "campaign_id,campaign_name,spend,actions,action_values,impressions,clicks";
const AD_FIELDS =
  "ad_id,ad_name,campaign_id,campaign_name,spend,impressions,clicks,ctr,actions,action_values";

let loadingState = {
  active: false,
  cancelled: false,
  subTab: "",
  done: 0,
  total: 0,
  error: "",
};

function countryFlag(code) {
  if (!code || typeof code !== "string") return "🏳️";
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return "🏳️";
  return String.fromCodePoint(
    0x1f1e6 + upper.charCodeAt(0) - 65,
    0x1f1e6 + upper.charCodeAt(1) - 65
  );
}

function buildRelativeUrl(accountId, period, subTab, timeZone) {
  const p = periodQuery(period, timeZone);
  switch (subTab) {
    case "hourly":
      return `${accountId}/insights?level=campaign&${p}&breakdowns=hourly_stats_aggregated_by_advertiser_time_zone&fields=${BREAKDOWN_FIELDS}&limit=500`;
    case "geo":
      return `${accountId}/insights?level=campaign&${p}&breakdowns=country&fields=${BREAKDOWN_FIELDS}&limit=500`;
    case "placements":
      return `${accountId}/insights?level=campaign&${p}&breakdowns=publisher_platform,platform_position&fields=${BREAKDOWN_FIELDS}&limit=500`;
    case "creatives":
      return `${accountId}/insights?level=ad&${p}&fields=${AD_FIELDS}&limit=500`;
    default:
      return "";
  }
}

async function fetchCreativeThumbnails(adIds, token, opts) {
  const thumbs = {};
  const uniqueIds = Array.from(new Set(adIds.filter(Boolean)));
  const CHUNK = 50;

  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    if (loadingState.cancelled) break;
    const chunk = uniqueIds.slice(i, i + CHUNK);
    try {
      const data = await graphGet(
        "",
        { ids: chunk.join(","), fields: "creative{thumbnail_url}" },
        { ...opts, token, timeoutMs: 12000 }
      );
      if (data && typeof data === "object") {
        for (const adId of chunk) {
          const url = data[adId]?.creative?.thumbnail_url;
          if (url) thumbs[adId] = url;
        }
      }
    } catch (err) {
      if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) {
        throw err;
      }
      // Fallback to batch if a single deleted/inaccessible ID caused /?ids=... to fail
      try {
        const batchReqs = chunk.map((id) => ({
          key: id,
          relativeUrl: `${encodeURIComponent(id)}?fields=${encodeURIComponent("creative{thumbnail_url}")}`,
        }));
        const resps = await graphBatch(batchReqs, { ...opts, token });
        for (const r of resps) {
          if (r.ok && r.data?.creative?.thumbnail_url) {
            thumbs[r.key] = r.data.creative.thumbnail_url;
          }
        }
      } catch (batchErr) {
        if (batchErr instanceof GraphApiError && (batchErr.isRateLimit || batchErr.isTokenExpired)) {
          throw batchErr;
        }
      }
    }
  }

  return thumbs;
}

async function fetchAnalyticsSubTab(root, ctx, subTab) {
  const state = ctx.state;
  const profile = getActiveProfile(state);
  if (!profile?.token) return;

  const sameProfile = state.snapshot?.profileId === profile.id;
  const accounts = sameProfile ? state.snapshot?.accounts || [] : [];
  const targets = accounts.filter((a) => (a.insights?.[ctx.period]?.spend || 0) > 0);

  if (targets.length === 0) {
    ctx.showToast("Нет кабинетов со спендом за выбранный период", "warn");
    return;
  }

  const persistRateLimit = async (rl) => {
    await ctx.updateAppState(
      (cur) => ({ ...cur, rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason } }),
      { rerender: false }
    );
  };

  const opts = {
    apiVersion: state.apiVersion || "v23.0",
    rateLimit: ctx.state.rateLimit,
    onRateLimit: persistRateLimit,
  };

  loadingState = {
    active: true,
    cancelled: false,
    subTab,
    done: 0,
    total: targets.length,
    error: "",
  };
  renderAnalyticsView(root, ctx);

  const collected = [];
  const BATCH_CHUNK = 15;

  try {
    for (let i = 0; i < targets.length; i += BATCH_CHUNK) {
      if (loadingState.cancelled) break;
      const slice = targets.slice(i, i + BATCH_CHUNK);
      const requests = slice.map((acc) => ({
        key: acc.id,
        relativeUrl: buildRelativeUrl(acc.id, ctx.period, subTab, acc.timezone),
      }));
      const responses = await graphBatch(requests, { ...opts, token: profile.token });
      if (loadingState.cancelled) break;

      for (const resp of responses) {
        if (!resp.ok) continue;
        const accountId = resp.key;
        const rows = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
        const nextUrl = resp.data?.paging?.next;
        if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl) && !loadingState.cancelled) {
          try {
            const extra = await graphGetAll(nextUrl, {}, { ...opts, token: profile.token });
            rows.push(...extra);
          } catch (err) {
            if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) {
              throw err;
            }
          }
        }
        for (const r of rows) {
          collected.push({ ...r, accountId });
        }
      }

      loadingState.done = Math.min(targets.length, i + slice.length);
      if (ctx.activeView === "analytics") {
        renderAnalyticsView(root, ctx);
      }
    }

    if (loadingState.cancelled) {
      ctx.showToast("Загрузка аналитики отменена", "info", 2000);
      return;
    }

    let thumbs = {};
    if (subTab === "creatives" && collected.length > 0) {
      const adIds = collected.map((r) => r.ad_id).filter(Boolean);
      thumbs = await fetchCreativeThumbnails(adIds, profile.token, opts);
      if (loadingState.cancelled) {
        ctx.showToast("Загрузка аналитики отменена", "info", 2000);
        return;
      }
    }

    const cacheKey = `${profile.id}:${ctx.period}`;
    if (!ctx.analyticsCache[cacheKey]) {
      ctx.analyticsCache[cacheKey] = {};
    }
    ctx.analyticsCache[cacheKey][subTab] = {
      loadedAt: Date.now(),
      rows: collected,
      thumbs,
    };
  } catch (err) {
    loadingState.error =
      err instanceof GraphApiError
        ? err.ruMessage
        : err?.message || "Ошибка загрузки аналитики.";
    ctx.showToast(loadingState.error, "danger");
  } finally {
    loadingState.active = false;
    loadingState.cancelled = false;
    if (ctx.activeView === "analytics") {
      renderAnalyticsView(root, ctx);
    }
  }
}

function evaluateBreakdownRows(rawRows, ctx) {
  const state = ctx.state;
  const settings = state.settings || {};
  const fx = settings.fxRates || {};
  const dispCur = settings.displayCurrency || "";
  const activeProfile = getActiveProfile(state);
  const accounts =
    activeProfile && state.snapshot?.profileId === activeProfile.id
      ? state.snapshot?.accounts || []
      : [];
  const accMap = new Map(accounts.map((a) => [a.id, a]));
  const verticalFilter = ctx.ui?.vertical || "all";

  const out = [];
  for (const r of rawRows || []) {
    const acc = accMap.get(r.accountId) || { id: r.accountId, currency: "USD" };
    const verticalId = resolveVertical({
      campaignId: r.campaign_id,
      campaignName: r.campaign_name,
      accountId: r.accountId,
      verticals: state.verticals,
      campaignVertical: state.campaignVertical,
      accountVertical: state.accountVertical,
    });
    if (verticalFilter !== "all" && (verticalId || "none") !== verticalFilter) {
      continue;
    }
    const payoutUsd = resolvePayout({
      campaignId: r.campaign_id,
      verticalId,
      accountId: r.accountId,
      categoryId: state.accountCategory?.[r.accountId],
      payouts: state.payouts,
      defaultPayout: settings.defaultPayout,
    });
    const m = evaluateEntityMetrics({
      insight: r,
      accountCurrency: acc.currency,
      displayCurrency: dispCur,
      fxRates: fx,
      payoutUsd,
      plan: resolveEventPlan({ verticalId, verticals: state.verticals, settings }),
    });
    out.push({ raw: r, metrics: m, verticalId });
  }
  return out;
}

function aggregateByKey(evaluatedRows, getKeyMeta, dispCur, fx) {
  const groups = new Map();
  const sumCur = dispCur || "USD";

  for (const item of evaluatedRows) {
    const meta = getKeyMeta(item.raw, item);
    if (!meta || !meta.key) continue;
    if (!groups.has(meta.key)) {
      groups.set(meta.key, {
        ...meta,
        id: meta.key,
        spendUsd: 0,
        conv: 0,
        revUsd: 0,
        impressions: 0,
        clicks: 0,
      });
    }
    const g = groups.get(meta.key);
    g.spendUsd += item.metrics.spendUsd;
    g.conv += item.metrics.conv;
    g.revUsd += item.metrics.revenueUsd;
    g.impressions += item.metrics.impressions;
    g.clicks += item.metrics.clicks;
  }

  return Array.from(groups.values()).map((g) => {
    const spend = convertCurrency(g.spendUsd, "USD", sumCur, fx);
    const revenue = convertCurrency(g.revUsd, "USD", sumCur, fx);
    const m = computeMetrics({
      spend,
      conversions: g.conv,
      revenue,
      impressions: g.impressions,
      clicks: g.clicks,
    });
    return {
      ...g,
      ...m,
      spendUsd: g.spendUsd,
      revUsd: g.revUsd,
      profitUsd: g.revUsd - g.spendUsd,
      currency: sumCur,
    };
  });
}

function sortGeneric(rows, sortBy, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const getV = (r) => {
      switch (sortBy) {
        case "label":
          return (r.label || r.adName || "").toLowerCase();
        case "campaign":
          return (r.campaignName || "").toLowerCase();
        case "ads":
          return r.ads || 0;
        case "spend":
          return r.spendUsd;
        case "ctr":
          return r.ctr ?? -1;
        case "conv":
          return r.conv;
        case "cpa":
          return r.cpa ?? Number.MAX_SAFE_INTEGER;
        case "revenue":
          return r.revUsd;
        case "profit":
          return r.profitUsd;
        case "roi":
          return r.roi ?? -999999;
        default:
          return r.spendUsd;
      }
    };
    const va = getV(a);
    const vb = getV(b);
    if (typeof va === "string" && typeof vb === "string") {
      return va.localeCompare(vb, "ru") * dir;
    }
    return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
  });
}

function makeTotalsFooter(rows, sumCur, hasConvEvent, labelColKey, extraEmptyKeys = []) {
  let spend = 0;
  let conv = 0;
  let revenue = 0;
  let impressions = 0;
  let clicks = 0;
  for (const r of rows) {
    spend += r.spend;
    conv += r.conv;
    revenue += r.revenue;
    impressions += r.impressions || 0;
    clicks += r.clicks || 0;
  }
  const tot = computeMetrics({ spend, conversions: conv, revenue, impressions, clicks });
  const map = {
    [labelColKey]: `Итого (${rows.length})`,
    spend: formatMoney(tot.spend, sumCur),
    ctr: tot.ctr !== null ? formatPct(tot.ctr, { signed: false, decimals: 2 }) : "—",
    conv: hasConvEvent ? formatNumber(tot.conv) : "—",
    cpa: hasConvEvent ? formatMoney(tot.cpa, sumCur) : "—",
    revenue: hasConvEvent ? formatMoney(tot.revenue, sumCur) : "—",
    profit: hasConvEvent
      ? h(
          "span",
          { className: tot.profit >= 0 ? "tone-profit" : "tone-loss" },
          formatMoney(tot.profit, sumCur, { signed: true })
        )
      : "—",
    roi: hasConvEvent ? formatPct(tot.roi) : "—",
  };
  for (const k of extraEmptyKeys) map[k] = "";
  return map;
}

function renderHourlySubTab(evaluatedRows, ctx) {
  const state = ctx.state;
  const dispCur = state.settings?.displayCurrency || "USD";
  const fx = state.settings?.fxRates || {};
  const hasConvEvent = hasConversionSetup(ctx.state);

  const buckets = aggregateByKey(
    evaluatedRows,
    (raw) => {
      const hStr = String(raw.hourly_stats_aggregated_by_advertiser_time_zone || "");
      const m = hStr.match(/^(\d{1,2})/);
      if (!m) return null;
      const hour = Number(m[1]);
      if (!Number.isFinite(hour) || hour < 0 || hour > 23) return null;
      const hh = String(hour).padStart(2, "0");
      return { key: String(hour), hour, label: `${hh}:00–${hh}:59` };
    },
    dispCur,
    fx
  );

  const byHour = new Map(buckets.map((b) => [b.hour, b]));
  const hours = [];
  for (let hIdx = 0; hIdx < 24; hIdx++) {
    const existing = byHour.get(hIdx);
    const hh = String(hIdx).padStart(2, "0");
    hours.push(
      existing || {
        id: String(hIdx),
        hour: hIdx,
        label: `${hh}:00–${hh}:59`,
        spend: 0,
        conv: 0,
        revenue: 0,
        profit: 0,
        roi: null,
        cpa: null,
        impressions: 0,
        clicks: 0,
      }
    );
  }

  // Determine best 3 & worst 3 hours among active hours with ROI
  if (hasConvEvent) {
    // Best = highest ROI among hours that actually converted (ties → more profit).
    // Worst = biggest loss in money, so a $2 hour at −100% doesn't outrank a $40 one.
    const best = hours
      .filter((item) => item.spend > 0 && item.conv > 0 && item.roi !== null)
      .sort((a, b) => b.roi - a.roi || b.profit - a.profit)
      .slice(0, 3);
    const bestSet = new Set(best.map((x) => x.hour));
    const worstSet = new Set(
      hours
        .filter((item) => item.spend > 0 && item.profit < 0 && !bestSet.has(item.hour))
        .sort((a, b) => a.profit - b.profit)
        .slice(0, 3)
        .map((x) => x.hour)
    );
    for (const item of hours) {
      if (bestSet.has(item.hour)) item.rankTone = "best";
      else if (worstSet.has(item.hour)) item.rankTone = "worst";
      else item.rankTone = "";
    }
  }

  const chart = renderHourlyChart({ hours, currency: dispCur, hasConvEvent });
  const footerMap = makeTotalsFooter(hours, dispCur, hasConvEvent, "label");
  const columns = [
    {
      key: "label",
      label: "Час",
      sortable: false,
      render: (r) =>
        h(
          "span",
          null,
          r.label,
          r.rankTone === "best"
            ? h("span", { className: "hour-badge hour-badge--best" }, "Топ")
            : r.rankTone === "worst"
            ? h("span", { className: "hour-badge hour-badge--worst" }, "Худш.")
            : null
        ),
    },
    { key: "spend", label: "Спенд", align: "right", sortable: false, render: (r) => formatMoney(r.spend, dispCur) },
    { key: "conv", label: "Конв.", align: "right", sortable: false, render: (r) => (hasConvEvent ? formatNumber(r.conv) : "—") },
    { key: "cpa", label: "CPA", align: "right", sortable: false, render: (r) => (hasConvEvent ? formatMoney(r.cpa, dispCur) : "—") },
    {
      key: "roi",
      label: "ROI",
      align: "right",
      sortable: false,
      render: (r) => {
        if (!hasConvEvent || r.roi === null) return h("span", { className: "roi-pill roi-pill--flat" }, "—");
        return h(
          "span",
          { className: `roi-pill ${r.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
          formatPct(r.roi)
        );
      },
    },
  ];

  const table = buildSortableTable({
    columns,
    rows: hours,
    footerCells: columns.map((c) => footerMap[c.key] ?? ""),
  });

  return h("div", null, chart, table);
}

function renderBreakdownTable(evaluatedRows, ctx, root, mode) {
  const state = ctx.state;
  const vs = ctx.viewState.analytics;
  const dispCur = state.settings?.displayCurrency || "USD";
  const fx = state.settings?.fxRates || {};
  const hasConvEvent = hasConversionSetup(ctx.state);

  const rows = aggregateByKey(
    evaluatedRows,
    (raw) => {
      if (mode === "geo") {
        const code = String(raw.country || "").toUpperCase() || "—";
        return { key: code, code, label: `${countryFlag(code)} ${code}` };
      }
      const platform = raw.publisher_platform || "unknown";
      const pos = raw.platform_position || "unknown";
      return { key: `${platform}::${pos}`, label: `${platform} · ${pos}` };
    },
    dispCur,
    fx
  );

  const sorted = sortGeneric(rows, vs.sortBy, vs.sortDir);
  const footerMap = makeTotalsFooter(sorted, dispCur, hasConvEvent, "label");

  const columns = [
    {
      key: "label",
      label: mode === "geo" ? "Страна" : "Плейсмент",
      render: (r) => r.label,
    },
    { key: "spend", label: "Спенд", align: "right", render: (r) => formatMoney(r.spend, dispCur) },
    { key: "conv", label: "Конв.", align: "right", render: (r) => (hasConvEvent ? formatNumber(r.conv) : "—") },
    { key: "cpa", label: "CPA", align: "right", render: (r) => (hasConvEvent ? formatMoney(r.cpa, dispCur) : "—") },
    { key: "revenue", label: "Доход", align: "right", render: (r) => (hasConvEvent ? formatMoney(r.revenue, dispCur) : "—") },
    {
      key: "profit",
      label: "Профит",
      align: "right",
      render: (r) =>
        hasConvEvent
          ? h(
              "span",
              { className: r.profit >= 0 ? "tone-profit" : "tone-loss" },
              formatMoney(r.profit, dispCur, { signed: true })
            )
          : "—",
    },
    {
      key: "roi",
      label: "ROI",
      align: "right",
      render: (r) => {
        if (!hasConvEvent || r.roi === null) return h("span", { className: "roi-pill roi-pill--flat" }, "—");
        return h(
          "span",
          { className: `roi-pill ${r.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
          formatPct(r.roi)
        );
      },
    },
  ];

  return buildSortableTable({
    columns,
    rows: sorted,
    sortBy: vs.sortBy,
    sortDir: vs.sortDir,
    onSort: (key) => {
      if (vs.sortBy === key) vs.sortDir = vs.sortDir === "desc" ? "asc" : "desc";
      else {
        vs.sortBy = key;
        vs.sortDir = key === "label" ? "asc" : "desc";
      }
      renderAnalyticsView(root, ctx);
    },
    footerCells: columns.map((c) => footerMap[c.key] ?? ""),
    emptyNode: "Нет данных по выбранному срезу.",
  });
}

function renderCreativeThumb(url) {
  const placeholder = h("div", { className: "creative-thumb-placeholder" }, "IMG");
  if (!url) return placeholder;
  const wrap = h("div");
  const img = h("img", {
    src: url,
    width: "48",
    height: "48",
    alt: "",
    className: "creative-thumb",
  });
  img.addEventListener("error", () => {
    img.replaceWith(placeholder);
  });
  wrap.appendChild(img);
  return wrap;
}

function renderCreativesSubTab(evaluatedRows, thumbs, ctx, root) {
  const state = ctx.state;
  const vs = ctx.viewState.analytics;
  const dispCur = state.settings?.displayCurrency || "USD";
  const fx = state.settings?.fxRates || {};
  const hasConvEvent = hasConversionSetup(ctx.state);
  const grouped = vs.creativeGroup !== "ad";

  const groups = grouped ? creativeGroups(evaluatedRows) : null;
  const accNames = new Map((state.snapshot?.accounts || []).map((a) => [a.id, a.name]));
  const typeNames = new Map((state.verticals || []).map((v) => [v.id, v.name]));

  const rows = aggregateByKey(
    evaluatedRows,
    (raw, item) => {
      const adId = raw.ad_id || "";
      if (!adId) return null;
      const adName = raw.ad_name || adId;
      if (grouped) {
        const key = creativeKey(adName, item.verticalId);
        const g = groups.get(key);
        return {
          key,
          label: creativeName(adName),
          adName: creativeName(adName),
          subLabel: typeNames.size ? typeNames.get(item.verticalId) || "Без типа" : "",
          ads: g.ads,
          accounts: g.accountIds.map((id) => accNames.get(id) || id),
          // Different pictures here mean different creatives share one name.
          thumbUrls: [...new Set(g.topAdIds.map((id) => thumbs?.[id]).filter(Boolean))],
        };
      }
      return {
        key: adId,
        label: adName,
        adName,
        subLabel: adId,
        campaignName: raw.campaign_name || "",
        thumbUrls: [thumbs?.[adId] || ""],
      };
    },
    dispCur,
    fx
  );

  const activeSortBy = vs.sortBy || "profit";
  const sorted = sortGeneric(rows, activeSortBy, vs.sortDir);
  const footerMap = makeTotalsFooter(sorted, dispCur, hasConvEvent, "label", ["campaign", "ads"]);

  const columns = [
    {
      key: "label",
      label: "Креатив",
      render: (r) =>
        h(
          "div",
          { className: `creative-cell${r.thumbUrls.length > 1 ? " creative-cell--multi" : ""}`, style: { maxWidth: "260px" } },
          (r.thumbUrls.length ? r.thumbUrls : [""]).map((url) => renderCreativeThumb(url)),
          h(
            "div",
            { className: "acc-titles" },
            h("span", { className: "acc-name-line", title: r.adName }, r.adName),
            h("span", { className: "acc-bm" }, r.subLabel)
          )
        ),
    },
    grouped
      ? {
          key: "ads",
          label: "Где крутится",
          render: (r) =>
            h(
              "span",
              { className: "tone-muted", title: r.accounts.join("\n") },
              `Объявл.: ${r.ads} · каб.: ${r.accounts.length}`
            ),
        }
      : {
          key: "campaign",
          label: "Кампания",
          render: (r) =>
            h("span", { className: "tone-muted", title: r.campaignName }, r.campaignName || "—"),
        },
    { key: "spend", label: "Спенд", align: "right", render: (r) => formatMoney(r.spend, dispCur) },
    {
      key: "ctr",
      label: "CTR",
      align: "right",
      render: (r) => (r.ctr !== null ? formatPct(r.ctr, { signed: false, decimals: 2 }) : "—"),
    },
    { key: "conv", label: "Конв.", align: "right", render: (r) => (hasConvEvent ? formatNumber(r.conv) : "—") },
    { key: "cpa", label: "CPA", align: "right", render: (r) => (hasConvEvent ? formatMoney(r.cpa, dispCur) : "—") },
    {
      key: "profit",
      label: "Профит",
      align: "right",
      render: (r) =>
        hasConvEvent
          ? h(
              "span",
              { className: r.profit >= 0 ? "tone-profit" : "tone-loss" },
              formatMoney(r.profit, dispCur, { signed: true })
            )
          : "—",
    },
    {
      key: "roi",
      label: "ROI",
      align: "right",
      render: (r) => {
        if (!hasConvEvent || r.roi === null) return h("span", { className: "roi-pill roi-pill--flat" }, "—");
        return h(
          "span",
          { className: `roi-pill ${r.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
          formatPct(r.roi)
        );
      },
    },
  ];

  return buildSortableTable({
    columns,
    rows: sorted,
    sortBy: activeSortBy,
    sortDir: vs.sortDir,
    onSort: (key) => {
      if (vs.sortBy === key) vs.sortDir = vs.sortDir === "desc" ? "asc" : "desc";
      else {
        vs.sortBy = key;
        vs.sortDir = key === "label" || key === "campaign" ? "asc" : "desc";
      }
      renderAnalyticsView(root, ctx);
    },
    footerCells: columns.map((c) => footerMap[c.key] ?? ""),
    emptyNode: "Креативы со спендом не найдены.",
  });
}

export function renderAnalyticsView(root, ctx) {
  const state = ctx.state;
  const profile = getActiveProfile(state);

  if (!profile) {
    mount(
      root,
      h("div", { className: "table-empty" }, "Подключите профиль Facebook на вкладке «Кабинеты».")
    );
    return;
  }

  const sameProfile = state.snapshot?.profileId === profile.id;
  const verticalFilter = ctx.ui?.vertical || "all";
  const hasCampaignSnap =
    sameProfile &&
    Boolean(state.snapshot?.campaigns) &&
    Array.isArray(state.snapshot.campaigns[ctx.period]);

  if (verticalFilter !== "all" && !hasCampaignSnap) {
    mount(
      root,
      h(
        "div",
        { className: "table-empty" },
        h("p", null, "Нет данных по кампаниям — нажмите Обновить"),
        h(
          "button",
          {
            type: "button",
            className: "btn btn--primary",
            disabled: ctx.isRefreshing,
            onClick: () => ctx.refresh(true),
          },
          ctx.isRefreshing ? "Обновляем…" : "Обновить"
        )
      )
    );
    return;
  }

  const vs = ctx.viewState.analytics;
  const subTab = vs.subTab || "hourly";
  const cacheKey = `${profile.id}:${ctx.period}`;
  const cached = ctx.analyticsCache[cacheKey]?.[subTab] || null;

  const subTabsNode = h(
    "div",
    { className: "segmented" },
    SUBTABS.map((t) =>
      h(
        "button",
        {
          type: "button",
          className: `segment ${subTab === t.key ? "is-active" : ""}`,
          onClick: () => {
            vs.subTab = t.key;
            if (t.key === "creatives") {
              vs.sortBy = "profit";
              vs.sortDir = vs.creativeOrder === "worst" ? "asc" : "desc";
            } else {
              vs.sortBy = "spend";
              vs.sortDir = "desc";
            }
            renderAnalyticsView(root, ctx);
          },
        },
        t.label
      )
    )
  );

  const loadBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      disabled: loadingState.active,
      onClick: () => fetchAnalyticsSubTab(root, ctx, subTab),
    },
    loadingState.active && loadingState.subTab === subTab
      ? "Загрузка…"
      : cached
      ? "Обновить"
      : "Загрузить"
  );

  const cancelBtn = loadingState.active
    ? h(
        "button",
        {
          type: "button",
          className: "btn btn--danger",
          onClick: () => {
            loadingState.cancelled = true;
            loadingState.active = false;
            renderAnalyticsView(root, ctx);
          },
        },
        "Отмена"
      )
    : null;

  const creativeToggle =
    subTab === "creatives" && cached
      ? h(
          "div",
          { className: "segmented" },
          h(
            "button",
            {
              type: "button",
              className: `segment ${vs.creativeOrder !== "worst" ? "is-active" : ""}`,
              onClick: () => {
                vs.creativeOrder = "best";
                vs.sortBy = "profit";
                vs.sortDir = "desc";
                renderAnalyticsView(root, ctx);
              },
            },
            "Топ"
          ),
          h(
            "button",
            {
              type: "button",
              className: `segment ${vs.creativeOrder === "worst" ? "is-active" : ""}`,
              onClick: () => {
                vs.creativeOrder = "worst";
                vs.sortBy = "profit";
                vs.sortDir = "asc";
                renderAnalyticsView(root, ctx);
              },
            },
            "Худшие"
          )
        )
      : null;

  const creativeGroupToggle =
    subTab === "creatives" && cached
      ? h(
          "div",
          { className: "segmented", role: "group", "aria-label": "Группировка креативов" },
          [
            ["name", "По названию", "Одинаковые названия из всех кабинетов — одна строка («01» и «01 - Copy» вместе)"],
            ["ad", "По объявлениям", "Каждое объявление отдельно"],
          ].map(([value, label, title]) => {
            const active = (vs.creativeGroup === "ad" ? "ad" : "name") === value;
            return h(
              "button",
              {
                type: "button",
                className: `segment ${active ? "is-active" : ""}`,
                "aria-pressed": String(active),
                title,
                onClick: () => {
                  vs.creativeGroup = value;
                  renderAnalyticsView(root, ctx);
                },
              },
              label
            );
          })
        )
      : null;

  const toolbar = h("div", { className: "toolbar" }, subTabsNode, loadBtn, cancelBtn, creativeGroupToggle, creativeToggle);

  let progressBar = null;
  if (loadingState.active) {
    const pct = loadingState.total > 0 ? Math.round((loadingState.done / loadingState.total) * 100) : 0;
    progressBar = h(
      "div",
      { className: "progress-box" },
      h("span", null, `Загрузка аналитики: ${loadingState.done} / ${loadingState.total} каб.`),
      h(
        "div",
        { className: "progress-track" },
        h("div", { className: "progress-fill", style: { width: `${pct}%` } })
      )
    );
  }

  if (!cached && !loadingState.active) {
    mount(
      root,
      toolbar,
      h(
        "div",
        { className: "table-empty" },
        h(
          "p",
          null,
          `Нажмите «Загрузить», чтобы загрузить за период «${PERIOD_LABELS[ctx.period]}» срез «${
            SUBTABS.find((t) => t.key === subTab)?.label || ""
          }» по кабинетам со спендом.`
        ),
        loadingState.error ? h("p", { className: "tone-loss" }, loadingState.error) : null
      )
    );
    return;
  }

  if (!cached) {
    mount(root, toolbar, progressBar);
    return;
  }

  const evaluated = evaluateBreakdownRows(cached.rows, ctx);
  let content = null;
  if (subTab === "hourly") {
    content = renderHourlySubTab(evaluated, ctx);
  } else if (subTab === "geo") {
    content = renderBreakdownTable(evaluated, ctx, root, "geo");
  } else if (subTab === "placements") {
    content = renderBreakdownTable(evaluated, ctx, root, "placements");
  } else if (subTab === "creatives") {
    content = renderCreativesSubTab(evaluated, cached.thumbs, ctx, root);
  }

  mount(root, toolbar, progressBar, content);
}
