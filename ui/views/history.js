/**
 * История (History & SVG Stacked Spend Chart) view.
 */

import { getActiveProfile } from "../../src/lib/store.js";
import { convertCurrency, computeMetrics } from "../../src/lib/metrics.js";
import {
  formatMoney,
  formatNumber,
  formatPct,
  formatDayMonth,
  getLocalDateKey,
} from "../../src/lib/format.js";
import { h, mount } from "../components/dom.js";
import { renderHistoryChart } from "../components/chart.js";
import { buildSortableTable } from "../components/table.js";

const FALLBACK_COLORS = ["#06B6D4", "#10B981", "#8B5CF6", "#F59E0B", "#EC4899", "#3B82F6"];

export function renderHistoryView(root, ctx) {
  const state = ctx.state;
  const vs = ctx.viewState.history;
  const history = state.history || {};
  const settings = state.settings || {};
  const fx = settings.fxRates || {};
  const dispCur = settings.displayCurrency || "USD";

  const activeProfile = getActiveProfile(state);
  const accounts =
    activeProfile && state.snapshot?.profileId === activeProfile.id
      ? state.snapshot?.accounts || []
      : [];
  const accMap = new Map(accounts.map((a) => [a.id, a]));
  const categories = state.categories || [];
  const verticals = state.verticals || [];
  const verticalFilter = ctx.ui?.vertical || "all";

  const hasAnyByVertical = Object.values(history).some(
    (dayObj) => dayObj && typeof dayObj === "object" && dayObj.byVertical && Object.keys(dayObj.byVertical).length > 0
  );
  if (verticalFilter !== "all" && !state.snapshot?.campaigns && !hasAnyByVertical) {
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

  // Build ordered list of dates for rangeDays
  const dateKeys = [];
  const now = Date.now();
  for (let i = vs.rangeDays - 1; i >= 0; i--) {
    dateKeys.push(getLocalDateKey(now - i * 86400 * 1000));
  }

  // Filter eligible account IDs
  const matchesFilter = (actId) => {
    if (actId === "byVertical") return false;
    if (vs.accountId !== "all" && actId !== vs.accountId) return false;
    if (vs.categoryId !== "all") {
      const catId = state.accountCategory?.[actId] || "";
      if (vs.categoryId === "none" && catId) return false;
      if (vs.categoryId !== "none" && catId !== vs.categoryId) return false;
    }
    return true;
  };

  // Build legend groups
  const useCategoryStack = verticalFilter === "all" && categories.length > 0 && vs.accountId === "all";
  const useVerticalStack =
    verticalFilter === "all" &&
    !useCategoryStack &&
    vs.accountId === "all" &&
    vs.categoryId === "all" &&
    verticals.length > 0 &&
    hasAnyByVertical;

  const selectedVertObj =
    verticalFilter !== "all"
      ? verticals.find((v) => v.id === verticalFilter) || {
          id: "none",
          name: "Без типа",
          color: "#64748B",
        }
      : null;

  const segmentKeys = useCategoryStack
    ? [
        ...categories.map((c) => ({ key: c.id, label: c.name, color: c.color || "#10B981" })),
        { key: "__none__", label: "Без категории", color: "#64748B" },
      ]
    : useVerticalStack
    ? [
        ...verticals.map((v) => ({ key: v.id, label: v.name, color: v.color || "#8B5CF6" })),
        { key: "none", label: "Без типа", color: "#64748B" },
      ]
    : [
        {
          key: "__all__",
          label: selectedVertObj ? selectedVertObj.name : "Спенд",
          color: selectedVertObj ? selectedVertObj.color || "#8B5CF6" : FALLBACK_COLORS[0],
        },
      ];

  const chartDays = [];
  const tableRows = [];

  for (const dateKey of dateKeys) {
    const dayObj = history[dateKey] || {};
    const segTotals = new Map(segmentKeys.map((s) => [s.key, 0]));
    let spendUsd = 0;
    let conv = 0;
    let revUsd = 0;

    if (verticalFilter !== "all") {
      if (vs.accountId === "all" && vs.categoryId === "all" && dayObj.byVertical) {
        const vb = dayObj.byVertical[verticalFilter];
        if (vb) {
          spendUsd = Number(vb.spend) || 0;
          conv = Number(vb.conv) || 0;
          revUsd = Number(vb.revenue) || 0;
        }
      } else {
        for (const [actId, entry] of Object.entries(dayObj)) {
          if (!entry || !matchesFilter(actId)) continue;
          const vb = entry.byVertical?.[verticalFilter];
          if (!vb) continue;
          spendUsd += Number(vb.spend) || 0;
          conv += Number(vb.conv) || 0;
          revUsd += Number(vb.revenue) || 0;
        }
      }
      segTotals.set("__all__", spendUsd);
    } else if (useVerticalStack && dayObj.byVertical) {
      for (const [vKey, vb] of Object.entries(dayObj.byVertical)) {
        if (!vb) continue;
        const sp = Number(vb.spend) || 0;
        spendUsd += sp;
        conv += Number(vb.conv) || 0;
        revUsd += Number(vb.revenue) || 0;
        const segKey = segTotals.has(vKey) ? vKey : "none";
        segTotals.set(segKey, (segTotals.get(segKey) || 0) + sp);
      }
    } else {
      for (const [actId, entry] of Object.entries(dayObj)) {
        if (!entry || !matchesFilter(actId)) continue;
        const sp = Number(entry.spend) || 0;
        const cv = Number(entry.conv) || 0;
        const rv = Number(entry.revenue) || 0;
        spendUsd += sp;
        conv += cv;
        revUsd += rv;

        if (useCategoryStack) {
          const catId = state.accountCategory?.[actId] || "__none__";
          const key = segTotals.has(catId) ? catId : "__none__";
          segTotals.set(key, (segTotals.get(key) || 0) + sp);
        } else {
          segTotals.set("__all__", (segTotals.get("__all__") || 0) + sp);
        }
      }
    }

    const totalSpend = convertCurrency(spendUsd, "USD", dispCur, fx);
    const totalRevenue = convertCurrency(revUsd, "USD", dispCur, fx);
    const m = computeMetrics({ spend: totalSpend, conversions: conv, revenue: totalRevenue });

    const segments = segmentKeys
      .map((s) => ({
        key: s.key,
        label: s.label,
        color: s.color,
        value: convertCurrency(segTotals.get(s.key) || 0, "USD", dispCur, fx),
      }))
      .filter((s) => s.value > 0);

    chartDays.push({
      date: dateKey,
      totalSpend: m.spend,
      totalRevenue: m.revenue,
      totalProfit: m.profit,
      totalConv: m.conv,
      segments,
    });

    if (m.spend > 0 || m.conv > 0 || m.revenue > 0) {
      tableRows.push({
        id: dateKey,
        date: dateKey,
        ...m,
      });
    }
  }

  // Controls
  const rangeControl = h(
    "div",
    { className: "segmented" },
    [30, 60, 90].map((d) =>
      h(
        "button",
        {
          type: "button",
          className: `segment ${vs.rangeDays === d ? "is-active" : ""}`,
          onClick: () => {
            vs.rangeDays = d;
            renderHistoryView(root, ctx);
          },
        },
        `${d}д`
      )
    )
  );

  const catSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => {
        vs.categoryId = e.target.value;
        renderHistoryView(root, ctx);
      },
    },
    h("option", { value: "all", selected: vs.categoryId === "all" }, "Все категории"),
    ...categories.map((c) => h("option", { value: c.id, selected: vs.categoryId === c.id }, c.name)),
    h("option", { value: "none", selected: vs.categoryId === "none" }, "Без категории")
  );

  // Collect all account IDs seen in snapshot or history
  const knownIds = new Set(accounts.map((a) => a.id));
  for (const dayObj of Object.values(history)) {
    if (dayObj && typeof dayObj === "object") {
      for (const actId of Object.keys(dayObj)) {
        if (actId !== "byVertical") knownIds.add(actId);
      }
    }
  }

  const accSelect = h(
    "select",
    {
      className: "select",
      style: { maxWidth: "220px" },
      onChange: (e) => {
        vs.accountId = e.target.value;
        renderHistoryView(root, ctx);
      },
    },
    h("option", { value: "all", selected: vs.accountId === "all" }, "Все кабинеты"),
    ...Array.from(knownIds).map((id) => {
      const label = accMap.get(id)?.name ? `${accMap.get(id).name} (${id})` : id;
      return h("option", { value: id, selected: vs.accountId === id }, label);
    })
  );

  const toolbar = h("div", { className: "toolbar" }, rangeControl, catSelect, accSelect);

  const hasAnyData = chartDays.some((d) => d.totalSpend > 0 || d.totalConv > 0);
  const chartNode = renderHistoryChart({
    days: hasAnyData ? chartDays : [],
    currency: dispCur,
  });

  // Legend
  const legend = h(
    "div",
    { className: "chip-row", style: { marginBottom: "8px" } },
    segmentKeys.map((s) =>
      h(
        "span",
        { className: "cat-badge" },
        h("span", { className: "cat-dot", style: { backgroundColor: s.color } }),
        s.label
      )
    ),
    h(
      "span",
      { className: "cat-badge" },
      h("span", { className: "cat-dot", style: { backgroundColor: "#22C55E" } }),
      "Линия профита"
    )
  );

  // Daily table (newest first)
  const descRows = [...tableRows].reverse();
  let sumSpend = 0;
  let sumConv = 0;
  let sumRev = 0;
  for (const r of descRows) {
    sumSpend += r.spend;
    sumConv += r.conv;
    sumRev += r.revenue;
  }
  const tot = computeMetrics({ spend: sumSpend, conversions: sumConv, revenue: sumRev });

  const table = buildSortableTable({
    columns: [
      { key: "date", label: "Дата", sortable: false, render: (r) => formatDayMonth(r.date) },
      { key: "spend", label: "Спенд", align: "right", sortable: false, render: (r) => formatMoney(r.spend, dispCur) },
      { key: "conv", label: "Конв.", align: "right", sortable: false, render: (r) => formatNumber(r.conv) },
      { key: "revenue", label: "Доход", align: "right", sortable: false, render: (r) => formatMoney(r.revenue, dispCur) },
      {
        key: "profit",
        label: "Профит",
        align: "right",
        sortable: false,
        render: (r) =>
          h(
            "span",
            { className: r.profit >= 0 ? "tone-profit" : "tone-loss" },
            formatMoney(r.profit, dispCur, { signed: true })
          ),
      },
      {
        key: "roi",
        label: "ROI",
        align: "right",
        sortable: false,
        render: (r) => {
          if (r.roi === null) return h("span", { className: "roi-pill roi-pill--flat" }, "—");
          return h(
            "span",
            { className: `roi-pill ${r.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
            formatPct(r.roi)
          );
        },
      },
      { key: "cpa", label: "CPA", align: "right", sortable: false, render: (r) => formatMoney(r.cpa, dispCur) },
    ],
    rows: descRows,
    footerCells: [
      `Итого (${descRows.length} дн.)`,
      formatMoney(tot.spend, dispCur),
      formatNumber(tot.conv),
      formatMoney(tot.revenue, dispCur),
      h(
        "span",
        { className: tot.profit >= 0 ? "tone-profit" : "tone-loss" },
        formatMoney(tot.profit, dispCur, { signed: true })
      ),
      formatPct(tot.roi),
      formatMoney(tot.cpa, dispCur),
    ],
    emptyNode: "История спенда пока пуста. Она автоматически подгружается при обновлении данных.",
  });

  mount(root, toolbar, chartNode, legend, table);
}
