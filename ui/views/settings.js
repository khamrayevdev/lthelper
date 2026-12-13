/**
 * Настройки (Profiles, Conversions, Categories, FX, Columns, Export/Import) view.
 */

import {
  DEFAULT_FX_RATES,
  DEFAULT_KPI_CARDS,
  VERTICAL_TEMPLATES,
  exportConfigJson,
  mergeImportedConfig,
  getActiveProfile,
} from "../../src/lib/store.js";
import { fetchFxRates } from "../../src/lib/fb.js";
import {
  KPI_CARD_DEFS,
  evaluateEntityMetrics,
  resolveVertical,
  resolvePayout,
  fxStatus,
  FALLBACK_FX_RATES,
  resolveEventPlan,
  EVENT_CATALOG,
  DEFAULT_VERTICAL_EVENTS,
} from "../../src/lib/metrics.js";
import { formatMoney, formatPct, formatDateTime, maskToken, toCsv, getStatusInfo } from "../../src/lib/format.js";
import { h, mount, copyToClipboard, downloadTextFile } from "../components/dom.js";

const revealedTokens = new Set();

export function renderSettingsView(root, ctx) {
  const state = ctx.state;
  const settings = state.settings || {};
  const activeProfile = getActiveProfile(state);

  const patchSettings = (patch, extraOpts = {}) =>
    ctx.updateAppState((cur) => ({ ...cur, settings: { ...cur.settings, ...patch } }), extraOpts);

  // 1. Profiles card
  const profilesCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Профили Facebook"),
    (state.profiles || []).length === 0
      ? h("div", { className: "tone-muted", style: { marginBottom: "8px" } }, "Нет добавленных профилей.")
      : state.profiles.map((p) => {
          const isActive = activeProfile?.id === p.id;
          const isRevealed = revealedTokens.has(p.id);
          return h(
            "div",
            { className: "list-item", style: { flexWrap: "wrap" } },
            h(
              "div",
              { style: { flex: "1 1 160px", minWidth: 0 } },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "6px" } },
                h("strong", null, p.name),
                isActive ? h("span", { className: "roi-pill roi-pill--pos" }, "Активный") : null,
                p.expired ? h("span", { className: "roi-pill roi-pill--neg" }, "Истёк") : null,
              ),
              h(
                "div",
                { className: "form-hint" },
                `${p.fbUserName || ""} · `,
                h("code", null, isRevealed ? p.token : maskToken(p.token)),
              ),
            ),
            h(
              "div",
              { style: { display: "flex", gap: "4px", flexWrap: "wrap" } },
              !isActive
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "btn btn--sm",
                      onClick: async () => {
                        await ctx.updateAppState((cur) => ({ ...cur, activeProfileId: p.id }), {
                          updateBadge: true,
                        });
                        ctx.refresh(true);
                      },
                    },
                    "Выбрать",
                  )
                : null,
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn--sm",
                  onClick: () => {
                    if (isRevealed) revealedTokens.delete(p.id);
                    else revealedTokens.add(p.id);
                    renderSettingsView(root, ctx);
                  },
                },
                isRevealed ? "Скрыть" : "Показать",
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn--sm",
                  onClick: () => copyToClipboard(p.token, () => ctx.showToast("Токен скопирован", "success", 1800)),
                },
                "Копия",
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn--sm",
                  onClick: () => {
                    const nextName = window.prompt("Новое название профиля:", p.name);
                    if (nextName && nextName.trim()) {
                      ctx.updateAppState((cur) => ({
                        ...cur,
                        profiles: cur.profiles.map((item) =>
                          item.id === p.id ? { ...item, name: nextName.trim() } : item,
                        ),
                      }));
                    }
                  },
                },
                "Имя",
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn--sm btn--danger",
                  onClick: () => {
                    ctx.updateAppState(
                      (cur) => {
                        const profiles = cur.profiles.filter((item) => item.id !== p.id);
                        const nextActive = cur.activeProfileId === p.id ? profiles[0]?.id || null : cur.activeProfileId;
                        return { ...cur, profiles, activeProfileId: nextActive };
                      },
                      { updateBadge: true },
                    );
                  },
                },
                "✕",
              ),
            ),
          );
        }),
    h(
      "div",
      { style: { display: "flex", gap: "8px", marginTop: "6px" } },
      h(
        "button",
        {
          type: "button",
          className: "btn btn--primary",
          disabled: ctx.isRefreshing,
          onClick: () => ctx.grabToken(),
        },
        "Перехватить токен",
      ),
      h("button", { type: "button", className: "btn", onClick: () => ctx.openManualTokenModal() }, "Вставить вручную"),
    ),
  );

  // 2. Conversions & Payouts card
  // Standard pixel events are always offered (with plain names); events actually seen in the
  // loaded accounts/campaigns are listed separately, so the list is never empty.
  const KNOWN_EVENTS = [
    ["offsite_conversion.fb_pixel_lead", "Лид (Lead)"],
    ["offsite_conversion.fb_pixel_purchase", "Покупка / депозит (Purchase)"],
    ["offsite_conversion.fb_pixel_complete_registration", "Регистрация (CompleteRegistration)"],
    ["offsite_conversion.fb_pixel_initiate_checkout", "Начало оформления (InitiateCheckout)"],
    ["offsite_conversion.fb_pixel_add_to_cart", "Добавление в корзину (AddToCart)"],
    ["offsite_conversion.fb_pixel_view_content", "Просмотр контента (ViewContent)"],
    ["offsite_conversion.fb_pixel_custom", "Свои события пикселя (custom)"],
    ["mobile_app_install", "Установка приложения (App install)"],
    ["lead", "Лид — все источники (lead)"],
    ["purchase", "Покупка — все источники (purchase)"],
  ];
  const knownLabel = new Map(KNOWN_EVENTS);
  const seen = new Map();
  for (const ev of state.snapshot?.discoveredEvents || []) seen.set(ev.actionType, true);
  for (const rows of Object.values(state.snapshot?.campaigns || {})) {
    for (const row of Array.isArray(rows) ? rows : []) {
      for (const a of Array.isArray(row?.actions) ? row.actions : []) if (a?.action_type) seen.set(a.action_type, true);
    }
  }
  const isConversionLike = (t) =>
    t.startsWith("offsite_conversion.") || ["lead", "purchase", "complete_registration", "mobile_app_install"].includes(t);
  const discoveredOther = [...seen.keys()].filter((t) => !knownLabel.has(t) && isConversionLike(t)).sort();
  const labelFor = (t) => {
    if (knownLabel.has(t)) return knownLabel.get(t);
    const m = t.match(/^offsite_conversion\.custom\.(\d+)$/);
    return m ? `Пользовательская конверсия #${m[1]}` : t;
  };
  const allValues = new Set([...KNOWN_EVENTS.map(([v]) => v), ...discoveredOther]);

  const eventSelect = h(
    "select",
    {
      className: "select",
      style: { maxWidth: "260px", width: "100%" },
      onChange: (e) => patchSettings({ conversionEvent: e.target.value }, { updateBadge: true }),
    },
    h("option", { value: "", selected: !settings.conversionEvent }, "— Выберите событие —"),
    h(
      "optgroup",
      { label: "Стандартные события пикселя" },
      ...KNOWN_EVENTS.map(([value, label]) =>
        h("option", { value, selected: settings.conversionEvent === value }, `${label}${seen.has(value) ? " ✓" : ""}`),
      ),
    ),
    discoveredOther.length
      ? h(
          "optgroup",
          { label: "Найдено в ваших кабинетах" },
          ...discoveredOther.map((value) =>
            h("option", { value, selected: settings.conversionEvent === value }, `${labelFor(value)} ✓`),
          ),
        )
      : null,
    settings.conversionEvent && !allValues.has(settings.conversionEvent)
      ? h("option", { value: settings.conversionEvent, selected: true }, `${settings.conversionEvent} (вручную)`)
      : null,
  );

  const customEventInput = h("input", {
    type: "text",
    className: "input",
    style: { width: "100%", maxWidth: "210px", minWidth: 0 },
    placeholder: "напр. offsite_conversion.custom.123",
    value: settings.conversionEvent || "",
    onChange: (e) => patchSettings({ conversionEvent: e.target.value.trim() }, { updateBadge: true }),
  });

  const revModeSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => patchSettings({ revenueMode: e.target.value }, { updateBadge: true }),
    },
    h("option", { value: "payout", selected: settings.revenueMode === "payout" }, "Конверсии × выплата"),
    h("option", { value: "value", selected: settings.revenueMode === "value" }, "Ценность пикселя (action_values)"),
  );

  const defaultPayoutInput = h("input", {
    type: "number",
    step: "0.01",
    className: "input",
    style: { width: "90px" },
    value: settings.defaultPayout ?? 0,
    onChange: (e) => patchSettings({ defaultPayout: Number(e.target.value) || 0 }, { updateBadge: true }),
  });

  const convCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Конверсии и доход"),
    h(
      "ol",
      { className: "conv-steps" },
      h("li", null, "Выберите, что считать конверсией — то событие, за которое вам платят (обычно «Лид» или «Покупка / депозит»). ✓ — событие уже есть в ваших данных."),
      h("li", null, "«Конверсии × выплата» — если платят фиксированную сумму за конверсию (CPA). «Ценность пикселя» — только если пиксель сам передаёт сумму (value)."),
      h("li", null, "Впишите выплату за одну конверсию в $. Если выплаты разные, добавьте свои типы в карточке «Типы»."),
      h("li", null, "У каждого типа могут быть свои события и расчёт дохода («Типы» → «События и доход»). Эти настройки — для кампаний без типа."),
    ),
    h("div", { className: "form-row" }, h("label", null, "Событие пикселя"), eventSelect),
    h("div", { className: "form-row" }, h("label", null, "Расчёт дохода"), revModeSelect),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Выплата за конверсию ($)"),
      defaultPayoutInput,
    ),
    settings.revenueMode === "value"
      ? h("div", { className: "form-hint tone-warn" }, "Сейчас доход берётся из ценности пикселя — выплата не используется.")
      : null,
    h("div", { className: "form-hint" }, "Приоритет выплаты: Кампания → Тип → Кабинет → Категория → По умолчанию."),
    h(
      "details",
      { className: "conv-advanced" },
      h("summary", null, "Дополнительно: свой action_type"),
      h("div", { className: "form-row" }, h("label", null, "action_type вручную"), customEventInput),
    ),
  );

  // 2b. Verticals (Типы) CRUD card
  const parseKeywords = (raw) =>
    String(raw || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const newVertColor = h("input", {
    type: "color",
    value: "#06B6D4",
    style: { width: "30px", height: "28px", border: 0, background: "transparent", cursor: "pointer" },
  });
  const newVertName = h("input", {
    type: "text",
    className: "input",
    placeholder: "Название (напр. GAMBLING)",
    style: { flex: "1 1 100px", minWidth: 0 },
  });
  const newVertKw = h("input", {
    type: "text",
    className: "input",
    placeholder: "Ключевые слова через запятую",
    style: { flex: "1 1 120px", minWidth: 0 },
  });
  const addVertBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      onClick: () => {
        const name = newVertName.value.trim();
        if (!name) return;
        const keywords = parseKeywords(newVertKw.value);
        const slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "");
        const existingIds = new Set((state.verticals || []).map((x) => x.id));
        let id = slug || `vert_${Date.now().toString(36)}`;
        if (existingIds.has(id)) id = `${id}_${Date.now().toString(36).slice(-4)}`;
        ctx.updateAppState((cur) => ({
          ...cur,
          verticals: [...(cur.verticals || []), { id, name, color: newVertColor.value, keywords }],
        }));
      },
    },
    "Добавить",
  );

  // Ready-made types: one click adds the name, keywords and events; everything stays editable.
  const templates = VERTICAL_TEMPLATES.filter((t) => !(state.verticals || []).some((v) => v.id === t.id));
  const templateRow = templates.length
    ? h(
        "div",
        { className: "type-templates" },
        h("span", null, "Готовые шаблоны:"),
        templates.map((t) =>
          h(
            "button",
            {
              type: "button",
              className: "btn btn--sm",
              title: `Ключевые слова: ${t.keywords.join(", ")}. Всё можно изменить`,
              onClick: () =>
                ctx.updateAppState(
                  (cur) =>
                    cur.verticals.some((v) => v.id === t.id)
                      ? cur
                      : { ...cur, verticals: [...cur.verticals, { ...t, keywords: [...t.keywords] }] },
                  { updateBadge: true },
                ),
            },
            h("span", { className: "cat-dot", style: { backgroundColor: t.color } }),
            ` ${t.name}`,
          ),
        ),
      )
    : null;

  // Per-type events: what is counted, which event is «Конверсии», and how revenue is computed.
  const vertEventCfg = (v) => {
    const base = Array.isArray(v.events) ? v : DEFAULT_VERTICAL_EVENTS[v.id];
    return {
      events: (base?.events || []).map((e) => ({ ...e })),
      primary: base?.primary || null,
      revenue: { mode: base?.revenue?.mode === "value" ? "value" : "payout", event: base?.revenue?.event || null },
    };
  };
  const saveVertEvents = (vId, cfg) =>
    ctx.updateAppState(
      (cur) => ({
        ...cur,
        verticals: cur.verticals.map((x) =>
          x.id === vId ? { ...x, events: cfg.events, primary: cfg.primary, revenue: cfg.revenue } : x,
        ),
      }),
      { updateBadge: true },
    );
  const eventOptions = (selected) => [
    ...Object.entries(EVENT_CATALOG).map(([key, def]) =>
      h("option", { value: key, selected: key === selected }, def.label),
    ),
    h("option", { value: "custom:", selected: String(selected || "").startsWith("custom:") }, "Свой action_type…"),
  ];

  const buildEventsEditor = (v) => {
    const cfg = vertEventCfg(v);
    const labelOf = (key) => cfg.events.find((e) => e.key === key)?.label || "—";
    const rows = cfg.events.map((ev, i) => {
      const isCustom = ev.key.startsWith("custom:");
      return h(
        "div",
        { className: "vev-row" },
        h(
          "label",
          { className: "vev-primary", title: "Считать это событие «Конверсией» (CPA, ROI-конверсии)" },
          h("input", {
            type: "radio",
            name: `vev-primary-${v.id}`,
            checked: cfg.primary === ev.key,
            onChange: () => saveVertEvents(v.id, { ...cfg, primary: ev.key }),
          }),
        ),
        h("input", {
          type: "text",
          className: "input",
          value: ev.label || "",
          placeholder: "Название",
          style: { flex: "1 1 90px", minWidth: 0 },
          onChange: (e) => {
            const events = cfg.events.map((x, j) => (j === i ? { ...x, label: e.target.value.trim() } : x));
            saveVertEvents(v.id, { ...cfg, events });
          },
        }),
        h(
          "select",
          {
            className: "select",
            style: { flex: "1 1 120px", minWidth: 0 },
            onChange: (e) => {
              const oldKey = ev.key;
              let key = e.target.value;
              if (key === "custom:") {
                const raw = prompt("action_type (напр. offsite_conversion.custom.123456):", isCustom ? ev.key.slice(7) : "");
                if (!raw || !raw.trim()) return renderSettingsView(root, ctx);
                key = `custom:${raw.trim()}`;
              }
              if (cfg.events.some((x, j) => j !== i && x.key === key)) {
                ctx.showToast("Это событие уже добавлено", "warn");
                return renderSettingsView(root, ctx);
              }
              const events = cfg.events.map((x, j) => (j === i ? { ...x, key } : x));
              saveVertEvents(v.id, {
                events,
                primary: cfg.primary === oldKey ? key : cfg.primary,
                revenue: { ...cfg.revenue, event: cfg.revenue.event === oldKey ? key : cfg.revenue.event },
              });
            },
          },
          eventOptions(ev.key),
        ),
        isCustom ? h("code", { className: "vev-custom", title: ev.key.slice(7) }, ev.key.slice(7)) : null,
        h(
          "button",
          {
            type: "button",
            className: "btn btn--sm",
            title: "Убрать событие",
            onClick: () => {
              const events = cfg.events.filter((_, j) => j !== i);
              saveVertEvents(v.id, {
                events,
                primary: cfg.primary === ev.key ? events[0]?.key || null : cfg.primary,
                revenue: { ...cfg.revenue, event: cfg.revenue.event === ev.key ? events[0]?.key || null : cfg.revenue.event },
              });
            },
          },
          "✕",
        ),
      );
    });

    const unused = Object.keys(EVENT_CATALOG).find((k) => !cfg.events.some((e) => e.key === k));
    const addBtn = h(
      "button",
      {
        type: "button",
        className: "btn btn--sm",
        disabled: !unused,
        onClick: () =>
          saveVertEvents(v.id, {
            ...cfg,
            events: [...cfg.events, { key: unused, label: EVENT_CATALOG[unused].label }],
            primary: cfg.primary || unused,
            revenue: { ...cfg.revenue, event: cfg.revenue.event || unused },
          }),
      },
      "+ Событие",
    );

    const revMode = h(
      "select",
      {
        className: "select",
        style: { flex: "1 1 140px", minWidth: 0 },
        onChange: (e) => saveVertEvents(v.id, { ...cfg, revenue: { ...cfg.revenue, mode: e.target.value } }),
      },
      h("option", { value: "value", selected: cfg.revenue.mode === "value" }, "Ценность (value) события"),
      h("option", { value: "payout", selected: cfg.revenue.mode === "payout" }, "Кол-во × выплата"),
    );
    const revEvent = h(
      "select",
      {
        className: "select",
        style: { flex: "1 1 110px", minWidth: 0 },
        onChange: (e) => saveVertEvents(v.id, { ...cfg, revenue: { ...cfg.revenue, event: e.target.value } }),
      },
      cfg.events.map((ev) => h("option", { value: ev.key, selected: cfg.revenue.event === ev.key }, ev.label || ev.key)),
    );

    const summary = cfg.events.length
      ? `Конверсия: ${labelOf(cfg.primary)} · Доход: ${
          cfg.revenue.mode === "value" ? `ценность «${labelOf(cfg.revenue.event)}»` : `«${labelOf(cfg.revenue.event)}» × выплата`
        }`
      : "События не заданы — используется общее событие из «Конверсии и доход»";

    return h(
      "details",
      { className: "vev", open: ctx.ui?.openVertEvents === v.id, onToggle: (e) => {
        if (!ctx.ui) ctx.ui = {};
        if (e.target.open) ctx.ui.openVertEvents = v.id;
        else if (ctx.ui.openVertEvents === v.id) ctx.ui.openVertEvents = null;
      } },
      h("summary", null, h("span", { className: "vev-title" }, "События и доход"), h("span", { className: "vev-summary" }, summary)),
      h("div", { className: "vev-hint" }, "◉ — событие, которое считается «Конверсией». Для каждого события показываются количество и цена за штуку."),
      ...rows,
      h("div", { className: "vev-actions" }, addBtn),
      cfg.events.length
        ? h("div", { className: "vev-row vev-revenue" }, h("span", { className: "vev-label" }, "Доход"), revMode, revEvent)
        : null,
      cfg.revenue.mode === "payout" && cfg.events.length
        ? h("div", { className: "vev-hint" }, "Выплата за штуку — в поле «$» выше (или в «Выплата за конверсию» по умолчанию).")
        : null,
    );
  };

  const verticalsCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Типы (вертикали)"),
    state.verticals?.length
      ? null
      : h(
          "div",
          { className: "form-hint" },
          "Типов пока нет. Добавьте свой, и над таблицами появится фильтр с цифрами по каждому типу.",
        ),
    ...(state.verticals || []).map((v) => {
      const nameInput = h("input", {
        type: "text",
        className: "input",
        style: { width: "86px", minWidth: 0 },
        value: v.name,
        title: "Название типа",
        onChange: (e) => {
          const val = e.target.value.trim();
          if (!val) return;
          ctx.updateAppState((cur) => ({
            ...cur,
            verticals: cur.verticals.map((x) => (x.id === v.id ? { ...x, name: val } : x)),
          }));
        },
      });
      const kwInput = h("input", {
        type: "text",
        className: "input",
        style: { flex: "1 1 90px", minWidth: 0 },
        placeholder: "Ключевые слова",
        title: "Ключевые слова через запятую",
        value: (v.keywords || []).join(", "),
        onChange: (e) => {
          const kws = parseKeywords(e.target.value);
          ctx.updateAppState((cur) => ({
            ...cur,
            verticals: cur.verticals.map((x) => (x.id === v.id ? { ...x, keywords: kws } : x)),
          }));
        },
      });
      const vertPayout = h("input", {
        type: "number",
        step: "0.01",
        className: "input",
        style: { width: "68px" },
        placeholder: "$",
        title: "Выплата по типу (USD)",
        value: state.payouts?.byVertical?.[v.id] ?? "",
        onChange: (e) => {
          const raw = e.target.value.trim();
          ctx.updateAppState(
            (cur) => {
              const byVertical = { ...(cur.payouts?.byVertical || {}) };
              if (raw === "") delete byVertical[v.id];
              else {
                const num = Number(raw);
                if (Number.isFinite(num)) byVertical[v.id] = num;
              }
              return { ...cur, payouts: { ...cur.payouts, byVertical } };
            },
            { updateBadge: true },
          );
        },
      });

      return h(
        "div",
        { className: "list-item", style: { flexWrap: "wrap", gap: "6px" } },
        h("input", {
          type: "color",
          value: v.color || "#8B5CF6",
          style: { width: "24px", height: "24px", border: 0, background: "transparent", cursor: "pointer" },
          onChange: (e) =>
            ctx.updateAppState((cur) => ({
              ...cur,
              verticals: cur.verticals.map((x) => (x.id === v.id ? { ...x, color: e.target.value } : x)),
            })),
        }),
        nameInput,
        kwInput,
        vertPayout,
        h(
          "button",
          {
            type: "button",
            className: "btn btn--sm btn--danger",
            title: "Удалить тип",
            onClick: () => {
              if (ctx.ui?.vertical === v.id) ctx.ui.vertical = "all";
              ctx.updateAppState(
                (cur) => {
                  const accountVertical = { ...(cur.accountVertical || {}) };
                  for (const [accId, vid] of Object.entries(accountVertical)) {
                    if (vid === v.id) delete accountVertical[accId];
                  }
                  const campaignVertical = { ...(cur.campaignVertical || {}) };
                  for (const [cmpId, vid] of Object.entries(campaignVertical)) {
                    if (vid === v.id) delete campaignVertical[cmpId];
                  }
                  const byVertical = { ...(cur.payouts?.byVertical || {}) };
                  delete byVertical[v.id];
                  return {
                    ...cur,
                    verticals: cur.verticals.filter((x) => x.id !== v.id),
                    accountVertical,
                    campaignVertical,
                    payouts: { ...cur.payouts, byVertical },
                  };
                },
                { updateBadge: true },
              );
            },
          },
          "✕",
        ),
        buildEventsEditor(v),
      );
    }),
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "6px" } },
      newVertColor,
      newVertName,
      newVertKw,
      addVertBtn,
    ),
    templateRow,
    h(
      "div",
      { className: "form-hint" },
      "Тип определяется по кампании → ключевому слову в названии (без учёта регистра) → типу кабинета.",
    ),
  );

  // 3. Categories CRUD card
  const newCatName = h("input", {
    type: "text",
    className: "input",
    placeholder: "Новая категория",
    style: { flex: 1 },
  });
  const newCatColor = h("input", {
    type: "color",
    value: "#10B981",
    style: { width: "34px", height: "28px", border: 0, background: "transparent", cursor: "pointer" },
  });
  const addCatBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      onClick: () => {
        const name = newCatName.value.trim();
        if (!name) return;
        const id = `cat_${Date.now().toString(36)}`;
        ctx.updateAppState((cur) => ({
          ...cur,
          categories: [...(cur.categories || []), { id, name, color: newCatColor.value }],
        }));
      },
    },
    "Добавить",
  );

  const categoriesCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Категории и выплаты по категориям"),
    ...(state.categories || []).map((c) => {
      const catPayout = h("input", {
        type: "number",
        step: "0.01",
        className: "input",
        style: { width: "78px" },
        placeholder: "$",
        value: state.payouts?.byCategory?.[c.id] ?? "",
        onChange: (e) => {
          const raw = e.target.value.trim();
          ctx.updateAppState(
            (cur) => {
              const byCategory = { ...(cur.payouts?.byCategory || {}) };
              if (raw === "") delete byCategory[c.id];
              else {
                const v = Number(raw);
                if (Number.isFinite(v)) byCategory[c.id] = v;
              }
              return { ...cur, payouts: { ...cur.payouts, byCategory } };
            },
            { updateBadge: true },
          );
        },
      });
      return h(
        "div",
        { className: "list-item" },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "6px", flex: 1 } },
          h("input", {
            type: "color",
            value: c.color || "#10B981",
            style: { width: "24px", height: "24px", border: 0, background: "transparent" },
            onChange: (e) =>
              ctx.updateAppState((cur) => ({
                ...cur,
                categories: cur.categories.map((x) => (x.id === c.id ? { ...x, color: e.target.value } : x)),
              })),
          }),
          h("span", null, c.name),
        ),
        catPayout,
        h(
          "button",
          {
            type: "button",
            className: "btn btn--sm btn--danger",
            onClick: () =>
              ctx.updateAppState((cur) => {
                const accountCategory = { ...(cur.accountCategory || {}) };
                for (const [accId, cid] of Object.entries(accountCategory)) {
                  if (cid === c.id) delete accountCategory[accId];
                }
                const byCategory = { ...(cur.payouts?.byCategory || {}) };
                delete byCategory[c.id];
                return {
                  ...cur,
                  categories: cur.categories.filter((x) => x.id !== c.id),
                  accountCategory,
                  payouts: { ...cur.payouts, byCategory },
                };
              }),
          },
          "✕",
        ),
      );
    }),
    h("div", { style: { display: "flex", gap: "6px", marginTop: "6px" } }, newCatColor, newCatName, addCatBtn),
  );

  // 4. Currency & FX card
  const dispCurSelect = h(
    "select",
    {
      className: "select",
      onChange: (e) => patchSettings({ displayCurrency: e.target.value }, { updateBadge: true }),
    },
    ["USD", "EUR", "GBP", "UAH", "RUB", "KZT", "UZS", "TRY", "PLN", ""].map((curCode) =>
      h(
        "option",
        { value: curCode, selected: (settings.displayCurrency ?? "USD") === curCode },
        curCode || "Валюта кабинета",
      ),
    ),
  );

  const refreshFxBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--sm",
      onClick: async () => {
        refreshFxBtn.disabled = true;
        try {
          const granted = await chrome.permissions.request({
            origins: ["https://open.er-api.com/*"],
          });
          if (!granted) {
            ctx.showToast("Нужно разрешение для open.er-api.com", "warn");
            return;
          }
          const res = await fetchFxRates();
          await patchSettings(
            { fxRates: { ...settings.fxRates, ...res.rates }, fxUpdatedAt: res.updatedAt },
            { updateBadge: true },
          );
          ctx.showToast("Курсы валют обновлены", "success", 2000);
        } catch (err) {
          ctx.showToast(err?.message || "Не удалось загрузить курсы", "danger");
        } finally {
          refreshFxBtn.disabled = false;
        }
      },
    },
    "Обновить курсы",
  );

  // Base list + every currency the loaded ad accounts actually use (e.g. VND, IDR).
  const accountCurrencies = (state.snapshot?.accounts || [])
    .map((a) => String(a.currency || "").toUpperCase())
    .filter((c) => c && c !== "USD");
  const fxKeys = [...new Set([...accountCurrencies, "EUR", "UAH", "RUB", "KZT", "UZS", "GBP", "TRY", "PLN"])];
  const fxCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Валюта и курсы (к 1 USD)"),
    h("div", { className: "form-row" }, h("label", null, "Валюта отображения"), dispCurSelect),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Автообновление курсов (open.er-api.com)"),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "8px" } },
        h("input", {
          type: "checkbox",
          checked: Boolean(settings.fxAuto),
          onChange: async (e) => {
            if (e.target.checked) {
              await chrome.permissions.request({ origins: ["https://open.er-api.com/*"] });
            }
            patchSettings({ fxAuto: e.target.checked });
          },
        }),
        refreshFxBtn,
      ),
    ),
    settings.fxUpdatedAt
      ? h("div", { className: "form-hint" }, `Обновлено: ${formatDateTime(settings.fxUpdatedAt)}`)
      : null,
    h(
      "div",
      { className: "fx-grid" },
      fxKeys.map((code) =>
        h(
          "label",
          { style: { display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px" } },
          h(
            "span",
            { className: "tone-muted" },
            code,
            fxStatus(code, settings.fxRates).source === "approx"
              ? h("span", { className: "tone-warn", title: "Примерный встроенный курс — впишите точный или включите автокурсы" }, " ≈")
              : null
          ),
          h("input", {
            type: "number",
            step: "0.01",
            className: "input",
            value: settings.fxRates?.[code] ?? DEFAULT_FX_RATES[code] ?? FALLBACK_FX_RATES[code] ?? "",
            onChange: (e) => {
              const val = Number(e.target.value);
              if (!Number.isFinite(val) || val <= 0) return;
              patchSettings({ fxRates: { ...settings.fxRates, [code]: val } }, { updateBadge: true });
            },
          }),
        ),
      ),
    ),
  );

  // 5. Display & Refresh card
  const columnLabels = [
    ["category", "Категория"],
    ["spend", "Спенд"],
    ["limit", "Лимит/д"],
    ["balance", "Баланс"],
    ["conv", "Конверсии"],
    ["revenue", "Доход"],
    ["profit", "Профит"],
    ["roi", "ROI"],
    ["cpa", "CPA"],
  ];

  const displayCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Интерфейс и автообновление"),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Интервал фона (мин)"),
      h(
        "select",
        {
          className: "select",
          onChange: (e) => patchSettings({ refreshMin: Number(e.target.value) }, { syncAlarms: true }),
        },
        [0, 5, 10, 15, 30, 60].map((m) =>
          h(
            "option",
            { value: String(m), selected: Number(settings.refreshMin ?? 15) === m },
            m === 0 ? "Выкл" : `${m} мин`,
          ),
        ),
      ),
    ),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Тема оформления"),
      h(
        "select",
        {
          className: "select",
          onChange: (e) => patchSettings({ theme: e.target.value }),
        },
        h("option", { value: "dark", selected: settings.theme !== "light" }, "Тёмная"),
        h("option", { value: "light", selected: settings.theme === "light" }, "Светлая"),
      ),
    ),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Скрывать закрытые и забаненные кабинеты"),
      h("input", {
        type: "checkbox",
        checked: Boolean(settings.hideClosed),
        onChange: (e) => patchSettings({ hideClosed: e.target.checked }),
      }),
    ),
    h("div", { className: "form-hint", style: { marginBottom: "6px" } }, "Видимые колонки таблицы «Кабинеты»:"),
    h(
      "div",
      { className: "columns-grid" },
      columnLabels.map(([key, label]) =>
        h(
          "label",
          { className: "check-label" },
          h("input", {
            type: "checkbox",
            checked: settings.columns?.[key] !== false,
            onChange: (e) =>
              patchSettings({
                columns: { ...settings.columns, [key]: e.target.checked },
              }),
          }),
          label,
        ),
      ),
    ),
  );

  // 5b. KPI cards configuration card
  const enabledCards = Array.isArray(settings.kpiCards) ? settings.kpiCards : DEFAULT_KPI_CARDS;
  const enabledSet = new Set(enabledCards);
  const kpiLabelMap = new Map(KPI_CARD_DEFS.map((d) => [d.id, d.label]));
  const orderedAllKpiIds = [
    ...enabledCards.filter((id) => kpiLabelMap.has(id)),
    ...KPI_CARD_DEFS.map((d) => d.id).filter((id) => !enabledSet.has(id)),
  ];

  const moveKpiCard = (id, dir) => {
    const idx = orderedAllKpiIds.indexOf(id);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= orderedAllKpiIds.length) return;
    const swapped = [...orderedAllKpiIds];
    [swapped[idx], swapped[nextIdx]] = [swapped[nextIdx], swapped[idx]];
    const nextEnabled = swapped.filter((cardId) => enabledSet.has(cardId));
    patchSettings({ kpiCards: nextEnabled });
  };

  const kpiCardConfig = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Карточки KPI"),
    orderedAllKpiIds.map((id, idx) =>
      h(
        "div",
        { className: "kpi-config-row" },
        h(
          "label",
          { className: "check-label", style: { flex: 1 } },
          h("input", {
            type: "checkbox",
            checked: enabledSet.has(id),
            onChange: (e) => {
              const nextSet = new Set(enabledSet);
              if (e.target.checked) nextSet.add(id);
              else nextSet.delete(id);
              const nextEnabled = orderedAllKpiIds.filter((cardId) => nextSet.has(cardId));
              patchSettings({ kpiCards: nextEnabled });
            },
          }),
          kpiLabelMap.get(id) || id,
        ),
        h(
          "div",
          { style: { display: "flex", gap: "4px" } },
          h(
            "button",
            {
              type: "button",
              className: "btn btn--sm",
              disabled: idx === 0,
              title: "Выше",
              onClick: () => moveKpiCard(id, -1),
            },
            "↑",
          ),
          h(
            "button",
            {
              type: "button",
              className: "btn btn--sm",
              disabled: idx === orderedAllKpiIds.length - 1,
              title: "Ниже",
              onClick: () => moveKpiCard(id, 1),
            },
            "↓",
          ),
        ),
      ),
    ),
  );

  // 6. Export / Import card
  let includeTokensOnExport = false;
  const fileInput = h("input", {
    type: "file",
    accept: "application/json",
    style: { display: "none" },
    onChange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        await ctx.updateAppState((cur) => mergeImportedConfig(cur, text), {
          syncAlarms: true,
          updateBadge: true,
        });
        ctx.showToast("Настройки импортированы", "success");
      } catch (err) {
        ctx.showToast(err?.message || "Ошибка импорта файла", "danger");
      } finally {
        fileInput.value = "";
      }
    },
  });

  const exportAccountsCsv = () => {
    const accounts =
      activeProfile && state.snapshot?.profileId === activeProfile.id ? state.snapshot?.accounts || [] : [];
    if (accounts.length === 0) {
      ctx.showToast("Нет данных кабинетов для экспорта", "warn");
      return;
    }
    const categoriesMap = new Map((state.categories || []).map((c) => [c.id, c.name]));
    const rows = accounts.map((acc) => {
      const catId = state.accountCategory?.[acc.id] || "";
      const payoutUsd = resolvePayout({
        accountId: acc.id,
        categoryId: catId,
        payouts: state.payouts,
        defaultPayout: settings.defaultPayout,
      });
      const m = evaluateEntityMetrics({
        insight: acc.insights?.[ctx.period],
        accountCurrency: acc.currency,
        displayCurrency: settings.displayCurrency,
        fxRates: settings.fxRates,
        payoutUsd,
        plan: resolveEventPlan({ verticalId: state.accountVertical?.[acc.id], verticals: state.verticals, settings }),
      });
      return [
        acc.name,
        acc.id,
        getStatusInfo(acc.status).label,
        categoriesMap.get(catId) || "",
        acc.businessName || "",
        m.currency,
        m.spend.toFixed(2),
        acc.adtrustDsl === -1 ? "Unlimited" : (acc.adtrustDsl ?? ""),
        acc.balance.toFixed(2),
        m.conv,
        m.revenue.toFixed(2),
        m.profit.toFixed(2),
        m.roi !== null ? formatPct(m.roi, { signed: false }) : "",
        m.cpa !== null ? m.cpa.toFixed(2) : "",
      ];
    });
    const csv = toCsv(
      [
        "Название",
        "ID",
        "Статус",
        "Категория",
        "BM",
        "Валюта",
        "Спенд",
        "Лимит/д",
        "Баланс",
        "Конв.",
        "Доход",
        "Профит",
        "ROI",
        "CPA",
      ],
      rows,
    );
    downloadTextFile(`lthelper-accounts-${ctx.period}.csv`, csv, "text/csv;charset=utf-8");
    ctx.showToast("CSV кабинетов скачан", "success", 2000);
  };

  const exportCampaignsCsv = () => {
    const cacheKey = activeProfile ? `${activeProfile.id}:${ctx.period}` : "";
    const cached = ctx.campaignCache?.[cacheKey];
    if (!cached?.rows?.length) {
      ctx.showToast("Сначала загрузите кампании во вкладке «Статистика»", "warn");
      return;
    }
    const rows = cached.rows.map((c) => {
      const acc = c.account;
      const catId = state.accountCategory?.[acc.id] || "";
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
        displayCurrency: settings.displayCurrency,
        fxRates: settings.fxRates,
        payoutUsd,
        plan: resolveEventPlan({ verticalId: vId, verticals: state.verticals, settings }),
      });
      return [
        c.campaignName,
        c.campaignId,
        acc.name,
        m.currency,
        m.spend.toFixed(2),
        c.impressions,
        c.clicks,
        m.conv,
        payoutUsd.toFixed(2),
        m.revenue.toFixed(2),
        m.profit.toFixed(2),
        m.roi !== null ? m.roi.toFixed(1) : "",
        m.cpa !== null ? m.cpa.toFixed(2) : "",
      ];
    });
    const csv = toCsv(
      [
        "Кампания",
        "ID",
        "Кабинет",
        "Валюта",
        "Спенд",
        "Показы",
        "Клики",
        "Конв.",
        "Выплата USD",
        "Доход",
        "Профит",
        "ROI %",
        "CPA",
      ],
      rows,
    );
    downloadTextFile(`lthelper-campaigns-${ctx.period}.csv`, csv, "text/csv;charset=utf-8");
    ctx.showToast("CSV кампаний скачан", "success", 2000);
  };

  const exportCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Экспорт и резервная копия"),
    h(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "10px" } },
      h("button", { type: "button", className: "btn", onClick: exportAccountsCsv }, "CSV: Кабинеты"),
      h("button", { type: "button", className: "btn", onClick: exportCampaignsCsv }, "CSV: Кампании"),
      h(
        "button",
        {
          type: "button",
          className: "btn",
          onClick: () => {
            const json = exportConfigJson(state, includeTokensOnExport);
            downloadTextFile("lthelper-settings.json", json, "application/json;charset=utf-8");
            ctx.showToast("Настройки экспортированы", "success", 2000);
          },
        },
        "Экспорт JSON",
      ),
      h("button", { type: "button", className: "btn", onClick: () => fileInput.click() }, "Импорт JSON"),
      fileInput,
    ),
    h(
      "label",
      { className: "check-label" },
      h("input", {
        type: "checkbox",
        onChange: (e) => {
          includeTokensOnExport = e.target.checked;
        },
      }),
      "Включить токены профилей и CAPI в JSON-бэкап",
    ),
  );

  mount(
    root,
    h(
      "div",
      { className: "settings-grid" },
      profilesCard,
      convCard,
      verticalsCard,
      categoriesCard,
      fxCard,
      displayCard,
      kpiCardConfig,
      exportCard,
    ),
  );
}
