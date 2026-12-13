/**
 * Статистика (Campaign-level Stats) view.
 */

import { getActiveProfile } from "../../src/lib/store.js";
import { loadCampaignInsights } from "../../src/lib/fb.js";
import { GraphApiError } from "../../src/lib/graph.js";
import {
  convertCurrency,
  evaluateEntityMetrics,
  resolveVertical,
  resolvePayout,
  computeMetrics,
  resolveEventPlan,
  EVENT_CATALOG,
  hasConversionSetup,
} from "../../src/lib/metrics.js";
import {
  formatMoney,
  formatNumber,
  formatPct,
  toCsv,
  PERIOD_LABELS,
} from "../../src/lib/format.js";
import { h, mount, downloadTextFile } from "../components/dom.js";
import { buildSortableTable } from "../components/table.js";

let loadingState = {
  active: false,
  done: 0,
  total: 0,
  error: "",
};

async function fetchCampaignsForProfile(root, ctx) {
  const state = ctx.state;
  const profile = getActiveProfile(state);
  if (!profile?.token) return;

  const accounts =
    state.snapshot?.profileId === profile.id ? state.snapshot?.accounts || [] : [];
  const activeAccounts = accounts.filter((a) => a.status === 1);
  const targets =
    activeAccounts.length > 0
      ? activeAccounts
      : accounts.filter((a) => a.status !== 101 && a.status !== 2);

  if (targets.length === 0) {
    ctx.showToast("Нет активных кабинетов для загрузки кампаний", "warn");
    return;
  }

  loadingState = { active: true, done: 0, total: targets.length, error: "" };
  renderStatsView(root, ctx);

  const collected = [];
  const persistRateLimit = async (rl) => {
    await ctx.updateAppState(
      (cur) => ({ ...cur, rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason } }),
      { rerender: false }
    );
  };

  try {
    for (const acc of targets) {
      const rows = await loadCampaignInsights(acc.id, ctx.period, profile.token, {
        timeZone: acc.timezone,
        reportTz: state.settings?.reportTz || "",
        apiVersion: state.apiVersion || "v23.0",
        rateLimit: ctx.state.rateLimit,
        onRateLimit: persistRateLimit,
      });
      for (const r of rows) {
        collected.push({ ...r, account: acc });
      }
      loadingState.done += 1;
      if (ctx.activeView === "stats") {
        renderStatsView(root, ctx);
      }
    }

    const cacheKey = `${profile.id}:${ctx.period}`;
    ctx.campaignCache[cacheKey] = {
      loadedAt: Date.now(),
      rows: collected,
    };
  } catch (err) {
    loadingState.error =
      err instanceof GraphApiError
        ? err.ruMessage
        : err?.message || "Ошибка загрузки кампаний.";
    ctx.showToast(loadingState.error, "danger");
  } finally {
    loadingState.active = false;
    if (ctx.activeView === "stats") {
      renderStatsView(root, ctx);
    }
  }
}

export function renderStatsView(root, ctx) {
  const state = ctx.state;
  const profile = getActiveProfile(state);
  if (!profile) {
    mount(root, h("div", { className: "table-empty" }, "Подключите профиль Facebook на вкладке «Кабинеты»."));
    return;
  }

  const vs = ctx.viewState.stats;
  const cacheKey = `${profile.id}:${ctx.period}`;
  const cached = ctx.campaignCache[cacheKey];
  const sameProfile = state.snapshot?.profileId === profile.id;
  const snapshotAccounts = sameProfile ? state.snapshot?.accounts || [] : [];
  const accMap = new Map(snapshotAccounts.map((a) => [a.id, a]));
  const snapCampaigns =
    sameProfile && Array.isArray(state.snapshot?.campaigns?.[ctx.period])
      ? state.snapshot.campaigns[ctx.period]
      : null;

  const verticalFilter = ctx.ui?.vertical || "all";
  if (verticalFilter !== "all" && !cached && !snapCampaigns) {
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

  const rawRows = cached?.rows
    ? cached.rows
    : (snapCampaigns || []).map((c) => ({
        ...c,
        account: accMap.get(c.accountId) || { id: c.accountId, name: c.accountId, currency: "USD" },
      }));
  const hasData = Boolean(cached || snapCampaigns);

  const settings = state.settings || {};
  const fx = settings.fxRates || {};
  const dispCur = settings.displayCurrency || "";
  const hasConvEvent = hasConversionSetup(ctx.state);
  const categoriesMap = new Map((state.categories || []).map((c) => [c.id, c]));
  const verticals = state.verticals || [];
  const verticalsMap = new Map(verticals.map((v) => [v.id, v]));

  // Evaluate metrics per campaign
  const evaluated = rawRows.map((c) => {
    const acc = c.account;
    const categoryId = state.accountCategory?.[acc.id] || "";
    const category = categoriesMap.get(categoryId) || null;
    const verticalId = resolveVertical({
      campaignId: c.campaignId,
      campaignName: c.campaignName,
      accountId: acc.id,
      verticals,
      campaignVertical: state.campaignVertical,
      accountVertical: state.accountVertical,
    });
    const autoVerticalId = resolveVertical({
      campaignId: null,
      campaignName: c.campaignName,
      accountId: acc.id,
      verticals,
      campaignVertical: {},
      accountVertical: state.accountVertical,
    });
    const vertical = verticalId ? verticalsMap.get(verticalId) || null : null;
    const autoVertical = autoVerticalId ? verticalsMap.get(autoVerticalId) || null : null;
    const payoutUsd = resolvePayout({
      campaignId: c.campaignId,
      verticalId,
      accountId: acc.id,
      categoryId,
      payouts: state.payouts,
      defaultPayout: settings.defaultPayout,
    });
    const m = evaluateEntityMetrics({
      insight: c,
      accountCurrency: acc.currency,
      displayCurrency: dispCur,
      fxRates: fx,
      payoutUsd,
      plan: resolveEventPlan({ verticalId, verticals: state.verticals, settings }),
    });
    return {
      id: c.campaignId,
      campaignId: c.campaignId,
      campaignName: c.campaignName,
      accountId: acc.id,
      accountName: acc.name,
      accountCurrency: acc.currency,
      category,
      categoryId,
      verticalId,
      vertical,
      autoVertical,
      impressions: c.impressions,
      clicks: c.clicks,
      payoutUsd,
      hasCampaignOverride:
        state.payouts?.byCampaign?.[c.campaignId] !== undefined &&
        state.payouts?.byCampaign?.[c.campaignId] !== "",
      metrics: m,
      targetCur: dispCur || acc.currency,
    };
  });

  // Filter
  const searchQ = vs.search.trim().toLowerCase();
  const filtered = evaluated.filter((r) => {
    if (verticalFilter !== "all" && (r.verticalId || "none") !== verticalFilter) return false;
    if (vs.hideZero && r.metrics.spend <= 0 && r.metrics.conv <= 0) return false;
    if (searchQ) {
      const hay = `${r.campaignName} ${r.campaignId} ${r.accountName} ${r.category?.name || ""} ${
        r.vertical?.name || ""
      }`.toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  // Optional grouping
  let displayRows = filtered;
  if (vs.groupBy === "account" || vs.groupBy === "category" || vs.groupBy === "vertical") {
    const groups = new Map();
    for (const r of filtered) {
      const gKey =
        vs.groupBy === "account"
          ? r.accountId
          : vs.groupBy === "vertical"
          ? r.verticalId || "__none__"
          : r.categoryId || "__none__";
      const gLabel =
        vs.groupBy === "account"
          ? r.accountName
          : vs.groupBy === "vertical"
          ? r.vertical?.name || "Без типа"
          : r.category?.name || "Без категории";
      if (!groups.has(gKey)) {
        groups.set(gKey, {
          id: `grp_${gKey}`,
          isGroup: true,
          campaignName: gLabel,
          accountName: vs.groupBy === "account" ? r.accountId : "",
          category: vs.groupBy === "category" ? r.category : null,
          vertical: vs.groupBy === "vertical" ? r.vertical : null,
          impressions: 0,
          clicks: 0,
          spendUsd: 0,
          conv: 0,
          revUsd: 0,
          count: 0,
        });
      }
      const g = groups.get(gKey);
      g.count += 1;
      g.impressions += r.impressions;
      g.clicks += r.clicks;
      g.spendUsd += r.metrics.spendUsd;
      g.conv += r.metrics.conv;
      g.revUsd += r.metrics.revenueUsd;
    }

    const sumCur = dispCur || "USD";
    displayRows = Array.from(groups.values()).map((g) => {
      const sp = convertCurrency(g.spendUsd, "USD", sumCur, fx);
      const rev = convertCurrency(g.revUsd, "USD", sumCur, fx);
      const m = computeMetrics({ spend: sp, conversions: g.conv, revenue: rev });
      return {
        ...g,
        campaignName: `${g.campaignName} (${g.count} камп.)`,
        targetCur: sumCur,
        metrics: {
          ...m,
          spendUsd: g.spendUsd,
          revenueUsd: g.revUsd,
          profitUsd: g.revUsd - g.spendUsd,
        },
      };
    });
  }

  // Sort
  const dir = vs.sortDir === "asc" ? 1 : -1;
  displayRows.sort((a, b) => {
    const getV = (r) => {
      switch (vs.sortBy) {
        case "name":
          return r.campaignName.toLowerCase();
        case "account":
          return (r.accountName || "").toLowerCase();
        case "spend":
          return r.metrics.spendUsd;
        case "conv":
          return r.metrics.conv;
        case "revenue":
          return r.metrics.revenueUsd;
        case "profit":
          return r.metrics.profitUsd;
        case "roi":
          return r.metrics.roi ?? -999999;
        case "cpa":
          return r.metrics.cpa ?? Number.MAX_SAFE_INTEGER;
        default:
          return r.metrics.spendUsd;
      }
    };
    const va = getV(a);
    const vb = getV(b);
    if (typeof va === "string" && typeof vb === "string") {
      return va.localeCompare(vb, "ru") * dir;
    }
    return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
  });

  // Toolbar
  const searchInput = h("input", {
    id: "stats-search-input",
    type: "search",
    className: "input search-input",
    placeholder: "Кампания или кабинет",
    title: "Поиск: клавиша /",
    value: vs.search,
    onInput: (e) => {
      vs.search = e.target.value;
      renderStatsView(root, ctx);
      const el = document.getElementById("stats-search-input");
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    },
  });

  const groupSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => {
        vs.groupBy = e.target.value;
        renderStatsView(root, ctx);
      },
    },
    h("option", { value: "none", selected: vs.groupBy === "none" }, "Без группировки"),
    h("option", { value: "account", selected: vs.groupBy === "account" }, "По кабинетам"),
    h("option", { value: "category", selected: vs.groupBy === "category" }, "По категориям"),
    verticals.length ? h("option", { value: "vertical", selected: vs.groupBy === "vertical" }, "По типу") : null
  );

  const hideZeroChk = h(
    "label",
    { className: "check-label" },
    h("input", {
      type: "checkbox",
      checked: vs.hideZero,
      onChange: (e) => {
        vs.hideZero = e.target.checked;
        renderStatsView(root, ctx);
      },
    }),
    "Скрыть 0 спенд"
  );

  const loadBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      disabled: loadingState.active,
      onClick: () => fetchCampaignsForProfile(root, ctx),
    },
    loadingState.active
      ? "Загрузка…"
      : hasData
      ? "Обновить"
      : "Загрузить кампании"
  );

  const exportBtn =
    filtered.length > 0
      ? h(
          "button",
          {
            type: "button",
            className: "btn",
            onClick: () => {
              const csv = toCsv(
                ["Кампания", "ID", "Кабинет", "Спенд", "Показы", "Клики", "Конв.", "Выплата USD", "Доход", "Профит", "ROI %", "CPA"],
                filtered.map((r) => [
                  r.campaignName,
                  r.campaignId,
                  r.accountName,
                  r.metrics.spend.toFixed(2),
                  r.impressions,
                  r.clicks,
                  r.metrics.conv,
                  r.payoutUsd.toFixed(2),
                  r.metrics.revenue.toFixed(2),
                  r.metrics.profit.toFixed(2),
                  r.metrics.roi !== null ? r.metrics.roi.toFixed(1) : "",
                  r.metrics.cpa !== null ? r.metrics.cpa.toFixed(2) : "",
                ])
              );
              downloadTextFile(`lthelper-campaigns-${ctx.period}.csv`, csv, "text/csv;charset=utf-8");
              ctx.showToast("CSV кампаний скачан", "success", 2000);
            },
          },
          "Экспорт CSV"
        )
      : null;

  const toolbar = h("div", { className: "toolbar" }, loadBtn, searchInput, groupSelect, hideZeroChk, exportBtn);

  let progressBar = null;
  if (loadingState.active) {
    const pct = loadingState.total > 0 ? Math.round((loadingState.done / loadingState.total) * 100) : 0;
    progressBar = h(
      "div",
      { className: "progress-box" },
      h("span", null, `Загрузка кампаний: ${loadingState.done} / ${loadingState.total}`),
      h(
        "div",
        { className: "progress-track" },
        h("div", { className: "progress-fill", style: { width: `${pct}%` } })
      )
    );
  }

  if (!hasData && !loadingState.active) {
    mount(
      root,
      toolbar,
      h(
        "div",
        { className: "table-empty" },
        h(
          "p",
          null,
          `Нажмите «Загрузить кампании», чтобы получить за период «${PERIOD_LABELS[ctx.period]}» статистику по всем активным кабинетам.`
        ),
        loadingState.error ? h("p", { className: "tone-loss" }, loadingState.error) : null
      )
    );
    return;
  }

  const columns = [
    {
      key: "name",
      label: vs.groupBy === "none" ? "Кампания" : "Группа",
      render: (r) =>
        h(
          "div",
          { className: "acc-titles", style: { maxWidth: "230px" } },
          h(
            "span",
            { className: "acc-name-line", title: r.campaignName },
            r.isGroup && r.vertical
              ? h("span", { className: "cat-dot", style: { backgroundColor: r.vertical.color } })
              : null,
            r.campaignName
          ),
          vs.groupBy === "none"
            ? h("span", { className: "acc-bm" }, `${r.accountName}${r.category ? ` · ${r.category.name}` : ""}`)
            : null
        ),
    },
  ];

  columns.push(
    {
      key: "spend",
      label: "Спенд",
      align: "right",
      render: (r) => formatMoney(r.metrics.spend, r.targetCur),
    },
    {
      key: "conv",
      label: "Конв.",
      align: "right",
      render: (r) => (hasConvEvent ? formatNumber(r.metrics.conv) : "—"),
    }
  );

  columns.push(
    {
      key: "revenue",
      label: "Доход",
      align: "right",
      render: (r) => (hasConvEvent ? formatMoney(r.metrics.revenue, r.targetCur) : "—"),
    },
    {
      key: "profit",
      label: "Профит",
      align: "right",
      render: (r) =>
        hasConvEvent
          ? h(
              "span",
              { className: r.metrics.profit >= 0 ? "tone-profit" : "tone-loss" },
              formatMoney(r.metrics.profit, r.targetCur, { signed: true })
            )
          : "—",
    },
    {
      key: "roi",
      label: "ROI",
      align: "right",
      render: (r) => {
        if (!hasConvEvent || r.metrics.roi === null) {
          return h("span", { className: "roi-pill roi-pill--flat" }, "—");
        }
        return h(
          "span",
          { className: `roi-pill ${r.metrics.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
          formatPct(r.metrics.roi)
        );
      },
    },
    {
      key: "cpa",
      label: "CPA",
      align: "right",
      render: (r) => (hasConvEvent ? formatMoney(r.metrics.cpa, r.targetCur) : "—"),
    }
  );

  if (vs.groupBy === "none") {
    // Every event of the campaign's type with its count and cost per event.
    columns.push({
      key: "events",
      label: "События (шт · цена)",
      sortable: false,
      render: (r) => {
        const plan = r.metrics.plan;
        if (!plan?.events?.length) return h("span", { className: "tone-muted" }, "—");
        return h(
          "div",
          { className: "event-chips" },
          plan.events.map((ev) => {
            const e = r.metrics.events?.[ev.key] || { count: 0, valueUsd: 0 };
            const cost = e.count > 0 ? r.metrics.spend / e.count : null;
            const isValue = plan.revenueMode === "value" && plan.revenueEvent === ev.key && e.valueUsd > 0;
            return h(
              "span",
              { className: `event-chip${ev.key === plan.primary ? " event-chip--primary" : ""}` },
              h("b", null, ev.label),
              ` ${formatNumber(e.count)} · ${cost !== null ? formatMoney(cost, r.targetCur) : "—"}`,
              isValue ? h("span", { className: "tone-profit" }, ` · ${formatMoney(convertCurrency(e.valueUsd, "USD", r.targetCur, state.settings?.fxRates), r.targetCur)}`) : null,
            );
          }),
        );
      },
    });
  }

  if (vs.groupBy === "none" && verticals.length) {
    columns.push({
      key: "vertical",
      label: "Тип",
      sortable: false,
      render: (r) => {
        const explicitId = state.campaignVertical?.[r.campaignId] || "";
        const autoLabel = r.autoVertical?.name || "Без типа";
        const color = r.vertical?.color || "#64748B";
        return h(
          "div",
          { style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
          h("span", { className: "cat-dot", style: { backgroundColor: color } }),
          h(
            "select",
            {
              className: "select",
              style: { height: "23px", fontSize: "11px", maxWidth: "105px", padding: "0 4px" },
              onChange: (e) => {
                const val = e.target.value;
                ctx.updateAppState(
                  (cur) => {
                    const campaignVertical = { ...(cur.campaignVertical || {}) };
                    if (!val) delete campaignVertical[r.campaignId];
                    else campaignVertical[r.campaignId] = val;
                    return { ...cur, campaignVertical };
                  },
                  { updateBadge: true }
                );
              },
            },
            h("option", { value: "", selected: !explicitId }, `Авто (${autoLabel})`),
            verticals.map((v) =>
              h("option", { value: v.id, selected: explicitId === v.id }, v.name)
            )
          )
        );
      },
    });
  }

  if (vs.groupBy === "none") {
    columns.push({
      key: "payout",
      label: "Выплата $",
      align: "right",
      sortable: false,
      render: (r) => {
        const inp = h("input", {
          type: "number",
          step: "0.01",
          className: "input",
          style: { width: "68px", height: "23px", textAlign: "right" },
          value: state.payouts?.byCampaign?.[r.campaignId] ?? "",
          placeholder: String(r.payoutUsd),
          title: "Индивидуальная выплата для кампании (USD)",
        });
        inp.addEventListener("change", () => {
          const raw = inp.value.trim();
          ctx.updateAppState((cur) => {
            const byCampaign = { ...(cur.payouts?.byCampaign || {}) };
            if (raw === "") {
              delete byCampaign[r.campaignId];
            } else {
              const v = Number(raw);
              if (Number.isFinite(v)) byCampaign[r.campaignId] = v;
            }
            return { ...cur, payouts: { ...cur.payouts, byCampaign } };
          });
        });
        return inp;
      },
    });
  }

  // Totals
  const sumCur = dispCur || "USD";
  let sumSpendUsd = 0;
  let sumConv = 0;
  let sumRevUsd = 0;
  for (const r of displayRows) {
    sumSpendUsd += r.metrics.spendUsd;
    sumConv += r.metrics.conv;
    sumRevUsd += r.metrics.revenueUsd;
  }
  const totM = computeMetrics({
    spend: convertCurrency(sumSpendUsd, "USD", sumCur, fx),
    conversions: sumConv,
    revenue: convertCurrency(sumRevUsd, "USD", sumCur, fx),
  });

  const footerMap = {
    name: `Итого (${displayRows.length})`,
    spend: formatMoney(totM.spend, sumCur),
    conv: hasConvEvent ? formatNumber(totM.conv) : "—",
    payout: "",
    revenue: hasConvEvent ? formatMoney(totM.revenue, sumCur) : "—",
    profit: hasConvEvent
      ? h(
          "span",
          { className: totM.profit >= 0 ? "tone-profit" : "tone-loss" },
          formatMoney(totM.profit, sumCur, { signed: true })
        )
      : "—",
    roi: hasConvEvent ? formatPct(totM.roi) : "—",
    cpa: hasConvEvent ? formatMoney(totM.cpa, sumCur) : "—",
  };

  const table = buildSortableTable({
    columns,
    rows: displayRows,
    sortBy: vs.sortBy,
    sortDir: vs.sortDir,
    onSort: (key) => {
      if (vs.sortBy === key) vs.sortDir = vs.sortDir === "desc" ? "asc" : "desc";
      else {
        vs.sortBy = key;
        vs.sortDir = key === "name" ? "asc" : "desc";
      }
      renderStatsView(root, ctx);
    },
    footerCells: columns.map((c) => footerMap[c.key] ?? ""),
    emptyNode: "Кампании по выбранным фильтрам не найдены.",
  });

  mount(root, toolbar, progressBar, table);
}
