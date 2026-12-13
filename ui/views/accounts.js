/**
 * Кабинеты (Ad Accounts) view.
 */

import { getActiveProfile } from "../../src/lib/store.js";
import {
  convertCurrency,
  evaluateEntityMetrics,
  resolveVertical,
  resolvePayout,
  computeMetrics,
  resolveEventPlan,
  mergeEvents,
  hasConversionSetup,
} from "../../src/lib/metrics.js";
import {
  getStatusInfo,
  getDisableReasonLabel,
  formatMoney,
  formatNumber,
  formatPct,
  formatDateShort,
} from "../../src/lib/format.js";
import { h, mount, copyToClipboard } from "../components/dom.js";
import { buildSortableTable } from "../components/table.js";

function renderOnboarding(ctx) {
  return h(
    "div",
    { className: "onboarding-card" },
    h("h2", null, "Подключите профиль Facebook"),
    h(
      "p",
      { className: "tone-muted" },
      "LThelper показывает спенд, лимиты, статусы и ROI по всем рекламным кабинетам."
    ),
    h(
      "ol",
      { className: "onboarding-steps" },
      h("li", null, "Откройте Ads Manager в соседней вкладке Chrome"),
      h("li", null, "Нажмите «Перехватить токен» ниже")
    ),
    h(
      "div",
      { className: "onboarding-actions" },
      h(
        "button",
        {
          type: "button",
          className: "btn btn--primary",
          disabled: ctx.isRefreshing,
          onClick: () => ctx.grabToken(),
        },
        ctx.isRefreshing ? "Ищем токен…" : "Перехватить токен"
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn",
          onClick: () => ctx.openManualTokenModal(),
        },
        "Вставить вручную"
      )
    )
  );
}

function sumCampaignListMetrics(campaigns, acc, state) {
  const settings = state.settings || {};
  const fx = settings.fxRates || {};
  const displayCur = settings.displayCurrency || "";
  const targetCur = displayCur || acc.currency;
  const catId = state.accountCategory?.[acc.id] || "";

  let spendUsd = 0;
  let conv = 0;
  let revUsd = 0;
  let impressions = 0;
  let clicks = 0;
  const events = {};

  for (const c of campaigns) {
    const vId = resolveVertical({
      campaignId: c.campaignId,
      campaignName: c.campaignName,
      accountId: acc.id,
      verticals: state.verticals,
      campaignVertical: state.campaignVertical,
      accountVertical: state.accountVertical,
    });
    const payoutUsd = resolvePayout({
      campaignId: c.campaignId,
      verticalId: vId,
      accountId: acc.id,
      categoryId: catId,
      payouts: state.payouts,
      defaultPayout: settings.defaultPayout,
    });
    const m = evaluateEntityMetrics({
      insight: c,
      accountCurrency: acc.currency,
      displayCurrency: displayCur,
      fxRates: fx,
      payoutUsd,
      plan: resolveEventPlan({ verticalId: vId, verticals: state.verticals, settings }),
    });
    mergeEvents(events, m.events);
    spendUsd += m.spendUsd;
    conv += m.conv;
    revUsd += m.revenueUsd;
    impressions += m.impressions;
    clicks += m.clicks;
  }

  const spend = convertCurrency(spendUsd, "USD", targetCur, fx);
  const revenue = convertCurrency(revUsd, "USD", targetCur, fx);
  return {
    ...computeMetrics({ spend, conversions: conv, revenue, impressions, clicks }),
    spendUsd,
    revenueUsd: revUsd,
    profitUsd: revUsd - spendUsd,
    events,
    currency: targetCur,
  };
}

function buildRowModels(accounts, ctx) {
  const state = ctx.state;
  const settings = state.settings || {};
  const fx = settings.fxRates || {};
  const displayCur = settings.displayCurrency || "";
  const categoriesMap = new Map((state.categories || []).map((c) => [c.id, c]));
  const verticalFilter = ctx.ui?.vertical || "all";
  const periodCampaigns = Array.isArray(state.snapshot?.campaigns?.[ctx.period])
    ? state.snapshot.campaigns[ctx.period]
    : null;

  const campaignsByAcc = new Map();
  if (periodCampaigns) {
    for (const c of periodCampaigns) {
      if (!c?.accountId) continue;
      if (!campaignsByAcc.has(c.accountId)) campaignsByAcc.set(c.accountId, []);
      campaignsByAcc.get(c.accountId).push(c);
    }
  }

  const rows = [];
  for (const acc of accounts) {
    const statusInfo = getStatusInfo(acc.status);
    const categoryId = state.accountCategory?.[acc.id] || "";
    const category = categoriesMap.get(categoryId) || null;
    const note = state.notes?.[acc.id] || "";
    const payoutUsd = resolvePayout({
      verticalId: state.accountVertical?.[acc.id],
      accountId: acc.id,
      categoryId,
      payouts: state.payouts,
      defaultPayout: settings.defaultPayout,
    });

    const accCampaigns = campaignsByAcc.get(acc.id) || [];
    let metrics;

    if (verticalFilter !== "all") {
      const matching = accCampaigns.filter((c) => {
        const vId = resolveVertical({
          campaignId: c.campaignId,
          campaignName: c.campaignName,
          accountId: acc.id,
          verticals: state.verticals,
          campaignVertical: state.campaignVertical,
          accountVertical: state.accountVertical,
        });
        return (vId || "none") === verticalFilter;
      });
      if (matching.length === 0) continue;
      metrics = sumCampaignListMetrics(matching, acc, state);
    } else if (accCampaigns.length > 0) {
      metrics = sumCampaignListMetrics(accCampaigns, acc, state);
    } else {
      const insight = acc.insights?.[ctx.period] || null;
      metrics = evaluateEntityMetrics({
        insight,
        accountCurrency: acc.currency,
        displayCurrency: displayCur,
        fxRates: fx,
        payoutUsd,
        plan: resolveEventPlan({ verticalId: state.accountVertical?.[acc.id], verticals: state.verticals, settings }),
      });
    }

    const todayInsight = acc.insights?.today || null;
    const todaySpendAcc = Number(todayInsight?.spend || 0);
    const dslAcc = acc.adtrustDsl;
    const limitPct = dslAcc > 0 ? Math.min(100, (todaySpendAcc / dslAcc) * 100) : 0;

    const targetCur = displayCur || acc.currency;
    const limitDisplay =
      dslAcc === -1
        ? null
        : dslAcc !== null
        ? convertCurrency(dslAcc, acc.currency, targetCur, fx)
        : null;
    const balanceDisplay = convertCurrency(acc.balance, acc.currency, targetCur, fx);

    rows.push({
      id: acc.id,
      acc,
      accCampaigns,
      statusInfo,
      categoryId,
      category,
      note,
      payoutUsd,
      metrics,
      todaySpendAcc,
      limitPct,
      limitDisplay,
      balanceDisplay,
      targetCur,
      isBanned: statusInfo.group === "banned",
      isMuted: Number(state.alerts?.muted?.[acc.id] || 0) > Date.now(),
    });
  }

  return rows;
}

function sortRows(rows, sortBy, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  const getVal = (r) => {
    switch (sortBy) {
      case "name":
        return r.acc.name.toLowerCase();
      case "category":
        return (r.category?.name || "яяя").toLowerCase();
      case "spend":
        return r.metrics.spendUsd;
      case "limit":
        return r.acc.adtrustDsl === -1 ? Number.MAX_SAFE_INTEGER : r.acc.adtrustDsl ?? -1;
      case "balance":
        return r.balanceDisplay;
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

  return [...rows].sort((a, b) => {
    if (sortBy === "default") {
      if (a.isBanned !== b.isBanned) return a.isBanned ? 1 : -1;
      return b.metrics.spendUsd - a.metrics.spendUsd;
    }
    // Always keep banned dimmed at bottom unless sorting explicitly by name or category
    if (a.isBanned !== b.isBanned && sortBy !== "name" && sortBy !== "category") {
      return a.isBanned ? 1 : -1;
    }
    const va = getVal(a);
    const vb = getVal(b);
    if (typeof va === "string" && typeof vb === "string") {
      return va.localeCompare(vb, "ru") * dir;
    }
    return ((Number(va) || 0) - (Number(vb) || 0)) * dir;
  });
}

function renderDetailPanel(row, ctx) {
  const { acc, statusInfo, categoryId, note, isMuted } = row;
  const state = ctx.state;
  const disableText = acc.status === 2 ? getDisableReasonLabel(acc.disableReason) : "";

  const payoutInput = h("input", {
    type: "number",
    step: "0.01",
    className: "input",
    style: { width: "110px" },
    placeholder: `По умолч. (${state.settings?.defaultPayout ?? 0})`,
    value: state.payouts?.byAccount?.[acc.id] ?? "",
  });

  const savePayout = () => {
    const raw = payoutInput.value.trim();
    ctx.updateAppState(
      (cur) => {
        const byAccount = { ...(cur.payouts?.byAccount || {}) };
        if (raw === "") {
          delete byAccount[acc.id];
        } else {
          const val = Number(raw);
          if (Number.isFinite(val)) byAccount[acc.id] = val;
        }
        return { ...cur, payouts: { ...cur.payouts, byAccount } };
      },
      { updateBadge: true }
    );
  };
  payoutInput.addEventListener("change", savePayout);

  const catSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => {
        const val = e.target.value;
        ctx.updateAppState((cur) => {
          const accountCategory = { ...(cur.accountCategory || {}) };
          if (!val) delete accountCategory[acc.id];
          else accountCategory[acc.id] = val;
          return { ...cur, accountCategory };
        });
      },
    },
    h("option", { value: "" }, "Без категории"),
    ...(state.categories || []).map((c) =>
      h("option", { value: c.id, selected: c.id === categoryId }, c.name)
    )
  );

  const vertId = state.accountVertical?.[acc.id] || "";
  const vertSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => {
        const val = e.target.value;
        ctx.updateAppState(
          (cur) => {
            const accountVertical = { ...(cur.accountVertical || {}) };
            if (!val) delete accountVertical[acc.id];
            else accountVertical[acc.id] = val;
            return { ...cur, accountVertical };
          },
          { updateBadge: true }
        );
      },
    },
    h("option", { value: "", selected: !vertId }, "Без типа"),
    ...(state.verticals || []).map((v) =>
      h("option", { value: v.id, selected: v.id === vertId }, v.name)
    )
  );

  const noteArea = h("textarea", {
    className: "textarea",
    placeholder: "Заметка по кабинету…",
    value: note,
  });
  noteArea.addEventListener("change", () => {
    const text = noteArea.value.trim();
    ctx.updateAppState((cur) => {
      const notes = { ...(cur.notes || {}) };
      if (!text) delete notes[acc.id];
      else notes[acc.id] = text;
      return { ...cur, notes };
    });
  });

  const toggleMute = () => {
    ctx.updateAppState((cur) => {
      const muted = { ...(cur.alerts?.muted || {}) };
      if (isMuted) {
        delete muted[acc.id];
      } else {
        muted[acc.id] = Date.now() + 24 * 3600 * 1000;
      }
      return { ...cur, alerts: { ...cur.alerts, muted } };
    });
    ctx.showToast(isMuted ? "Алерты снова включены" : "Алерты заглушены на 24ч", "info", 2000);
  };

  const openUrl = (url) => chrome.tabs.create({ url });

  return h(
    "div",
    { className: "detail-panel" },
    h(
      "div",
      { className: "detail-kv" },
      h("label", null, "ID кабинета и статус"),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "6px" } },
        h("code", null, acc.id),
        h(
          "button",
          {
            type: "button",
            className: "btn btn--sm",
            onClick: () =>
              copyToClipboard(acc.id, () => ctx.showToast("ID скопирован", "success", 1600)),
          },
          "Копировать"
        )
      ),
      h(
        "div",
        { className: "tone-muted" },
        `${statusInfo.label}${disableText ? ` (${disableText})` : ""}`
      )
    ),
    h(
      "div",
      { className: "detail-kv" },
      h("label", null, "Платёжка / Валюта / TZ"),
      h("div", null, acc.fundingSource || "Карта не указана"),
      h(
        "div",
        { className: "tone-muted" },
        `${acc.currency} · ${acc.timezone || "—"} · создан ${formatDateShort(acc.createdTime)}`
      )
    ),
    h(
      "div",
      { className: "detail-kv" },
      h("label", null, "Spend Cap / Общий спенд"),
      h(
        "div",
        null,
        `${formatMoney(acc.amountSpent, acc.currency)} / ${
          acc.spendCap ? formatMoney(acc.spendCap, acc.currency) : "Безлимит"
        }`
      ),
      acc.disapprovedCount > 0
        ? h("div", { className: "tone-loss" }, `Отклонено объявлений: ${acc.disapprovedCount}`)
        : null
    ),
    h(
      "div",
      { className: "detail-kv" },
      h("label", null, "Выплата ($/конв.) и категория"),
      h(
        "div",
        { style: { display: "flex", gap: "6px", alignItems: "center" } },
        payoutInput,
        catSelect
      )
    ),
    state.verticals?.length
      ? h("div", { className: "detail-kv" }, h("label", null, "Тип кабинета"), vertSelect)
      : null,
    h("div", { className: "detail-kv" }, h("label", null, "Заметка"), noteArea),
    h(
      "div",
      { className: "detail-actions" },
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          onClick: () =>
            openUrl(
              `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(
                acc.accountId
              )}`
            ),
        },
        "Ads Manager ↗"
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          onClick: () =>
            openUrl(
              `https://business.facebook.com/billing_hub/accounts/details?asset_id=${encodeURIComponent(
                acc.accountId
              )}`
            ),
        },
        "Биллинг ↗"
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          onClick: () =>
            openUrl(
              `https://business.facebook.com/accountquality/?asset_id=${encodeURIComponent(
                acc.accountId
              )}`
            ),
        },
        "Качество ↗"
      ),
      h(
        "button",
        { type: "button", className: "btn btn--sm", onClick: toggleMute },
        isMuted ? "🔔 Включить алерты" : "🔕 Заглушить 24ч"
      )
    )
  );
}

export function renderAccountsView(root, ctx) {
  const state = ctx.state;
  const activeProfile = getActiveProfile(state);

  if (!activeProfile) {
    mount(root, renderOnboarding(ctx));
    return;
  }

  const sameProfile = state.snapshot?.profileId === activeProfile.id;
  const rawAccounts = sameProfile ? state.snapshot?.accounts || [] : [];

  if (rawAccounts.length === 0 && ctx.isRefreshing) {
    mount(
      root,
      h(
        "div",
        { className: "initial-loader" },
        h("span", { className: "spinner" }),
        h("span", null, "Загружаем кабинеты и статистику из Facebook…")
      )
    );
    return;
  }

  if (rawAccounts.length === 0) {
    mount(
      root,
      h(
        "div",
        { className: "table-empty" },
        h("p", null, "Нет загруженных рекламных кабинетов для этого профиля."),
        h(
          "button",
          { type: "button", className: "btn btn--primary", onClick: () => ctx.refresh(true) },
          "Загрузить кабинеты"
        )
      )
    );
    return;
  }

  const vs = ctx.viewState.accounts;
  const verticalFilter = ctx.ui?.vertical || "all";
  const hasCampaignSnapshot =
    Boolean(state.snapshot?.campaigns) && Array.isArray(state.snapshot.campaigns[ctx.period]);

  if ((verticalFilter !== "all" || vs.groupBy === "vertical") && !hasCampaignSnapshot) {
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

  const allRows = buildRowModels(rawAccounts, ctx);

  // Filter
  const searchQ = vs.search.trim().toLowerCase();
  const filtered = allRows.filter((r) => {
    if (state.settings?.hideClosed && r.isBanned) return false;
    if (vs.categoryId === "none" && r.categoryId) return false;
    if (vs.categoryId !== "all" && vs.categoryId !== "none" && r.categoryId !== vs.categoryId) {
      return false;
    }
    if (vs.statusFilter !== "all" && r.statusInfo.group !== vs.statusFilter) return false;
    if (searchQ) {
      const hay = `${r.acc.name} ${r.acc.id} ${r.acc.businessName} ${r.note}`.toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  const rows = sortRows(filtered, vs.sortBy, vs.sortDir);

  // Toolbar
  const searchInput = h("input", {
    id: "accounts-search-input",
    type: "search",
    className: "input search-input",
    placeholder: "Кабинет, ID или BM",
    title: "Поиск: клавиша /",
    value: vs.search,
    onInput: (e) => {
      vs.search = e.target.value;
      renderAccountsView(root, ctx);
      // Restore focus after re-render
      const el = document.getElementById("accounts-search-input");
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    },
  });

  const statusFilters = [
    { key: "all", label: "Все" },
    { key: "active", label: "Активные" },
    { key: "issue", label: "Проблемные" },
    { key: "banned", label: "Бан" },
  ];

  const statusChips = h(
    "div",
    { className: "chip-row" },
    statusFilters.map((f) =>
      h(
        "button",
        {
          type: "button",
          className: `chip ${vs.statusFilter === f.key ? "is-active" : ""}`,
          onClick: () => {
            vs.statusFilter = f.key;
            renderAccountsView(root, ctx);
          },
        },
        f.label
      )
    )
  );

  const catChips =
    (state.categories || []).length > 0
      ? h(
          "div",
          { className: "chip-row" },
          h(
            "button",
            {
              type: "button",
              className: `chip ${vs.categoryId === "all" ? "is-active" : ""}`,
              onClick: () => {
                vs.categoryId = "all";
                renderAccountsView(root, ctx);
              },
            },
            "Все категории"
          ),
          ...(state.categories || []).map((c) =>
            h(
              "button",
              {
                type: "button",
                className: `chip ${vs.categoryId === c.id ? "is-active" : ""}`,
                onClick: () => {
                  vs.categoryId = c.id;
                  renderAccountsView(root, ctx);
                },
              },
              h("span", { className: "cat-dot", style: { backgroundColor: c.color } }),
              c.name
            )
          ),
          h(
            "button",
            {
              type: "button",
              className: `chip ${vs.categoryId === "none" ? "is-active" : ""}`,
              onClick: () => {
                vs.categoryId = "none";
                renderAccountsView(root, ctx);
              },
            },
            "Без категории"
          )
        )
      : null;

  const groupSelect = h(
    "select",
    {
      className: "select",
      "aria-label": "Группировка",
      onChange: (e) => {
        vs.groupBy = e.target.value;
        renderAccountsView(root, ctx);
      },
    },
    h("option", { value: "none", selected: vs.groupBy === "none" }, "Без группировки"),
    h("option", { value: "bm", selected: vs.groupBy === "bm" }, "По BM"),
    h("option", { value: "category", selected: vs.groupBy === "category" }, "По категориям"),
    ctx.state.verticals?.length
      ? h("option", { value: "vertical", selected: vs.groupBy === "vertical" }, "По типу")
      : null
  );

  const toolbar = h("div", { className: "toolbar" }, searchInput, statusChips, groupSelect, catChips);

  // Bulk bar
  let bulkBar = null;
  if (vs.selectedIds.size > 0) {
    const bulkCat = h(
      "select",
      { className: "select" },
      h("option", { value: "" }, "Назначить категорию…"),
      h("option", { value: "__none__" }, "Снять категорию"),
      ...(state.categories || []).map((c) => h("option", { value: c.id }, c.name))
    );
    bulkCat.addEventListener("change", () => {
      const val = bulkCat.value;
      if (!val) return;
      ctx.updateAppState((cur) => {
        const accountCategory = { ...(cur.accountCategory || {}) };
        for (const id of vs.selectedIds) {
          if (val === "__none__") delete accountCategory[id];
          else accountCategory[id] = val;
        }
        return { ...cur, accountCategory };
      });
    });

    const bulkPayoutInput = h("input", {
      type: "number",
      step: "0.01",
      className: "input",
      placeholder: "Выплата $",
      style: { width: "92px" },
    });
    const applyBulkPayout = () => {
      const raw = bulkPayoutInput.value.trim();
      const val = Number(raw);
      if (raw === "" || !Number.isFinite(val)) return;
      ctx.updateAppState(
        (cur) => {
          const byAccount = { ...(cur.payouts?.byAccount || {}) };
          for (const id of vs.selectedIds) byAccount[id] = val;
          return { ...cur, payouts: { ...cur.payouts, byAccount } };
        },
        { updateBadge: true }
      );
    };

    bulkBar = h(
      "div",
      { className: "bulk-bar" },
      h("strong", null, `Выбрано: ${vs.selectedIds.size}`),
      bulkCat,
      bulkPayoutInput,
      h("button", { type: "button", className: "btn btn--sm", onClick: applyBulkPayout }, "Задать выплату"),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          onClick: () => {
            vs.selectedIds.clear();
            renderAccountsView(root, ctx);
          },
        },
        "Снять выделение"
      )
    );
  }

  // Table columns according to visibility settings
  const colCfg = state.settings?.columns || {};
  const dispCur = state.settings?.displayCurrency || "USD";
  const fx = state.settings?.fxRates || {};
  const hasConvEvent = hasConversionSetup(ctx.state);

  const allVisibleSelected = rows.length > 0 && rows.every((r) => vs.selectedIds.has(r.acc.id));

  const columns = [
    {
      key: "_select",
      sortable: false,
      width: "28px",
      align: "center",
      renderHeader: () =>
        h("input", {
          type: "checkbox",
          checked: allVisibleSelected,
          "aria-label": "Выбрать все",
          onChange: (e) => {
            if (e.target.checked) {
              for (const r of rows) vs.selectedIds.add(r.acc.id);
            } else {
              for (const r of rows) vs.selectedIds.delete(r.acc.id);
            }
            renderAccountsView(root, ctx);
          },
        }),
      render: (r) =>
        h("input", {
          type: "checkbox",
          checked: vs.selectedIds.has(r.acc.id),
          "aria-label": `Выбрать ${r.acc.name}`,
          onChange: (e) => {
            if (e.target.checked) vs.selectedIds.add(r.acc.id);
            else vs.selectedIds.delete(r.acc.id);
            renderAccountsView(root, ctx);
          },
        }),
    },
    {
      key: "name",
      label: "Кабинет",
      render: (r) =>
        h(
          "div",
          { className: "acc-name-cell", title: `${r.statusInfo.label} · ${r.acc.id}` },
          h("span", { className: `status-dot status-dot--${r.statusInfo.tone}` }),
          h(
            "div",
            { className: "acc-titles" },
            h(
              "span",
              { className: "acc-name-line" },
              r.acc.name,
              r.note ? h("span", { title: r.note }, " 📝") : null,
              r.isMuted ? h("span", { title: "Уведомления заглушены на 24ч" }, " 🔕") : null
            ),
            h(
              "span",
              { className: "acc-bm" },
              r.acc.businessName || r.acc.id,
              r.acc.currency && r.acc.currency !== "USD"
                ? h("span", { className: "acc-cur", title: "Валюта кабинета — суммы пересчитаны по курсу" }, r.acc.currency)
                : null
            )
          )
        ),
    },
  ];

  // An empty column only takes space from the numbers.
  if (colCfg.category !== false && rows.some((r) => r.category)) {
    columns.push({
      key: "category",
      label: "Категория",
      render: (r) =>
        r.category
          ? h(
              "span",
              { className: "cat-badge" },
              h("span", { className: "cat-dot", style: { backgroundColor: r.category.color } }),
              r.category.name
            )
          : h("span", { className: "tone-muted" }, "—"),
    });
  }

  if (colCfg.spend !== false) {
    columns.push({
      key: "spend",
      label: "Спенд",
      align: "right",
      render: (r) => formatMoney(r.metrics.spend, r.targetCur),
    });
  }

  if (colCfg.limit !== false) {
    columns.push({
      key: "limit",
      label: "Лимит/д",
      align: "right",
      render: (r) => {
        if (r.acc.adtrustDsl === -1) {
          return h("span", { className: "tone-muted" }, "∞");
        }
        if (r.acc.adtrustDsl === null) {
          return h("span", { className: "tone-muted" }, "—");
        }
        const warnThreshold = Number(state.alerts?.limitPct || 85);
        const barTone =
          r.limitPct >= warnThreshold ? "is-danger" : r.limitPct >= 70 ? "is-warn" : "";
        return h(
          "div",
          {
            className: "limit-cell",
            title: `Сегодня: ${formatMoney(r.todaySpendAcc, r.acc.currency)} / ${formatMoney(
              r.acc.adtrustDsl,
              r.acc.currency,
              { decimals: 0 }
            )}`,
          },
          h("span", null, formatMoney(r.limitDisplay, r.targetCur, { decimals: 0 })),
          h(
            "div",
            { className: "mini-bar" },
            h("div", {
              className: `mini-bar__fill ${barTone}`,
              style: { width: `${Math.round(r.limitPct)}%` },
            })
          )
        );
      },
    });
  }

  if (colCfg.balance !== false) {
    columns.push({
      key: "balance",
      label: "Баланс",
      align: "right",
      render: (r) =>
        h(
          "span",
          {
            className: [3, 8, 9].includes(r.acc.status) ? "tone-warn" : "",
          },
          formatMoney(r.balanceDisplay, r.targetCur)
        ),
    });
  }

  if (colCfg.conv !== false) {
    columns.push({
      key: "conv",
      label: "Конв.",
      align: "right",
      render: (r) => (hasConvEvent ? formatNumber(r.metrics.conv) : h("span", { className: "tone-muted" }, "—")),
    });
  }

  if (colCfg.revenue !== false) {
    columns.push({
      key: "revenue",
      label: "Доход",
      align: "right",
      render: (r) =>
        hasConvEvent
          ? formatMoney(r.metrics.revenue, r.targetCur)
          : h("span", { className: "tone-muted" }, "—"),
    });
  }

  if (colCfg.profit !== false) {
    columns.push({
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
          : h("span", { className: "tone-muted" }, "—"),
    });
  }

  if (colCfg.roi !== false) {
    columns.push({
      key: "roi",
      label: "ROI",
      align: "right",
      render: (r) => {
        if (!hasConvEvent || r.metrics.roi === null) {
          return h("span", { className: "roi-pill roi-pill--flat" }, "—");
        }
        const cls = r.metrics.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg";
        return h("span", { className: `roi-pill ${cls}` }, formatPct(r.metrics.roi));
      },
    });
  }

  if (colCfg.cpa !== false) {
    columns.push({
      key: "cpa",
      label: "CPA",
      align: "right",
      render: (r) =>
        hasConvEvent ? formatMoney(r.metrics.cpa, r.targetCur) : h("span", { className: "tone-muted" }, "—"),
    });
  }

  // Build grouped display rows if grouping is active
  let leafRows = rows;
  let tableRows = rows;

  if (vs.groupBy !== "none") {
    const groupsMap = new Map();
    const verticalsMap = new Map((state.verticals || []).map((v) => [v.id, v]));

    if (vs.groupBy === "vertical") {
      const orderedKeys = [...(state.verticals || []).map((v) => v.id), "none"];
      for (const k of orderedKeys) {
        if (verticalFilter !== "all" && k !== verticalFilter) continue;
        const vObj = verticalsMap.get(k);
        groupsMap.set(k, {
          key: k,
          label: vObj ? vObj.name : "Без типа",
          color: vObj ? vObj.color : "#64748B",
          items: [],
        });
      }

      const splitRows = [];
      for (const r of rows) {
        const byV = new Map();
        for (const c of r.accCampaigns || []) {
          const vId =
            resolveVertical({
              campaignId: c.campaignId,
              campaignName: c.campaignName,
              accountId: r.acc.id,
              verticals: state.verticals,
              campaignVertical: state.campaignVertical,
              accountVertical: state.accountVertical,
            }) || "none";
          if (verticalFilter !== "all" && vId !== verticalFilter) continue;
          if (!byV.has(vId)) byV.set(vId, []);
          byV.get(vId).push(c);
        }
        for (const [vId, cmps] of byV.entries()) {
          const vMetrics = sumCampaignListMetrics(cmps, r.acc, state);
          const item = {
            ...r,
            id: `${r.acc.id}::${vId}`,
            metrics: vMetrics,
          };
          if (!groupsMap.has(vId)) {
            groupsMap.set(vId, { key: vId, label: "Без типа", color: "#64748B", items: [] });
          }
          groupsMap.get(vId).items.push(item);
          splitRows.push(item);
        }
      }
      leafRows = splitRows;
    } else {
      for (const r of rows) {
        let gKey = "__none__";
        let gLabel = "Без группы";
        let gColor = null;
        if (vs.groupBy === "bm") {
          gKey = r.acc.businessId || "__none__";
          gLabel = r.acc.businessName || "Без BM";
        } else if (vs.groupBy === "category") {
          gKey = r.categoryId || "__none__";
          gLabel = r.category?.name || "Без категории";
          gColor = r.category?.color || "#64748B";
        }
        if (!groupsMap.has(gKey)) {
          groupsMap.set(gKey, { key: gKey, label: gLabel, color: gColor, items: [] });
        }
        groupsMap.get(gKey).items.push(r);
      }
    }

    const sumCur = dispCur || "USD";
    const built = [];
    for (const grp of groupsMap.values()) {
      if (grp.items.length === 0) continue;
      const sortedItems = sortRows(grp.items, vs.sortBy, vs.sortDir);
      let gSpendUsd = 0;
      let gConv = 0;
      let gRevUsd = 0;
      for (const item of sortedItems) {
        gSpendUsd += item.metrics.spendUsd;
        gConv += item.metrics.conv;
        gRevUsd += item.metrics.revenueUsd;
      }
      const gSpend = convertCurrency(gSpendUsd, "USD", sumCur, fx);
      const gRev = convertCurrency(gRevUsd, "USD", sumCur, fx);
      const gM = computeMetrics({ spend: gSpend, conversions: gConv, revenue: gRev });
      const isCollapsed = vs.collapsedGroups.has(grp.key);

      built.push({
        id: `grp::${grp.key}`,
        isGroupHeader: true,
        onToggle: () => {
          if (vs.collapsedGroups.has(grp.key)) vs.collapsedGroups.delete(grp.key);
          else vs.collapsedGroups.add(grp.key);
          renderAccountsView(root, ctx);
        },
        renderCell: (colKey) => {
          switch (colKey) {
            case "_select":
              return isCollapsed ? "▸" : "▾";
            case "name":
              return h(
                "span",
                { className: "group-toggle" },
                grp.color ? h("span", { className: "cat-dot", style: { backgroundColor: grp.color } }) : null,
                h("span", null, `${grp.label} (${sortedItems.length})`)
              );
            case "spend":
              return formatMoney(gM.spend, sumCur);
            case "conv":
              return hasConvEvent ? formatNumber(gM.conv) : "—";
            case "revenue":
              return hasConvEvent ? formatMoney(gM.revenue, sumCur) : "—";
            case "profit":
              return hasConvEvent
                ? h(
                    "span",
                    { className: gM.profit >= 0 ? "tone-profit" : "tone-loss" },
                    formatMoney(gM.profit, sumCur, { signed: true })
                  )
                : "—";
            case "roi":
              if (!hasConvEvent || gM.roi === null) {
                return h("span", { className: "roi-pill roi-pill--flat" }, "—");
              }
              return h(
                "span",
                { className: `roi-pill ${gM.roi >= 0 ? "roi-pill--pos" : "roi-pill--neg"}` },
                formatPct(gM.roi)
              );
            case "cpa":
              return hasConvEvent ? formatMoney(gM.cpa, sumCur) : "—";
            default:
              return "";
          }
        },
      });

      if (!isCollapsed) {
        built.push(...sortedItems);
      }
    }
    tableRows = built;
  }

  // Totals footer (aggregated in displayCurrency or USD fallback when displayCurrency === "")
  const sumCurrency = dispCur || "USD";
  let sumSpendUsd = 0;
  let sumConv = 0;
  let sumRevUsd = 0;
  let sumBalanceUsd = 0;
  const seenBalanceAccs = new Set();

  for (const r of leafRows) {
    sumSpendUsd += r.metrics.spendUsd;
    sumConv += r.metrics.conv;
    sumRevUsd += r.metrics.revenueUsd;
    if (!seenBalanceAccs.has(r.acc.id)) {
      seenBalanceAccs.add(r.acc.id);
      sumBalanceUsd += convertCurrency(r.acc.balance, r.acc.currency, "USD", fx);
    }
  }

  const totSpend = convertCurrency(sumSpendUsd, "USD", sumCurrency, fx);
  const totRev = convertCurrency(sumRevUsd, "USD", sumCurrency, fx);
  const totBal = convertCurrency(sumBalanceUsd, "USD", sumCurrency, fx);
  const totM = computeMetrics({ spend: totSpend, conversions: sumConv, revenue: totRev });

  const footerMap = {
    _select: "",
    name: `Итого (${seenBalanceAccs.size})`,
    category: "",
    spend: formatMoney(totM.spend, sumCurrency),
    limit: "",
    balance: formatMoney(totBal, sumCurrency),
    conv: hasConvEvent ? formatNumber(totM.conv) : "—",
    revenue: hasConvEvent ? formatMoney(totM.revenue, sumCurrency) : "—",
    profit: hasConvEvent
      ? h(
          "span",
          { className: totM.profit >= 0 ? "tone-profit" : "tone-loss" },
          formatMoney(totM.profit, sumCurrency, { signed: true })
        )
      : "—",
    roi: hasConvEvent ? formatPct(totM.roi) : "—",
    cpa: hasConvEvent ? formatMoney(totM.cpa, sumCurrency) : "—",
  };
  const footerCells = columns.map((c) => footerMap[c.key] ?? "");

  const table = buildSortableTable({
    columns,
    rows: tableRows,
    sortBy: vs.sortBy,
    sortDir: vs.sortDir,
    onSort: (key) => {
      if (vs.sortBy === key) {
        vs.sortDir = vs.sortDir === "desc" ? "asc" : "desc";
      } else {
        vs.sortBy = key;
        vs.sortDir = key === "name" || key === "category" ? "asc" : "desc";
      }
      renderAccountsView(root, ctx);
    },
    rowClassName: (r) => (r.isBanned ? "is-banned" : ""),
    onRowClick: (r) => {
      if (vs.expandedIds.has(r.id)) vs.expandedIds.delete(r.id);
      else vs.expandedIds.add(r.id);
      renderAccountsView(root, ctx);
    },
    expandedIds: vs.expandedIds,
    renderExpanded: (r) => renderDetailPanel(r, ctx),
    footerCells,
    emptyNode: "По выбранным фильтрам кабинетов не найдено.",
  });

  mount(root, toolbar, bulkBar, table);
}
