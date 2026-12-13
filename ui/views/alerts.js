/**
 * Алерты (Alerts settings, Telegram test & guide, alert log) view.
 */

import { formatDateTime } from "../../src/lib/format.js";
import { h, mount } from "../components/dom.js";

function toggleRow(label, checked, onChange) {
  return h(
    "div",
    { className: "form-row" },
    h("label", null, label),
    h("input", {
      type: "checkbox",
      checked: Boolean(checked),
      onChange: (e) => onChange(e.target.checked),
    }),
  );
}

export function renderAlertsView(root, ctx) {
  const state = ctx.state;
  const alerts = state.alerts || {};
  const tg = alerts.telegram || {};
  const daily = alerts.dailyReport || {};
  const pixelSilent = alerts.pixelSilent || { on: true, hours: 3 };
  const burn = alerts.burn || { on: true, spend: 20 };

  const patchAlerts = (patch) =>
    ctx.updateAppState((cur) => ({
      ...cur,
      alerts: { ...cur.alerts, ...patch },
    }));

  // Rules card
  const limitPctInput = h("input", {
    type: "number",
    min: "0",
    max: "100",
    className: "input",
    style: { width: "76px" },
    value: alerts.limitPct ?? 85,
    onChange: (e) => patchAlerts({ limitPct: Number(e.target.value) || 0 }),
  });

  const roiBelowInput = h("input", {
    type: "number",
    step: "1",
    className: "input",
    style: { width: "76px" },
    placeholder: "выкл",
    value: alerts.roiBelow ?? "",
    onChange: (e) => {
      const v = e.target.value.trim();
      patchAlerts({ roiBelow: v === "" ? null : Number(v) });
    },
  });

  const minSpendInput = h("input", {
    type: "number",
    min: "0",
    step: "1",
    className: "input",
    style: { width: "76px" },
    value: alerts.minSpend ?? 20,
    onChange: (e) => patchAlerts({ minSpend: Number(e.target.value) || 0 }),
  });

  const pixelSilentHoursInput = h("input", {
    type: "number",
    min: "1",
    step: "1",
    className: "input",
    style: { width: "68px" },
    value: pixelSilent.hours ?? 3,
    onChange: (e) =>
      patchAlerts({
        pixelSilent: {
          ...pixelSilent,
          hours: Math.max(1, Number(e.target.value) || 3),
        },
      }),
  });

  const burnSpendInput = h("input", {
    type: "number",
    min: "1",
    step: "1",
    className: "input",
    style: { width: "76px" },
    value: burn.spend ?? 20,
    onChange: (e) => patchAlerts({ burn: { ...burn, spend: Math.max(1, Number(e.target.value) || 20) } }),
  });

  const dailyHourInput = h("input", {
    type: "number",
    min: "0",
    max: "23",
    className: "input",
    style: { width: "68px" },
    value: daily.hour ?? 23,
    onChange: (e) =>
      patchAlerts({
        dailyReport: {
          ...daily,
          hour: Math.max(0, Math.min(23, Number(e.target.value) || 0)),
        },
      }),
  });

  const rulesCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Правила уведомлений"),
    toggleRow("Включить уведомления", alerts.enabled, (v) => patchAlerts({ enabled: v })),
    toggleRow("Смена статуса кабинета (бан, риск, закрытие)", alerts.onStatusChange, (v) =>
      patchAlerts({ onStatusChange: v }),
    ),
    toggleRow("Проблемы с биллингом (Unsettled / Grace period)", alerts.onBillingIssue, (v) =>
      patchAlerts({ onBillingIssue: v }),
    ),
    toggleRow("Отклонённые объявления (проверка раз в 30 мин)", alerts.onDisapproved, (v) =>
      patchAlerts({ onDisapproved: v }),
    ),
    toggleRow("Изменение дневного лимита (adtrust_dsl)", alerts.onLimitChange, (v) =>
      patchAlerts({ onLimitChange: v }),
    ),
    toggleRow("Пиксель перестал получать события", pixelSilent.on, (v) =>
      patchAlerts({ pixelSilent: { ...pixelSilent, on: v } }),
    ),
    h("div", { className: "form-row" }, h("label", null, "Считать пиксель молчащим через (ч)"), pixelSilentHoursInput),
    toggleRow("Слив: кампания тратит без конверсий", burn.on, (v) => patchAlerts({ burn: { ...burn, on: v } })),
    h("div", { className: "form-row" }, h("label", null, "Сообщать о сливе при спенде за сегодня от ($)"), burnSpendInput),
    h(
      "div",
      { className: "form-hint" },
      "Повторно — только когда спенд кампании удвоится. Считается главное событие типа (Настройки → Типы); кампании без типа и без общего события не проверяются. Facebook присылает конверсии с задержкой.",
    ),
    h("div", { className: "form-row" }, h("label", null, "Порог дневного лимита и spend cap (%)"), limitPctInput),
    h("div", { className: "form-row" }, h("label", null, "Алерт если ROI сегодня ниже (%)"), roiBelowInput),
    h("div", { className: "form-row" }, h("label", null, "Мин. спенд для ROI-алерта ($)"), minSpendInput),
    h(
      "div",
      { className: "form-row" },
      h("label", null, "Ежедневная сводка в Telegram (час 0–23)"),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "8px" } },
        h("input", {
          type: "checkbox",
          checked: Boolean(daily.on),
          onChange: (e) => patchAlerts({ dailyReport: { ...daily, on: e.target.checked } }),
        }),
        dailyHourInput,
      ),
    ),
  );

  // Telegram card
  const botTokenInput = h("input", {
    type: "password",
    className: "input",
    style: { width: "100%", maxWidth: "210px", minWidth: 0 },
    placeholder: "123456:ABC-DEF...",
    value: tg.botToken || "",
    onChange: (e) => patchAlerts({ telegram: { ...tg, botToken: e.target.value.trim() } }),
  });

  const chatIdInput = h("input", {
    type: "text",
    className: "input",
    style: { width: "100%", maxWidth: "210px", minWidth: 0 },
    placeholder: "123456789 или -100...",
    value: tg.chatId || "",
    onChange: (e) => patchAlerts({ telegram: { ...tg, chatId: e.target.value.trim() } }),
  });

  const testBtn = h(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      onClick: async () => {
        const botToken = botTokenInput.value.trim();
        const chatId = chatIdInput.value.trim();
        if (!botToken || !chatId) {
          ctx.showToast("Заполните Bot Token и Chat ID", "warn");
          return;
        }
        testBtn.disabled = true;
        try {
          const granted = await chrome.permissions.request({
            origins: ["https://api.telegram.org/*"],
          });
          if (!granted) {
            ctx.showToast("Нужно разрешение на отправку запросов к api.telegram.org", "warn");
            return;
          }
          await patchAlerts({ telegram: { ...tg, botToken, chatId } });
          const res = await new Promise((resolve) => chrome.runtime.sendMessage({ type: "testTelegram" }, resolve));
          if (res?.ok) {
            ctx.showToast("Тестовое сообщение отправлено в Telegram!", "success");
          } else {
            ctx.showToast(res?.error || "Ошибка отправки в Telegram", "danger");
          }
        } finally {
          testBtn.disabled = false;
        }
      },
    },
    "Отправить тест",
  );

  const tgCard = h(
    "div",
    { className: "card" },
    h("h3", { className: "card-title" }, "Telegram-уведомления"),
    toggleRow("Отправлять алерты в Telegram", tg.on, async (v) => {
      if (v) {
        await chrome.permissions.request({ origins: ["https://api.telegram.org/*"] });
      }
      await patchAlerts({ telegram: { ...tg, on: v } });
    }),
    h("div", { className: "form-row" }, h("label", null, "Bot Token"), botTokenInput),
    h("div", { className: "form-row" }, h("label", null, "Chat ID"), chatIdInput),
    h("div", { className: "form-row" }, h("span"), testBtn),
    h(
      "div",
      { className: "form-hint" },
      "Как настроить: 1) Создайте бота через @BotFather (/newbot) и скопируйте токен. 2) Напишите своему боту /start. 3) Узнайте свой ID в @userinfobot и вставьте в Chat ID.",
    ),
  );

  // Muted accounts card (only if any active mutes exist)
  const now = Date.now();
  const mutedEntries = Object.entries(alerts.muted || {}).filter(([, until]) => Number(until) > now);
  const mutedCard =
    mutedEntries.length > 0
      ? h(
          "div",
          { className: "card" },
          h("h3", { className: "card-title" }, "Заглушенные кабинеты"),
          h(
            "div",
            { className: "chip-row" },
            mutedEntries.map(([actId, until]) =>
              h(
                "button",
                {
                  type: "button",
                  className: "chip",
                  title: `До ${formatDateTime(until)}. Нажмите, чтобы включить снова`,
                  onClick: () => {
                    const nextMuted = { ...(alerts.muted || {}) };
                    delete nextMuted[actId];
                    patchAlerts({ muted: nextMuted });
                  },
                },
                `${actId} ✕`,
              ),
            ),
          ),
        )
      : null;

  // Alert log card
  const log = [...(state.alertLog || [])].reverse();
  const logCard = h(
    "div",
    { className: "card" },
    h(
      "div",
      { className: "form-row", style: { marginBottom: "6px" } },
      h("h3", { className: "card-title", style: { margin: 0 } }, `Журнал алертов (${log.length})`),
      log.length > 0
        ? h(
            "button",
            {
              type: "button",
              className: "btn btn--sm",
              onClick: () => ctx.updateAppState((cur) => ({ ...cur, alertLog: [] })),
            },
            "Очистить лог",
          )
        : null,
    ),
    log.length === 0
      ? h("div", { className: "tone-muted" }, "Событий пока нет.")
      : log.map((ev) =>
          h(
            "div",
            { className: "list-item" },
            h(
              "div",
              { style: { flex: 1 } },
              h("div", null, ev.text),
              h("div", { className: "form-hint" }, `${formatDateTime(ev.at)} · ${ev.type}`),
            ),
          ),
        ),
  );

  mount(root, h("div", { className: "settings-grid" }, rulesCard, tgCard), mutedCard, logCard);
}
