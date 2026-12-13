/**
 * LThelper UI controller (popup 780x600 & full-tab ?view=tab).
 */

import { getState, updateState, getActiveProfile, DEFAULT_KPI_CARDS } from "../src/lib/store.js";
import { validateToken, fetchFxRates, sameHourRows, needsFullRefresh } from "../src/lib/fb.js";
import {
  convertCurrency,
  extractConversions,
  extractActionValue,
  resolveVertical,
  resolvePayout,
  computeRevenue,
  computeMetrics,
  computeDeltaPct,
  computeSpendForecast,
  aggregateCampaignsByVertical,
  fxStatus,
  resolveEventPlan,
  evaluateConversions,
  mergeEvents,
  hasConversionSetup,
} from "../src/lib/metrics.js";
import {
  formatMoney,
  formatNumber,
  formatPct,
  formatRelativeMinutes,
  getStatusInfo,
  PERIOD_LABELS,
} from "../src/lib/format.js";
import { h, mount } from "./components/dom.js";
import { REPORT_TIMEZONES, dayElapsedShare, planSameHour, tzOffsetMin } from "../src/lib/tz.js";
import { showToast } from "./components/toast.js";
import { openModal, closeModal } from "./components/modal.js";
import { renderAccountsView } from "./views/accounts.js";
import { renderStatsView } from "./views/stats.js";
import { renderHistoryView } from "./views/history.js";
import { renderAnalyticsView } from "./views/analytics.js";
import { renderPixelsView } from "./views/pixels.js";
import { renderCommentsView } from "./views/comments.js";
import { renderAlertsView } from "./views/alerts.js";
import { renderSettingsView } from "./views/settings.js";

const isTabView = new URLSearchParams(window.location.search).get("view") === "tab";
if (isTabView) {
  document.documentElement.classList.add("is-tab");
  document.body.classList.add("is-tab");
}

const VIEWS = ["accounts", "stats", "history", "analytics", "pixels", "comments", "alerts", "settings"];
/** What stands above a view: type filter and totals only where they change something. */
const TYPE_BAR_VIEWS = new Set(["accounts", "stats", "history", "analytics"]);
const KPI_VIEWS = new Set(["accounts", "stats", "analytics"]);

/** Small per-browser UI memory (last tab, hidden hints). */
const uiMemory = {
  get: (key) => {
    try {
      return localStorage.getItem(`lt_ui_${key}`) || "";
    } catch {
      return "";
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(`lt_ui_${key}`, value);
    } catch {}
  },
};

const ctx = {
  state: null,
  period: "today",
  activeView: VIEWS.includes(uiMemory.get("view")) ? uiMemory.get("view") : "accounts",
  isRefreshing: false,
  pixelsLoading: false,
  pixelsError: "",
  errorMessage: "",
  campaignCache: {},
  analyticsCache: {},
  ui: {
    vertical: "all",
  },
  viewState: {
    accounts: {
      search: "",
      categoryId: "all",
      statusFilter: "all",
      groupBy: "none",
      collapsedGroups: new Set(),
      sortBy: "default",
      sortDir: "desc",
      expandedIds: new Set(),
      selectedIds: new Set(),
    },
    stats: {
      search: "",
      groupBy: "none",
      hideZero: true,
      sortBy: "spend",
      sortDir: "desc",
    },
    history: {
      rangeDays: 30,
      categoryId: "all",
      accountId: "all",
    },
    analytics: {
      subTab: "hourly",
      sortBy: "spend",
      sortDir: "desc",
      creativeOrder: "best",
      creativeGroup: "name",
    },
    pixels: {
      businessId: "all",
      search: "",
      health: "all",
      sortBy: "health",
      sortDir: "asc",
      expandedIds: new Set(),
    },
  },
  showToast,
  setTab,
  setPeriod,
  setVertical,
  refresh,
  loadPixels,
  grabToken,
  sendBgMessage,
  updateAppState,
  openManualTokenModal,
};

function sendBgMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false, error: "Пустой ответ фонового процесса" });
    });
  });
}

// Show the loaded version next to the logo, so it is obvious whether Chrome picked up an update.
try {
  const verEl = document.getElementById("brand-ver");
  if (verEl) verEl.textContent = `v${chrome.runtime.getManifest().version}`;
} catch {}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme === "light" ? "light" : "dark");
}

async function updateAppState(updater, { rerender = true, syncAlarms = false, updateBadge = false } = {}) {
  ctx.state = await updateState(updater);
  if (ctx.preview) ctx.state = { ...ctx.state, snapshot: ctx.preview };
  applyTheme(ctx.state.settings?.theme);
  if (syncAlarms) {
    sendBgMessage({ type: "syncAlarms" });
  }
  if (updateBadge) {
    sendBgMessage({ type: "updateBadge" });
  }
  if (rerender) {
    renderAll();
  }
  return ctx.state;
}

async function grabToken() {
  if (ctx.isRefreshing) return;
  ctx.isRefreshing = true;
  ctx.errorMessage = "";
  renderChrome();

  try {
    const res = await sendBgMessage({ type: "grabToken" });
    if (!res.ok) {
      ctx.errorMessage = res.error || "Не удалось перехватить токен.";
      showToast(ctx.errorMessage, "danger");
      return;
    }
    ctx.state = res.state || (await getState());
    showToast(`Профиль «${res.profile?.name || "Facebook"}» подключён`, "success");
    await refresh(true);
  } finally {
    ctx.isRefreshing = false;
    renderAll();
  }
}

/** `quiet`: started by the popup itself, so success needs no toast. */
async function refresh(full = true, { quiet = false } = {}) {
  if (ctx.isRefreshing) return;
  ctx.isRefreshing = true;
  ctx.errorMessage = "";
  renderChrome();

  try {
    const res = await sendBgMessage({ type: "refresh", full });
    ctx.preview = null;
    ctx.state = res.state || (await getState());
    if (!res.ok) {
      ctx.errorMessage = res.error || "Не удалось обновить данные.";
      showToast(ctx.errorMessage, res.rateLimited ? "warn" : "danger");
    } else {
      ctx.errorMessage = "";
      if (!quiet) showToast("Данные обновлены", "success", 2000);
    }
  } finally {
    ctx.preview = null;
    ctx.isRefreshing = false;
    renderData();
  }
}

/** «Сегодня» arrives before the rest of a refresh: show it at once. */
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "snapshotPreview" || !ctx.isRefreshing || !ctx.state) return;
  if (msg.snapshot?.profileId !== getActiveProfile(ctx.state)?.id) return;
  ctx.preview = msg.snapshot;
  ctx.state = { ...ctx.state, snapshot: msg.snapshot };
  renderData();
});

async function loadPixels(force = false) {
  if (ctx.pixelsLoading) {
    return { ok: false, loading: true, error: "Данные пикселей уже загружаются." };
  }
  const active = getActiveProfile(ctx.state);
  if (!active) {
    return { ok: false, error: "Сначала подключите профиль Facebook." };
  }

  ctx.pixelsLoading = true;
  ctx.pixelsError = "";
  renderActiveView();

  let response = null;
  try {
    response = await sendBgMessage({ type: "loadPixels", force: Boolean(force) });
    ctx.state = response?.state || (await getState());
    if (!response?.ok) {
      ctx.pixelsError = response?.error || "Не удалось загрузить пиксели.";
      if (force) ctx.showToast(ctx.pixelsError, response?.rateLimited ? "warn" : "danger");
    } else if (force) {
      ctx.showToast("Пиксели обновлены", "success", 2000);
    }
    return response;
  } catch (err) {
    ctx.pixelsError = err?.message || "Не удалось загрузить пиксели.";
    if (force) ctx.showToast(ctx.pixelsError, "danger");
    return { ok: false, error: ctx.pixelsError };
  } finally {
    ctx.pixelsLoading = false;
    renderAll();
  }
}

function openManualTokenModal() {
  const nameInput = h("input", {
    type: "text",
    className: "input",
    placeholder: "Название профиля (необязательно)",
    style: { width: "100%", marginBottom: "8px" },
  });
  const tokenInput = h("textarea", {
    className: "textarea",
    placeholder: "Вставьте токен вида EAA...",
    style: { width: "100%" },
  });
  const statusLine = h("div", { className: "form-hint" }, "Токен будет проверен запросом к /me и сохранится локально.");
  const submitBtn = h("button", { type: "button", className: "btn btn--primary" }, "Проверить и сохранить");

  submitBtn.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    if (!token) {
      showToast("Вставьте токен Facebook", "warn");
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "Проверяем…";
    try {
      const check = await validateToken(token, ctx.state?.apiVersion || "v23.0");
      if (!check.valid) {
        statusLine.textContent = check.error || "Токен не прошёл проверку.";
        statusLine.className = "form-hint tone-loss";
        return;
      }
      const customName = nameInput.value.trim();
      let savedId = null;
      await updateAppState(
        (cur) => {
          const profiles = [...cur.profiles];
          const idx = profiles.findIndex((p) => p.fbUserId === check.user.id);
          if (idx >= 0) {
            savedId = profiles[idx].id;
            profiles[idx] = {
              ...profiles[idx],
              token,
              fbUserName: check.user.name,
              name: customName || profiles[idx].name || check.user.name,
              expired: false,
            };
          } else {
            savedId = `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            profiles.push({
              id: savedId,
              name: customName || check.user.name,
              token,
              fbUserName: check.user.name,
              fbUserId: check.user.id,
              addedAt: Date.now(),
              expired: false,
            });
          }
          const tokenExpiredAlerted = { ...(cur.alertState?.tokenExpiredAlerted || {}) };
          delete tokenExpiredAlerted[savedId];
          return {
            ...cur,
            profiles,
            activeProfileId: savedId,
            alertState: { ...cur.alertState, tokenExpiredAlerted },
          };
        },
        { rerender: false, updateBadge: true },
      );
      closeModal();
      showToast(`Профиль «${customName || check.user.name}» сохранён`, "success");
      await refresh(true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Проверить и сохранить";
    }
  });

  openModal({
    title: "Добавить токен вручную",
    body: h("div", null, nameInput, tokenInput, statusLine),
    actions: [h("button", { type: "button", className: "btn", onClick: closeModal }, "Отмена"), submitBtn],
  });
}

/** Label like "UTC+5" for a zone right now. */
function utcLabel(tz) {
  const off = tzOffsetMin(tz || undefined);
  const sign = off < 0 ? "−" : "+";
  const a = Math.abs(off);
  return `UTC${sign}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, "0")}` : ""}`;
}

/** Header timezone select: re-fetches all periods in the chosen zone. */
function renderTzSelect() {
  const sel = document.getElementById("tz-select");
  if (!sel || !ctx.state) return;
  const current = ctx.state.settings?.reportTz || "";
  if (sel.dataset.current === current) return;
  sel.dataset.current = current;
  const known = REPORT_TIMEZONES.some((z) => z.id === current);
  mount(
    sel,
    ...REPORT_TIMEZONES.map((z) =>
      h("option", { value: z.id, selected: z.id === current }, z.id ? z.label : "Пояс кабинета"),
    ),
    known ? null : h("option", { value: current, selected: true }, `${current} (${utcLabel(current)})`),
  );
  sel.title = current
    ? `Сутки считаются по ${utcLabel(current)} (${current}). Данные пересчитываются по часам.`
    : "Сутки считаются по часовому поясу каждого кабинета (как в Ads Manager).";
  if (!sel.dataset.bound) {
    sel.dataset.bound = "1";
    sel.addEventListener("change", async (e) => {
      const reportTz = e.target.value;
      await updateAppState((cur) => ({ ...cur, settings: { ...cur.settings, reportTz } }), { rerender: false });
      showToast(reportTz ? `Пересчитываю по ${utcLabel(reportTz)}…` : "Пересчитываю по поясу кабинетов…", "info", 2000);
      refresh(true);
    });
  }
}

function setPeriod(period) {
  ctx.period = period;
  renderAll();
  // After quick refreshes only «Сегодня» is fresh.
  const { snapshot, settings } = ctx.state || {};
  if (period !== "today" && snapshot?.at && needsFullRefresh(snapshot, settings?.reportTz)) refresh(true, { quiet: true });
}

function setVertical(verticalId) {
  ctx.ui.vertical = verticalId || "all";
  renderAll();
}

function setTab(viewName) {
  if (ctx.activeView !== viewName) document.getElementById("view-root").scrollTop = 0;
  ctx.activeView = viewName;
  uiMemory.set("view", viewName);
  renderAll();
  if (viewName === "pixels") {
    const active = getActiveProfile(ctx.state);
    const pixels = ctx.state?.pixels;
    const stale = active && (pixels?.profileId !== active.id || Date.now() - Number(pixels?.at || 0) > 10 * 60 * 1000);
    if (stale) loadPixels(false);
  }
}

function renderChrome() {
  const state = ctx.state;
  if (!state) return;

  // Profile dropdown
  const profileSelect = document.getElementById("profile-select");
  if (profileSelect) {
    const active = getActiveProfile(state);
    mount(
      profileSelect,
      state.profiles.length === 0
        ? h("option", { value: "" }, "Нет профиля")
        : state.profiles.map((p) =>
            h("option", { value: p.id, selected: active?.id === p.id }, `${p.name}${p.expired ? " (истёк)" : ""}`),
          ),
    );
    profileSelect.value = active?.id || "";
  }

  // Period buttons
  document.querySelectorAll("#period-control .segment").forEach((btn) => {
    const active = btn.dataset.period === ctx.period;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  // Refresh button & health rail
  const refreshBtn = document.getElementById("refresh-button");
  if (refreshBtn) {
    refreshBtn.classList.toggle("is-spinning", ctx.isRefreshing);
    refreshBtn.disabled = ctx.isRefreshing;
    const at = state.snapshot?.profileId === getActiveProfile(state)?.id ? state.snapshot?.at : 0;
    refreshBtn.title = `Обновить (R)${at ? ` · данные: ${formatRelativeMinutes(at)}` : ""}`;
  }

  const healthRail = document.getElementById("health-rail");
  const isRateLimited = Number(state.rateLimit?.pausedUntil || 0) > Date.now();
  if (healthRail) {
    healthRail.classList.toggle("is-loading", ctx.isRefreshing);
    healthRail.classList.toggle("is-rate-limited", !ctx.isRefreshing && isRateLimited);
  }

  // Updated label
  const updatedLabel = document.getElementById("updated-label");
  if (updatedLabel) {
    const activeProf = getActiveProfile(state);
    const sameProfile = state.snapshot?.profileId === activeProf?.id;
    updatedLabel.textContent = sameProfile ? formatRelativeMinutes(state.snapshot?.at) : "данные не загружены";
  }

  // Tabs active & alert count
  document.querySelectorAll("#main-tabs .main-tab").forEach((tab) => {
    const active = tab.dataset.view === ctx.activeView;
    tab.classList.toggle("is-active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  document.getElementById("settings-button")?.classList.toggle("is-active", ctx.activeView === "settings");

  const alertCountEl = document.getElementById("alert-count");
  if (alertCountEl) {
    if (ctx.activeView === "alerts") uiMemory.set("alertsSeen", String(Date.now()));
    const seen = Number(uiMemory.get("alertsSeen") || 0);
    const count = (state.alertLog || []).filter((ev) => Number(ev.at) > seen).length;
    alertCountEl.hidden = count === 0;
    alertCountEl.textContent = count > 99 ? "99+" : String(count);
  }

  // Hide open-in-tab button when already in tab mode
  const openTabBtn = document.getElementById("open-tab-button");
  if (openTabBtn) {
    openTabBtn.hidden = isTabView;
  }

  renderBanner();
}

/** Non-USD currencies of loaded accounts whose rate is not exact (built-in approximation or unknown). */
function currenciesNeedingRates(state) {
  const accounts = state.snapshot?.accounts || [];
  // Totals (KPI, history) are always summed in USD, so any non-USD account needs a rate.
  const seen = new Map();
  for (const acc of accounts) {
    const code = String(acc.currency || "").toUpperCase();
    if (!code || code === "USD" || seen.has(code)) continue;
    const st = fxStatus(code, state.settings?.fxRates);
    if (st.source === "approx" || st.source === "missing") seen.set(code, { code, source: st.source });
  }
  return [...seen.values()];
}

/** Asks for the open.er-api.com permission, loads live rates and turns on auto-update. */
async function enableAutoFx() {
  try {
    const granted = await chrome.permissions.request({ origins: ["https://open.er-api.com/*"] });
    if (!granted) {
      showToast("Без разрешения для open.er-api.com курсы не загрузить", "warn");
      return;
    }
    const res = await fetchFxRates();
    await updateAppState(
      (cur) => ({
        ...cur,
        settings: { ...cur.settings, fxAuto: true, fxRates: { ...cur.settings.fxRates, ...res.rates }, fxUpdatedAt: res.updatedAt },
      }),
      { updateBadge: true },
    );
    showToast("Курсы загружены, автообновление включено", "success", 2500);
  } catch (err) {
    showToast(err?.message || "Не удалось загрузить курсы", "danger");
  }
}

function renderBanner() {
  const banner = document.getElementById("system-banner");
  if (!banner || !ctx.state) return;
  const state = ctx.state;
  const activeProfile = getActiveProfile(state);
  const now = Date.now();

  if (Number(state.rateLimit?.pausedUntil || 0) > now) {
    const mins = Math.max(1, Math.ceil((state.rateLimit.pausedUntil - now) / 60000));
    banner.className = "system-banner";
    mount(banner, h("span", null, `Пауза лимитов Facebook API (~${mins} мин). ${state.rateLimit.reason || ""}`));
    banner.hidden = false;
    return;
  }

  if (activeProfile?.expired) {
    banner.className = "system-banner system-banner--danger";
    mount(
      banner,
      h("span", null, `Токен профиля «${activeProfile.name}» истёк (ошибка 190).`),
      h(
        "button",
        { type: "button", className: "btn btn--sm btn--primary", onClick: () => grabToken() },
        "Перехватить токен",
      ),
    );
    banner.hidden = false;
    return;
  }

  if (ctx.errorMessage) {
    banner.className = "system-banner system-banner--danger";
    mount(
      banner,
      h("span", null, ctx.errorMessage),
      h("button", { type: "button", className: "btn btn--sm", onClick: () => refresh(true) }, "Повторить"),
    );
    banner.hidden = false;
    return;
  }

  if (activeProfile && !hasConversionSetup(state)) {
    banner.className = "system-banner system-banner--info";
    mount(
      banner,
      h("span", null, "Выберите событие конверсии пикселя, чтобы считать доход, профит и ROI."),
      h(
        "button",
        { type: "button", className: "btn btn--sm btn--primary", onClick: () => setTab("settings") },
        "Выбрать в настройках",
      ),
    );
    banner.hidden = false;
    return;
  }

  // Accounts in currencies without an exact rate: amounts use an approximate built-in rate (or 0 if unknown).
  const fxIssues = currenciesNeedingRates(state);
  const fxCodes = fxIssues.map((x) => x.code).sort().join(",");
  if (fxIssues.length && uiMemory.get("fxHidden") !== fxCodes) {
    const approx = fxIssues.filter((x) => x.source === "approx").map((x) => x.code);
    const missing = fxIssues.filter((x) => x.source === "missing").map((x) => x.code);
    const parts = [];
    if (approx.length) parts.push(`${approx.join(", ")}: курс примерный, суммы могут отличаться`);
    if (missing.length) parts.push(`${missing.join(", ")}: курса нет, суммы не учтены`);
    banner.className = "system-banner system-banner--info";
    mount(
      banner,
      h("span", null, `${parts.join("; ")}`),
      h("button", { type: "button", className: "btn btn--sm btn--primary", onClick: enableAutoFx }, "Включить автокурсы"),
      h("button", { type: "button", className: "btn btn--sm", onClick: () => { uiMemory.set("fxHidden", fxCodes); renderBanner(); } }, "Скрыть"),
    );
    banner.hidden = false;
    return;
  }

  banner.hidden = true;
  mount(banner);
}

/** Type filter: every tile is a filter and shows that type's spend, ROI and main conversion. */
function renderTypeBar() {
  const bar = document.getElementById("vertical-bar");
  const state = ctx.state;
  const active = getActiveProfile(state);
  const verticals = state.verticals || [];
  // «Без типа» means something only next to real types.
  const known = verticals.length > 0 && (ctx.ui.vertical === "none" || verticals.some((v) => v.id === ctx.ui.vertical));
  if (!known) ctx.ui.vertical = "all";
  bar.hidden = !active || !verticals.length || !TYPE_BAR_VIEWS.has(ctx.activeView);
  if (bar.hidden) return;

  const snap = state.snapshot?.profileId === active.id ? state.snapshot : null;
  const campaigns = snap?.campaigns?.[ctx.period];
  const agg = Array.isArray(campaigns)
    ? aggregateCampaignsByVertical({
        campaigns,
        accountsMap: new Map((snap.accounts || []).map((a) => [a.id, a])),
        verticals,
        campaignVertical: state.campaignVertical,
        accountVertical: state.accountVertical,
        accountCategory: state.accountCategory,
        payouts: state.payouts,
        settings: state.settings,
      })
    : null;
  const hasConvEvent = hasConversionSetup(state);

  const tile = ({ id, name, color }) => {
    const selected = ctx.ui.vertical === id;
    const m = agg?.byVertical[id];
    const plan = resolveEventPlan({ verticalId: id === "none" ? null : id, verticals, settings: state.settings });
    const events = (plan?.events || []).map((ev) => {
      const e = m?.events?.[ev.key] || { count: 0, cost: null };
      return { key: ev.key, label: ev.label, text: `${formatNumber(e.count || 0)} · ${e.cost != null ? formatMoney(e.cost, agg?.currency) : "—"}` };
    });
    const main = m && hasConvEvent ? plan?.events?.find((ev) => ev.key === plan.primary) : null;
    const share = Math.max(0, Math.min(100, Math.round(m?.sharePct || 0)));
    return h(
      "button",
      {
        type: "button",
        className: `type-tile${selected ? " is-active" : ""}`,
        style: { "--tile": color },
        "aria-pressed": String(selected),
        title: m ? [`${name}: ${share}% спенда`, ...events.map((e) => `${e.label}: ${e.text}`)].join("\n") : `Только ${name}`,
        onClick: () => setVertical(selected ? "all" : id),
      },
      h(
        "span",
        { className: "type-tile__head" },
        h("span", { className: "cat-dot", style: { backgroundColor: color } }),
        h("span", { className: "type-tile__name" }, name),
        m && hasConvEvent && m.roi !== null
          ? h("span", { className: `type-tile__roi ${m.roi >= 0 ? "tone-profit" : "tone-loss"}` }, formatPct(m.roi, { decimals: 0 }))
          : null,
      ),
      h(
        "span",
        { className: "type-tile__sub" },
        h("b", null, m ? formatMoney(m.spend, agg.currency) : "—"),
        main
          ? h(
              "span",
              { className: "type-tile__conv" },
              h("span", null, main.label),
              formatNumber(m.events?.[main.key]?.count || 0),
            )
          : null,
      ),
      m && events.length
        ? h("span", { className: "type-tile__events" }, events.map((e) => h("span", null, h("b", null, e.label), ` ${e.text}`)))
        : null,
      h("span", { className: "type-tile__share" }, h("span", { style: { width: `${share}%` } })),
    );
  };

  const none = agg?.byVertical.none;
  const showNone = ctx.ui.vertical === "none" || !agg || none?.spendUsd > 0 || none?.conv > 0;
  mount(
    bar,
    h(
      "button",
      {
        type: "button",
        className: `type-tile type-tile--all${ctx.ui.vertical === "all" ? " is-active" : ""}`,
        "aria-pressed": String(ctx.ui.vertical === "all"),
        onClick: () => setVertical("all"),
      },
      "Все",
    ),
    verticals.map((v) => tile({ id: v.id, name: v.name, color: v.color || "#8B5CF6" })),
    showNone ? tile({ id: "none", name: "Без типа", color: "#7b8f9a" }) : null,
  );
}

function countAccountStatuses(accounts) {
  let active = 0;
  let issue = 0;
  let banned = 0;
  for (const acc of accounts) {
    const g = getStatusInfo(acc.status).group;
    if (g === "active") active += 1;
    else if (g === "issue") issue += 1;
    else if (g === "banned") banned += 1;
  }
  return { active, issue, banned };
}

function computeLimitUsagePct(accounts, fx) {
  let todaySpendUsd = 0;
  let dslUsd = 0;
  for (const acc of accounts) {
    if (acc.status !== 1 || !(acc.adtrustDsl > 0)) continue;
    todaySpendUsd += convertCurrency(Number(acc.insights?.today?.spend || 0), acc.currency, "USD", fx);
    dslUsd += convertCurrency(acc.adtrustDsl, acc.currency, "USD", fx);
  }
  if (dslUsd <= 0) return null;
  return (todaySpendUsd / dslUsd) * 100;
}

function computeKpiSummary(accounts, period, state, verticalFilter = "all") {
  const fx = state.settings?.fxRates || {};
  const targetCur = state.settings?.displayCurrency || "USD";
  const convEvent = state.settings?.conversionEvent || "";
  const campaignsMap = state.snapshot?.campaigns;
  const accMap = new Map(accounts.map((a) => [a.id, a]));

  if (verticalFilter !== "all") {
    if (!campaignsMap || !Array.isArray(campaignsMap[period])) {
      return {
        ...computeMetrics({ spend: 0, conversions: 0, revenue: 0 }),
        currency: targetCur,
        accountCounts: { active: 0, issue: 0, banned: 0 },
        limitUsePct: null,
        missingCampaigns: true,
      };
    }

    const agg = aggregateCampaignsByVertical({
      campaigns: campaignsMap[period],
      accountsMap: accMap,
      verticals: state.verticals,
      campaignVertical: state.campaignVertical,
      accountVertical: state.accountVertical,
      accountCategory: state.accountCategory,
      payouts: state.payouts,
      settings: state.settings,
    });
    const bucket = agg.byVertical[verticalFilter];
    if (!bucket) {
      return {
        ...computeMetrics({ spend: 0, conversions: 0, revenue: 0 }),
        currency: targetCur,
        accountCounts: { active: 0, issue: 0, banned: 0 },
        limitUsePct: null,
      };
    }
    const matchingAccounts = (bucket.accountIds || []).map((id) => accMap.get(id)).filter(Boolean);
    return {
      ...bucket,
      currency: targetCur,
      accountCounts: countAccountStatuses(matchingAccounts),
      limitUsePct: computeLimitUsagePct(matchingAccounts, fx),
    };
  }

  const periodCampaigns = Array.isArray(campaignsMap?.[period]) ? campaignsMap[period] : null;
  const campaignsByAcc = new Map();
  if (periodCampaigns) {
    for (const c of periodCampaigns) {
      if (!c?.accountId) continue;
      if (!campaignsByAcc.has(c.accountId)) campaignsByAcc.set(c.accountId, []);
      campaignsByAcc.get(c.accountId).push(c);
    }
  }

  let spendUsd = 0;
  let conv = 0;
  let revUsd = 0;
  let impressions = 0;
  let clicks = 0;
  const events = {};

  // Conversions follow each campaign's type (PWA: Purchase value, NUTRA: Lead × payout, …);
  // accounts without campaign rows fall back to the account's type or the global event.
  const evalRow = (row, acc, verticalId, campaignId) => {
    const payoutUsd = resolvePayout({
      campaignId,
      verticalId,
      accountId: acc.id,
      categoryId: state.accountCategory?.[acc.id],
      payouts: state.payouts,
      defaultPayout: state.settings?.defaultPayout,
    });
    return evaluateConversions({
      insight: row,
      plan: resolveEventPlan({ verticalId, verticals: state.verticals, settings: state.settings }),
      accountCurrency: acc.currency,
      fxRates: fx,
      payoutUsd,
    });
  };

  for (const acc of accounts) {
    const ins = acc.insights?.[period];
    if (!ins) continue;
    spendUsd += convertCurrency(Number(ins.spend || 0), acc.currency, "USD", fx);
    impressions += Number(ins.impressions || 0);
    clicks += Number(ins.clicks || 0);

    const accCampaigns = campaignsByAcc.get(acc.id);
    if (accCampaigns && accCampaigns.length > 0) {
      for (const cmp of accCampaigns) {
        const vId = resolveVertical({
          campaignId: cmp.campaignId,
          campaignName: cmp.campaignName,
          accountId: acc.id,
          verticals: state.verticals,
          campaignVertical: state.campaignVertical,
          accountVertical: state.accountVertical,
        });
        const r = evalRow(cmp, acc, vId, cmp.campaignId);
        conv += r.conv;
        revUsd += r.revenueUsd;
        mergeEvents(events, r.events);
      }
    } else {
      const r = evalRow(ins, acc, state.accountVertical?.[acc.id] || null, null);
      conv += r.conv;
      revUsd += r.revenueUsd;
      mergeEvents(events, r.events);
    }
  }

  const spend = convertCurrency(spendUsd, "USD", targetCur, fx);
  const revenue = convertCurrency(revUsd, "USD", targetCur, fx);
  return {
    ...computeMetrics({ spend, conversions: conv, revenue, impressions, clicks }),
    events: Object.fromEntries(
      Object.entries(events).map(([k, e]) => [
        k,
        { ...e, cost: e.count > 0 ? spend / e.count : null, value: convertCurrency(e.valueUsd, "USD", targetCur, fx) },
      ]),
    ),
    currency: targetCur,
    accountCounts: countAccountStatuses(accounts),
    limitUsePct: computeLimitUsagePct(accounts, fx),
  };
}

/**
 * Today against yesterday up to the same clock time: { cur, prev, skipped, time }. null = no such data.
 * Accounts whose yesterday did not load are left out of both sides.
 */
function sameHourComparison(accounts, state, verticalFilter) {
  const snap = state.snapshot;
  const same = snap?.sameHour;
  const reportTz = state.settings?.reportTz || "";
  if (!same || same.at !== snap.at || same.reportTz !== reportTz) return null;
  const failed = new Set(same.failed || []);
  const included = accounts.filter((a) => !failed.has(a.id));
  if (!included.length) return null;

  const rows = sameHourRows(same);
  const totals = new Map();
  for (const r of rows) {
    const t = totals.get(r.accountId) || { spend: 0, impressions: 0, clicks: 0 };
    for (const k of ["spend", "impressions", "clicks"]) t[k] += r[k];
    totals.set(r.accountId, t);
  }
  const summary = (accs, period, campaigns) =>
    computeKpiSummary(accs, period, { ...state, snapshot: { ...snap, campaigns: { [period]: campaigns } } }, verticalFilter);
  const todayRows = snap.campaigns?.today;
  const cur = summary(
    included,
    "today",
    Array.isArray(todayRows) ? todayRows.filter((c) => !failed.has(c.accountId)) : undefined,
  );
  const prev = summary(
    included.map((a) => ({ ...a, insights: { sameHour: totals.get(a.id) } })),
    "sameHour",
    rows,
  );
  if (cur.missingCampaigns) return null;

  // One clock time for all accounts only when the report zone is set; otherwise each account has its own.
  let time = "";
  if (reportTz) {
    const { start, cutoff } = planSameHour(reportTz, reportTz, same.at);
    const min = Math.floor((cutoff - start) / 60000);
    time = `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  }
  return { cur, prev, skipped: failed.size, time };
}

function renderKpiStrip() {
  const strip = document.getElementById("kpi-strip");
  const state = ctx.state;
  const active = getActiveProfile(state);
  strip.hidden = !active || !KPI_VIEWS.has(ctx.activeView);
  if (strip.hidden) return;
  const accounts = active && state.snapshot?.profileId === active.id ? state.snapshot?.accounts || [] : [];

  const cur = computeKpiSummary(accounts, ctx.period, state, ctx.ui.vertical);
  const cmp = ctx.period === "today" ? sameHourComparison(accounts, state, ctx.ui.vertical) : null;

  /** Change against yesterday at this hour. `pick` reads the value from a KPI summary. */
  const makeDelta = (pick, lowerIsBetter = false) => {
    if (!cmp) return null;
    const d = computeDeltaPct(pick(cmp.cur), pick(cmp.prev));
    if (d === null) return null;
    const good = lowerIsBetter ? d <= 0 : d >= 0;
    return h(
      "span",
      { className: `kpi-delta ${good ? "tone-profit" : "tone-loss"}` },
      d > 999 ? ">999%" : formatPct(d, { signed: true, decimals: 0 }),
    );
  };
  const yesterdayLine = (text) =>
    cmp ? h("div", { className: "kpi-sub", title: `Вчера к этому же времени: ${text}` }, `вчера ${text}`) : null;
  // The hour in progress is counted by its elapsed share, so counts may be fractional.
  const convCount = (s) => Math.round(s.conv || 0);
  const cpaOf = (s) => (convCount(s) > 0 ? s.spend / convCount(s) : null);
  const eventCount = (key) => (s) => Math.round(s.events?.[key]?.count || 0);

  const card = (label, value, toneClass = "", deltaNode = null, subNode = null, extraClass = "") =>
    h(
      "div",
      { className: `kpi-card ${extraClass}` },
      h("div", { className: "kpi-label" }, h("span", null, label), deltaNode),
      h("div", { className: `kpi-value ${toneClass}`, title: String(value) }, value),
      subNode,
    );
  /** Secondary number: one line under the main ones. */
  const stat = (label, value, deltaNode = null) =>
    h("span", { className: "kpi-stat" }, h("span", null, label), h("b", null, value), deltaNode);

  const c = cur.currency;
  const hasConvEvent = hasConversionSetup(state);
  const selVertical = ctx.ui.vertical && ctx.ui.vertical !== "all" ? ctx.ui.vertical : null;
  const selPlan = selVertical
    ? resolveEventPlan({ verticalId: selVertical === "none" ? null : selVertical, verticals: state.verticals, settings: state.settings })
    : null;
  const primaryLabel = selPlan?.primary ? selPlan.events.find((e) => e.key === selPlan.primary)?.label : null;
  const cardOrder = Array.isArray(state.settings?.kpiCards) ? state.settings.kpiCards : DEFAULT_KPI_CARDS;

  const builders = {
    spend: () =>
      card(
        "Спенд",
        formatMoney(cur.spend, c),
        "",
        makeDelta((s) => s.spend),
        yesterdayLine(formatMoney(cmp?.prev.spend, c)),
      ),
    conv: () =>
      card(
        primaryLabel || "Конверсии",
        hasConvEvent ? formatNumber(cur.conv) : "—",
        "",
        hasConvEvent ? makeDelta(convCount) : null,
        hasConvEvent && cmp ? yesterdayLine(formatNumber(convCount(cmp.prev))) : null,
      ),
    revenue: () =>
      card(
        "Доход",
        hasConvEvent ? formatMoney(cur.revenue, c) : "—",
        "",
        hasConvEvent ? makeDelta((s) => s.revenue) : null,
        hasConvEvent && cmp ? yesterdayLine(formatMoney(cmp.prev.revenue, c)) : null,
      ),
    profit: () =>
      card(
        "Профит",
        hasConvEvent ? formatMoney(cur.profit, c, { signed: true }) : "—",
        hasConvEvent ? (cur.profit >= 0 ? "tone-profit" : "tone-loss") : "tone-muted",
        null,
        hasConvEvent && cmp ? yesterdayLine(formatMoney(cmp.prev.profit, c, { signed: true })) : null,
        hasConvEvent && cur.spend > 0 ? (cur.profit >= 0 ? "kpi-card--up" : "kpi-card--down") : "",
      ),
    roi: () =>
      card(
        "ROI",
        hasConvEvent ? formatPct(cur.roi) : "—",
        hasConvEvent && cur.roi !== null ? (cur.roi >= 0 ? "tone-profit" : "tone-loss") : "tone-muted",
        null,
        hasConvEvent && cmp ? yesterdayLine(formatPct(cmp.prev.roi)) : null,
      ),
    cpa: () =>
      card(
        "CPA",
        hasConvEvent ? formatMoney(cur.cpa, c) : "—",
        "",
        hasConvEvent ? makeDelta(cpaOf, true) : null,
        hasConvEvent && cmp ? yesterdayLine(formatMoney(cpaOf(cmp.prev), c)) : null,
      ),
    forecast: () => {
      if (ctx.period !== "today") return null;
      // Without a report zone each account's day runs on its own clock, so shares are weighted by spend.
      const reportTz = state.settings?.reportTz || "";
      let spent = 0;
      let fullDay = 0;
      for (const a of accounts) {
        const usd = convertCurrency(Number(a.insights?.today?.spend || 0), a.currency, "USD", state.settings?.fxRates || {});
        if (!(usd > 0)) continue;
        spent += usd;
        fullDay += usd / Math.max(1 / 1440, dayElapsedShare(reportTz || a.timezone));
      }
      const share = fullDay > 0 ? spent / fullDay : 0;
      const forecastVal = share >= 1 / 24 ? cur.spend / share : null;
      if (forecastVal === null) return null;
      return stat("Прогноз спенда", formatMoney(forecastVal, c));
    },
    ctr: () => stat("CTR", cur.ctr !== null ? formatPct(cur.ctr, { signed: false, decimals: 2 }) : "—"),
    cpm: () => stat("CPM", formatMoney(cur.cpm, c)),
    cpc: () => stat("CPC", formatMoney(cur.cpc, c)),
    clicks: () => stat("Клики", formatNumber(cur.clicks)),
    impressions: () => stat("Показы", formatNumber(cur.impressions)),
    accounts: () =>
      stat(
        "Кабинеты",
        `${cur.accountCounts.active} акт · ${cur.accountCounts.issue} проб · ${cur.accountCounts.banned} бан`,
      ),
    limitUse: () =>
      stat(
        "Лимит загружен",
        cur.limitUsePct !== null ? formatPct(cur.limitUsePct, { signed: false, decimals: 0 }) : "—",
      ),
  };

  const main = [];
  const rest = [];
  // A selected type also lists its other events: count, cost per event and value.
  if (selPlan && !cur.missingCampaigns) {
    for (const ev of selPlan.events) {
      if (ev.key === selPlan.primary) continue; // already shown as the main conversion
      const e = cur.events?.[ev.key] || { count: 0, cost: null, value: 0 };
      const cost = e.cost !== null && e.cost !== undefined ? ` · ${formatMoney(e.cost, c)}` : "";
      const value = selPlan.revenueMode === "value" && selPlan.revenueEvent === ev.key ? ` · ценность ${formatMoney(e.value || 0, c)}` : "";
      rest.push(stat(ev.label, `${formatNumber(e.count || 0)}${cost}${value}`, makeDelta(eventCount(ev.key))));
    }
    const pe = cur.events?.[selPlan.primary];
    if (pe && selPlan.revenueMode === "value" && selPlan.revenueEvent === selPlan.primary && pe.value > 0) {
      rest.push(stat(`Ценность (${primaryLabel})`, formatMoney(pe.value, c)));
    }
  }
  for (const id of cardOrder) {
    const node = builders[id]?.();
    if (!node) continue;
    (node.classList.contains("kpi-stat") ? rest : main).push(node);
  }

  const note = cmp
    ? h(
        "span",
        {
          className: "kpi-note",
          title: "Сравнение с вчерашним днём до этого же часа. Данные берутся по часам, текущий час — пропорционально минутам.",
        },
        cmp.time ? `вчера = до ${cmp.time}` : "вчера = до этого же часа",
        cmp.skipped ? ` · без ${cmp.skipped} каб.: данные за вчера не загрузились` : "",
      )
    : null;

  mount(
    strip,
    main.length ? h("div", { className: "kpi-main" }, main) : null,
    rest.length || note ? h("div", { className: "kpi-rest" }, rest, note) : null,
  );
}

/** True while a field of the open view is being edited and would lose its text on a rebuild. */
function isEditingView() {
  const el = document.activeElement;
  return Boolean(
    el && !el.id && document.getElementById("view-root")?.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.type !== "checkbox",
  );
}

function renderActiveView() {
  const root = document.getElementById("view-root");
  if (!root || !ctx.state) return;
  ctx.viewIsStale = false;

  switch (ctx.activeView) {
    case "accounts":
      renderAccountsView(root, ctx);
      break;
    case "stats":
      renderStatsView(root, ctx);
      break;
    case "history":
      renderHistoryView(root, ctx);
      break;
    case "analytics":
      renderAnalyticsView(root, ctx);
      break;
    case "pixels":
      renderPixelsView(root, ctx);
      break;
    case "comments":
      renderCommentsView(root, ctx);
      break;
    case "alerts":
      renderAlertsView(root, ctx);
      break;
    case "settings":
      renderSettingsView(root, ctx);
      break;
    default:
      renderAccountsView(root, ctx);
  }
}

let summaryKey = [];
/** Type bar and totals: skipped when nothing they show has changed (switching tabs, editing). */
function renderSummary() {
  const key = [ctx.state, ctx.period, ctx.ui.vertical, TYPE_BAR_VIEWS.has(ctx.activeView), KPI_VIEWS.has(ctx.activeView)];
  if (key.every((v, i) => v === summaryKey[i])) return;
  summaryKey = key;
  renderTypeBar();
  renderKpiStrip();
}

function renderAll() {
  if (!ctx.state) return;
  renderChrome();
  renderTzSelect();
  renderSummary();
  renderActiveView();
}

/** New data from a refresh: the view waits if the user is typing in it. */
function renderData() {
  if (!isEditingView()) {
    renderAll();
    return;
  }
  renderChrome();
  renderTzSelect();
  renderSummary();
  ctx.viewIsStale = true;
}

function setupListeners() {
  document.getElementById("profile-select")?.addEventListener("change", async (e) => {
    const id = e.target.value;
    if (!id) return;
    await updateAppState((cur) => ({ ...cur, activeProfileId: id }), { updateBadge: true });
    await refresh(true);
    if (ctx.activeView === "pixels") await loadPixels(false);
  });

  document.getElementById("period-control")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-period]");
    if (!btn) return;
    setPeriod(btn.dataset.period);
  });

  document.getElementById("refresh-button")?.addEventListener("click", () => refresh(true));

  document.getElementById("open-tab-button")?.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("ui/app.html?view=tab") });
  });

  document.getElementById("settings-button")?.addEventListener("click", () => {
    setTab("settings");
  });

  document.getElementById("main-tabs")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-view]");
    if (!btn) return;
    setTab(btn.dataset.view);
  });

  document.getElementById("view-root")?.addEventListener("focusout", () => {
    // The delay lets a click on a button of the same view go through first.
    setTimeout(() => {
      if (ctx.viewIsStale && !isEditingView()) renderActiveView();
    }, 400);
  });

  // Keyboard shortcuts: / focus search, r refresh, 1..8 tabs
  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (isTyping) return;

    if (e.key === "/") {
      const searchEl =
        document.getElementById("accounts-search-input") ||
        document.getElementById("stats-search-input") ||
        document.getElementById("pixels-search-input");
      if (searchEl) {
        e.preventDefault();
        searchEl.focus();
        searchEl.select();
      }
    } else if (e.key === "r" || e.key === "R" || e.key === "к" || e.key === "К") {
      e.preventDefault();
      refresh(true);
    } else if (e.key >= "1" && e.key <= "8") {
      const target = VIEWS[Number(e.key) - 1];
      if (target) {
        e.preventDefault();
        setTab(target);
      }
    }
  });
}

async function init() {
  const shell = document.getElementById("app");
  setupListeners();

  try {
    ctx.state = await getState();
    applyTheme(ctx.state.settings?.theme);
    renderAll();

    // Auto-refresh on popup open if data is missing or older than 2 min and profile exists
    const active = getActiveProfile(ctx.state);
    const ageMs = Date.now() - Number(ctx.state.snapshot?.at || 0);
    if (active && !active.expired && (ctx.state.snapshot?.profileId !== active.id || ageMs > 2 * 60 * 1000)) {
      refresh(needsFullRefresh(ctx.state.snapshot, ctx.state.settings?.reportTz), { quiet: true });
    }
  } catch (err) {
    const root = document.getElementById("view-root");
    if (root) {
      mount(root, h("div", { className: "table-empty" }, `Ошибка загрузки данных: ${err?.message || err}`));
    }
  } finally {
    shell?.setAttribute("aria-busy", "false");
  }
}

init();
