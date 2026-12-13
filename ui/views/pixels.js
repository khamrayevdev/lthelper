/**
 * «Пиксели»: pixel health, events, account links, AAM, CAPI tokens and write log.
 *
 * All Facebook writes go through the background worker and are confirmed from the
 * exact request produced by buildWriteRequest. Tokens and CAPI event data never
 * leave this view in runtime messages.
 */

import { AAM_FIELDS, WRITE_ACTION_LABELS, buildWriteRequest, maskToken } from "../../src/lib/fbWrite.js";
import { getActiveProfile } from "../../src/lib/store.js";
import { formatDateTime, formatNumber, formatRelativeMinutes } from "../../src/lib/format.js";
import { h, mount, copyToClipboard } from "../components/dom.js";
import { openModal, closeModal } from "../components/modal.js";
import { buildSortableTable } from "../components/table.js";

const PIXELS_CACHE_MS = 10 * 60 * 1000;
const NEW_PIXEL_PREVIEW_ID = "00000";

const HEALTH_FILTERS = [
  { key: "all", label: "Все" },
  { key: "ok", label: "Работают" },
  { key: "silent", label: "Тишина" },
  { key: "none", label: "Без событий" },
];

const HEALTH_META = {
  ok: { label: "Работает", dot: "success", rank: 3 },
  warn: { label: "Событий мало", dot: "warn", rank: 2 },
  dead: { label: "Давно не было событий", dot: "danger", rank: 1 },
  none: { label: "Нет событий", dot: "muted", rank: 0 },
};

const AAM_LABELS = {
  em: "Email",
  ph: "Телефон",
  fn: "Имя",
  ln: "Фамилия",
  ge: "Пол",
  db: "Дата рождения",
  ct: "Город",
  st: "Регион",
  zp: "Индекс",
  country: "Страна",
  external_id: "External ID",
};

let loadBusy = false;
let writeBusy = false;
const attemptedAutoLoads = new Set();
const revealedCapiTokens = new Set();
const capiTestResults = new Map();

function errorMessage(err, fallback = "Неизвестная ошибка") {
  return String(err?.ruMessage || err?.message || err || fallback);
}

function ensureSet(value) {
  if (value instanceof Set) return value;
  return new Set(Array.isArray(value) ? value : []);
}

function ensureViewState(ctx) {
  if (!ctx.viewState.pixels || typeof ctx.viewState.pixels !== "object") {
    ctx.viewState.pixels = {};
  }
  const vs = ctx.viewState.pixels;
  if (typeof vs.search !== "string") vs.search = "";
  if (typeof vs.businessId !== "string") vs.businessId = "all";
  if (typeof vs.health !== "string") vs.health = "all";
  if (typeof vs.sortBy !== "string") vs.sortBy = "lastFired";
  if (vs.sortDir !== "asc" && vs.sortDir !== "desc") vs.sortDir = "desc";
  vs.expandedIds = ensureSet(vs.expandedIds);
  vs.aamEditorIds = ensureSet(vs.aamEditorIds);
  if (!vs.aamSelections || typeof vs.aamSelections !== "object") vs.aamSelections = {};
  if (!vs.testCodes || typeof vs.testCodes !== "object") vs.testCodes = {};
  return vs;
}

function activeCache(state) {
  const profile = getActiveProfile(state);
  const cache = state.pixels || {};
  const matches = Boolean(profile && cache.profileId === profile.id);
  return {
    profile,
    cache,
    matches,
    businesses: matches && Array.isArray(cache.businesses) ? cache.businesses : [],
    items: matches && Array.isArray(cache.items) ? cache.items : [],
  };
}

function snapshotAccounts(state, profile) {
  if (!profile || state.snapshot?.profileId !== profile.id) return [];
  return Array.isArray(state.snapshot?.accounts) ? state.snapshot.accounts : [];
}

function toTimestamp(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function relativeEventTime(value, now = Date.now()) {
  const ts = toTimestamp(value);
  if (!ts) return "Нет событий";
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 45) return "только что";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  return `${days} дн назад`;
}

function healthOf(pixel) {
  const known = String(pixel?.health || "");
  if (HEALTH_META[known]) return known;
  const ts = toTimestamp(pixel?.lastFiredTime);
  if (!ts) return "none";
  const age = Math.max(0, Date.now() - ts);
  if (age < 60 * 60 * 1000) return "ok";
  if (age < 24 * 60 * 60 * 1000) return "warn";
  return "dead";
}

function pixelBusinessId(pixel) {
  return String(pixel?.businessId || pixel?.ownerBusiness?.id || "");
}

function pixelBusinessName(pixel) {
  return String(pixel?.businessName || pixel?.ownerBusiness?.name || "Без BM");
}

function accountNumericId(account) {
  return String(account?.accountId || account?.account_id || account?.id || "").replace(/^act_/, "");
}

function linkedAccounts(pixel) {
  return Array.isArray(pixel?.linkedAccounts) ? pixel.linkedAccounts : [];
}

function pixelEvents(pixel) {
  const raw = Array.isArray(pixel?.events)
    ? pixel.events
    : Array.isArray(pixel?.stats?.events)
      ? pixel.stats.events
      : [];
  return raw
    .map((item) => ({
      event: String(item?.event || item?.name || item?.value || "Без названия"),
      count24h: Math.max(0, Number(item?.count24h || 0)),
      count7d: Math.max(0, Number(item?.count7d || 0)),
    }))
    .sort((a, b) => b.count24h - a.count24h || b.count7d - a.count7d || a.event.localeCompare(b.event, "ru"));
}

function total24h(pixel) {
  const direct = Number(pixel?.total24h ?? pixel?.stats?.total24h);
  return Number.isFinite(direct) ? direct : pixelEvents(pixel).reduce((sum, item) => sum + item.count24h, 0);
}

function total7d(pixel) {
  const direct = Number(pixel?.total7d ?? pixel?.stats?.total7d);
  return Number.isFinite(direct) ? direct : pixelEvents(pixel).reduce((sum, item) => sum + item.count7d, 0);
}

function automaticMatchingFields(pixel) {
  let fields = pixel?.automaticMatchingFields ?? pixel?.automatic_matching_fields;
  if (typeof fields === "string") {
    try {
      fields = JSON.parse(fields);
    } catch {
      fields = fields.split(",");
    }
  }
  return Array.isArray(fields) ? fields.map(String).filter((field) => AAM_FIELDS.includes(field)) : [];
}

function automaticMatchingEnabled(pixel) {
  return Boolean(pixel?.enableAutomaticMatching ?? pixel?.enable_automatic_matching);
}

function hasCompleteAutomaticMatching(pixel) {
  const fields = new Set(automaticMatchingFields(pixel));
  return automaticMatchingEnabled(pixel) && AAM_FIELDS.every((field) => fields.has(field));
}

function rerender(root, ctx) {
  if (root?.isConnected) renderPixelsView(root, ctx);
}

async function reloadPixels(root, ctx, force, { notify = false } = {}) {
  if (loadBusy) return null;
  loadBusy = true;
  rerender(root, ctx);
  try {
    const result = await ctx.loadPixels(Boolean(force));
    if (notify && result?.ok !== false) ctx.showToast("Пиксели обновлены", "success", 1800);
    return result;
  } catch (err) {
    ctx.showToast(errorMessage(err, "Не удалось загрузить пиксели"), "danger");
    return { ok: false, error: errorMessage(err) };
  } finally {
    loadBusy = false;
    rerender(root, ctx);
  }
}

function scheduleAutoLoad(root, ctx, profile, cache, matches) {
  if (!profile || loadBusy) return;
  const at = Number(cache?.at || 0);
  const stale = !matches || !at || Date.now() - at >= PIXELS_CACHE_MS;
  if (!stale) return;
  const key = `${profile.id}:${matches ? at : "other-profile"}`;
  if (attemptedAutoLoads.has(key)) return;
  attemptedAutoLoads.add(key);
  Promise.resolve().then(() => reloadPixels(root, ctx, false));
}

function openExternal(url) {
  chrome.tabs.create({ url });
}

function eventsManagerUrl(pixel, section = "overview") {
  const pixelId = encodeURIComponent(String(pixel.id || ""));
  const businessId = encodeURIComponent(pixelBusinessId(pixel));
  return `https://business.facebook.com/events_manager2/list/pixel/${pixelId}/${section}?business_id=${businessId}`;
}

function previewCapiEventData() {
  return [
    {
      event_name: "PageView",
      event_time: "<текущее unix-время>",
      action_source: "website",
      event_source_url: "https://example.com/lthelper-test",
      user_data: {
        client_user_agent: "<браузер соберёт в фоне>",
        external_id: ["<sha256 случайного UUID>"],
      },
    },
  ];
}

function buildPreview(action, params, pathLabel = "") {
  const validatedParams = action === "capiTestEvent" ? { ...params, eventData: previewCapiEventData() } : params;
  const request = buildWriteRequest(action, validatedParams);
  const body = {};
  for (const [key, value] of Object.entries(request.body || {})) {
    body[key] = /token|access[_-]?key/i.test(key) ? maskToken(value) : value;
  }
  return { ...request, pathLabel: pathLabel || request.path, body };
}

function technicalStepNode(step, index, count) {
  return h(
    "div",
    { className: "write-confirm-step" },
    count > 1 ? h("div", { className: "write-confirm-step__label" }, `Шаг ${index + 1}: ${step.label}`) : null,
    h(
      "div",
      { className: "write-confirm-request" },
      h("span", { className: `write-method write-method--${step.request.method.toLowerCase()}` }, step.request.method),
      h("code", null, step.request.pathLabel),
    ),
    h("pre", { className: "write-confirm-body" }, JSON.stringify(step.request.body, null, 2)),
  );
}

function confirmWrite({ title = "Подтвердите действие", description, steps }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(confirmed);
    };

    const body = h(
      "div",
      { className: "write-confirm" },
      h("p", { className: "write-confirm__description" }, description),
      h(
        "div",
        { className: "write-confirm__warning" },
        "Facebook изменит данные сразу после выполнения. Автоповтора нет.",
      ),
      steps.map((step, index) => technicalStepNode(step, index, steps.length)),
    );

    openModal({
      title,
      body,
      actions: [
        h("button", { type: "button", className: "btn", onClick: () => finish(false) }, "Отмена"),
        h("button", { type: "button", className: "btn btn--primary", onClick: () => finish(true) }, "Выполнить"),
      ],
      onClose: () => {
        if (settled) return;
        settled = true;
        resolve(false);
      },
    });
  });
}

function writeMessageParams(action, params) {
  if (action === "capiTestEvent") {
    return {
      pixelId: String(params.pixelId),
      testEventCode: String(params.testEventCode),
    };
  }
  return { ...params };
}

async function sendWrite(ctx, action, params) {
  return ctx.sendBgMessage({
    type: "fbWrite",
    action,
    params: writeMessageParams(action, params),
  });
}

async function performConfirmedWrite(root, ctx, { action, params, description, successText, onResult }) {
  let request;
  try {
    request = buildPreview(action, params);
  } catch (err) {
    ctx.showToast(errorMessage(err), "warn");
    return null;
  }

  const confirmed = await confirmWrite({
    description,
    steps: [{ label: WRITE_ACTION_LABELS[action] || action, request }],
  });
  if (!confirmed) return null;

  writeBusy = true;
  rerender(root, ctx);
  try {
    const response = await sendWrite(ctx, action, params);
    if (typeof onResult === "function") onResult(response);
    if (!response?.ok) {
      ctx.showToast(response?.error || "Facebook не выполнил действие", "danger");
      return response;
    }
    ctx.showToast(successText, "success");
    await reloadPixels(root, ctx, true);
    return response;
  } catch (err) {
    const message = errorMessage(err);
    if (typeof onResult === "function") onResult({ ok: false, error: message });
    ctx.showToast(message, "danger");
    return { ok: false, error: message };
  } finally {
    writeBusy = false;
    rerender(root, ctx);
  }
}

function createdPixelId(response) {
  const candidates = [
    response?.result?.response?.id,
    response?.result?.id,
    response?.result?.data?.id,
    response?.result?.result?.id,
  ];
  const id = candidates.find((value) => /^\d{5,25}$/.test(String(value || "")));
  return id ? String(id) : "";
}

function renderHealthDot(pixel) {
  const health = healthOf(pixel);
  const meta = HEALTH_META[health];
  return h("span", {
    className: `status-dot status-dot--${meta.dot} pixel-health-dot`,
    title: meta.label,
    "aria-label": meta.label,
  });
}

function renderEventChips(pixel) {
  if (pixel?.statsLoaded === false) {
    return h("span", { className: "tone-muted", title: "Статистика недоступна" }, "—");
  }
  const events = pixelEvents(pixel)
    .filter((event) => event.count24h > 0)
    .slice(0, 3);
  if (!events.length) return h("span", { className: "tone-muted" }, "0");
  return h(
    "div",
    { className: "pixel-event-chips" },
    events.map((event) =>
      h(
        "span",
        { className: "pixel-event-chip", title: `${event.event}: ${formatNumber(event.count24h)} за 24 ч` },
        h("span", { className: "pixel-event-chip__name" }, event.event),
        h("strong", null, formatNumber(event.count24h)),
      ),
    ),
  );
}

function renderPixelName(pixel, ctx) {
  return h(
    "div",
    { className: "pixel-name-cell" },
    h(
      "div",
      { className: "pixel-name-cell__main" },
      h(
        "div",
        { className: "pixel-name-cell__title" },
        pixel.name || `Pixel ${pixel.id}`,
        pixel.isUnavailable ? h("span", { className: "pixel-pill pixel-pill--danger" }, "Недоступен") : null,
      ),
      h(
        "div",
        { className: "pixel-name-cell__id" },
        h("code", null, pixel.id),
        h(
          "button",
          {
            type: "button",
            className: "pixel-copy-button",
            title: "Скопировать ID",
            "aria-label": `Скопировать ID пикселя ${pixel.id}`,
            onClick: () => copyToClipboard(pixel.id, () => ctx.showToast("ID пикселя скопирован", "success", 1600)),
          },
          "⎘",
        ),
      ),
    ),
  );
}

function pill(text, tone, title = "") {
  return h("span", { className: `pixel-pill pixel-pill--${tone}`, title }, text);
}

function renderEventsSection(pixel) {
  const events = pixelEvents(pixel);
  return h(
    "section",
    { className: "pixel-detail__section" },
    h(
      "div",
      { className: "pixel-detail__heading" },
      h("h4", null, "События"),
      h(
        "span",
        { className: "pixel-detail__summary" },
        `${formatNumber(total24h(pixel))} за 24 ч · ${formatNumber(total7d(pixel))} за 7 д`,
      ),
    ),
    pixel.statsLoaded === false
      ? h("div", { className: "pixel-section-empty" }, "Facebook не вернул статистику по этому пикселю.")
      : events.length === 0
        ? h("div", { className: "pixel-section-empty" }, "За последние 7 дней событий нет.")
        : h(
            "div",
            { className: "pixel-events-table-wrap" },
            h(
              "table",
              { className: "pixel-events-table" },
              h("thead", null, h("tr", null, h("th", null, "Событие"), h("th", null, "24 ч"), h("th", null, "7 д"))),
              h(
                "tbody",
                null,
                events.map((event) =>
                  h(
                    "tr",
                    null,
                    h("td", null, event.event),
                    h("td", null, formatNumber(event.count24h)),
                    h("td", null, formatNumber(event.count7d)),
                  ),
                ),
              ),
            ),
          ),
  );
}

function renderLinkedAccountsSection(pixel, root, ctx, accounts) {
  const businessId = pixelBusinessId(pixel);
  const linked = linkedAccounts(pixel);
  const linkedIds = new Set(linked.map(accountNumericId).filter(Boolean));
  const eligibleCount = accounts.filter(
    (account) => String(account.businessId || "") === businessId && !linkedIds.has(accountNumericId(account)),
  ).length;

  const select = h(
    "select",
    { className: "select pixel-account-select", "aria-label": "Кабинет для привязки" },
    h("option", { value: "" }, "Выберите кабинет…"),
    accounts.map((account) => {
      const numericId = accountNumericId(account);
      const sameBusiness = Boolean(businessId) && String(account.businessId || "") === businessId;
      const alreadyLinked = linkedIds.has(numericId);
      const suffix = alreadyLinked ? " · уже привязан" : !sameBusiness ? " · другой BM" : "";
      return h(
        "option",
        { value: numericId, disabled: !sameBusiness || alreadyLinked },
        `${account.name || `act_${numericId}`} (${numericId})${suffix}`,
      );
    }),
  );

  const linkButton = h(
    "button",
    {
      type: "button",
      className: "btn btn--sm btn--primary",
      disabled: true,
      onClick: () => {
        const accountId = select.value;
        const account = accounts.find((item) => accountNumericId(item) === accountId);
        if (!accountId || !account) return;
        performConfirmedWrite(root, ctx, {
          action: "sharePixel",
          params: { pixelId: String(pixel.id), accountId, businessId },
          description: `Пиксель «${pixel.name || pixel.id}» будет привязан к кабинету «${account.name || accountId}».`,
          successText: "Пиксель привязан и проверен",
        });
      },
    },
    "Привязать",
  );
  select.addEventListener("change", () => {
    linkButton.disabled = !select.value || writeBusy;
  });

  return h(
    "section",
    { className: "pixel-detail__section" },
    h(
      "div",
      { className: "pixel-detail__heading" },
      h("h4", null, "Привязанные кабинеты"),
      h(
        "span",
        { className: "pixel-detail__summary" },
        pixel.linkedAccountsLoaded === false ? "—" : String(linked.length),
      ),
    ),
    pixel.linkedAccountsLoaded === false
      ? h("div", { className: "pixel-section-empty" }, "Facebook не вернул список кабинетов.")
      : linked.length === 0
        ? h("div", { className: "pixel-section-empty" }, "Нет привязанных кабинетов.")
        : h(
            "div",
            { className: "pixel-account-list" },
            linked.map((account) => {
              const accountId = accountNumericId(account);
              return h(
                "div",
                { className: "pixel-account-row" },
                h(
                  "div",
                  { className: "pixel-account-row__name" },
                  h("span", null, account.name || `act_${accountId}`),
                  h("code", null, accountId),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "btn btn--sm btn--danger",
                    disabled: writeBusy || !accountId || !businessId,
                    onClick: () =>
                      performConfirmedWrite(root, ctx, {
                        action: "unsharePixel",
                        params: { pixelId: String(pixel.id), accountId, businessId },
                        description: `Пиксель «${pixel.name || pixel.id}» будет отвязан от кабинета «${account.name || accountId}».`,
                        successText: "Пиксель отвязан и проверен",
                      }),
                  },
                  "Отвязать",
                ),
              );
            }),
          ),
    h("div", { className: "pixel-link-form" }, select, linkButton),
    accounts.length > 0
      ? h(
          "div",
          { className: "form-hint" },
          eligibleCount > 0
            ? "Кабинеты из другого BM отключены: Facebook не даст их привязать."
            : "Нет свободных кабинетов этого BM.",
        )
      : h("div", { className: "form-hint" }, "Сначала загрузите рекламные кабинеты."),
  );
}

function renderAamSection(pixel, root, ctx, vs) {
  const complete = hasCompleteAutomaticMatching(pixel);
  const enabled = automaticMatchingEnabled(pixel);
  const currentFields = automaticMatchingFields(pixel);
  const editorOpen = vs.aamEditorIds.has(pixel.id);

  if (!vs.aamSelections[pixel.id]) {
    vs.aamSelections[pixel.id] = new Set(AAM_FIELDS);
  } else {
    vs.aamSelections[pixel.id] = ensureSet(vs.aamSelections[pixel.id]);
  }
  const selected = vs.aamSelections[pixel.id];

  const toggleEditor = () => {
    if (editorOpen) vs.aamEditorIds.delete(pixel.id);
    else {
      vs.aamEditorIds.add(pixel.id);
      vs.aamSelections[pixel.id] = new Set(AAM_FIELDS);
    }
    rerender(root, ctx);
  };

  return h(
    "section",
    { className: "pixel-detail__section" },
    h(
      "div",
      { className: "pixel-detail__heading" },
      h("h4", null, "Расширенное сопоставление"),
      complete ? pill("Все поля", "ok") : enabled ? pill("Включено частично", "warn") : pill("Выключено", "muted"),
    ),
    currentFields.length > 0
      ? h(
          "div",
          { className: "pixel-aam-current" },
          `Сейчас: ${currentFields.map((field) => AAM_LABELS[field] || field).join(", ")}`,
        )
      : h("div", { className: "pixel-section-empty" }, "Данные клиентов не сопоставляются автоматически."),
    !complete
      ? h(
          "button",
          { type: "button", className: "btn btn--sm", disabled: writeBusy, onClick: toggleEditor },
          editorOpen ? "Скрыть поля" : enabled ? "Дополнить сопоставление" : "Включить расширенное сопоставление",
        )
      : null,
    !complete && editorOpen
      ? h(
          "div",
          { className: "pixel-aam-editor" },
          h(
            "div",
            { className: "pixel-aam-grid" },
            AAM_FIELDS.map((field) =>
              h(
                "label",
                { className: "check-label" },
                h("input", {
                  type: "checkbox",
                  checked: selected.has(field),
                  onChange: (event) => {
                    if (event.target.checked) selected.add(field);
                    else selected.delete(field);
                  },
                }),
                h("span", null, AAM_LABELS[field] || field),
                h("code", null, field),
              ),
            ),
          ),
          h(
            "button",
            {
              type: "button",
              className: "btn btn--sm btn--primary",
              disabled: writeBusy,
              onClick: () => {
                const fields = AAM_FIELDS.filter((field) => selected.has(field));
                performConfirmedWrite(root, ctx, {
                  action: "enableAutoMatching",
                  params: { pixelId: String(pixel.id), fields },
                  description: `Facebook включит расширенное сопоставление для пикселя «${pixel.name || pixel.id}» по выбранным полям.`,
                  successText: "Расширенное сопоставление включено и проверено",
                });
              },
            },
            "Включить выбранные поля",
          ),
        )
      : null,
  );
}

function capiResponsePayload(response) {
  return response?.result?.response || response?.result || null;
}

function renderCapiResult(result) {
  if (!result) return null;
  if (!result.ok) {
    return h("div", { className: "pixel-test-result pixel-test-result--error" }, result.error || "Ошибка CAPI");
  }
  const payload = capiResponsePayload(result);
  return h(
    "div",
    { className: "pixel-test-result pixel-test-result--success" },
    h("strong", null, `Принято событий: ${formatNumber(payload?.events_received ?? 0)}`),
    payload?.fbtrace_id ? h("code", null, `fbtrace_id: ${payload.fbtrace_id}`) : null,
  );
}

function renderCapiSection(pixel, root, ctx, vs) {
  const pixelId = String(pixel.id);
  const storedToken = String(ctx.state.capiTokens?.[pixelId] || "");
  const revealed = revealedCapiTokens.has(pixelId);
  const tokenInput = h("input", {
    type: "password",
    className: "input pixel-token-input",
    placeholder: storedToken ? "Вставьте новый токен для замены" : "Вставьте токен CAPI",
    autocomplete: "off",
    spellcheck: "false",
  });

  const saveToken = async () => {
    const token = tokenInput.value.trim();
    if (!token) {
      ctx.showToast("Вставьте токен CAPI", "warn");
      return;
    }
    await ctx.updateAppState((cur) => ({
      ...cur,
      capiTokens: { ...(cur.capiTokens || {}), [pixelId]: token },
    }));
    ctx.showToast("Токен CAPI сохранён локально", "success");
  };

  const deleteToken = async () => {
    revealedCapiTokens.delete(pixelId);
    await ctx.updateAppState((cur) => {
      const capiTokens = { ...(cur.capiTokens || {}) };
      delete capiTokens[pixelId];
      return { ...cur, capiTokens };
    });
    ctx.showToast("Токен CAPI удалён", "info", 1800);
  };

  const testInput = h("input", {
    type: "text",
    className: "input pixel-test-code",
    value: vs.testCodes[pixelId] || "",
    placeholder: "TEST12345",
    autocomplete: "off",
    spellcheck: "false",
    onInput: (event) => {
      vs.testCodes[pixelId] = event.target.value;
    },
  });

  return h(
    "section",
    { className: "pixel-detail__section pixel-detail__section--wide" },
    h(
      "div",
      { className: "pixel-detail__heading" },
      h("h4", null, "Conversions API"),
      storedToken ? pill("Токен есть", "ok") : pill("Нет токена", "muted"),
    ),
    h(
      "div",
      { className: "pixel-external-links" },
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: !pixelBusinessId(pixel),
          onClick: () => openExternal(eventsManagerUrl(pixel, "settings")),
        },
        "Создать токен в Events Manager ↗",
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: !pixelBusinessId(pixel),
          onClick: () => openExternal(eventsManagerUrl(pixel, "overview")),
        },
        "Открыть в Events Manager ↗",
      ),
    ),
    h(
      "div",
      { className: "form-hint pixel-capi-hint" },
      "Events Manager → Настройки → Conversions API → Сгенерировать маркер доступа. Скопируйте и вставьте сюда.",
    ),
    storedToken
      ? h(
          "div",
          { className: "pixel-token-saved" },
          h("code", null, revealed ? storedToken : maskToken(storedToken)),
          h(
            "div",
            { className: "pixel-token-actions" },
            h(
              "button",
              {
                type: "button",
                className: "btn btn--sm",
                onClick: () => {
                  if (revealed) revealedCapiTokens.delete(pixelId);
                  else revealedCapiTokens.add(pixelId);
                  rerender(root, ctx);
                },
              },
              revealed ? "Скрыть" : "Показать",
            ),
            h(
              "button",
              {
                type: "button",
                className: "btn btn--sm",
                onClick: () => copyToClipboard(storedToken, () => ctx.showToast("Токен скопирован", "success", 1600)),
              },
              "Копировать",
            ),
            h("button", { type: "button", className: "btn btn--sm btn--danger", onClick: deleteToken }, "Удалить"),
          ),
        )
      : null,
    h(
      "div",
      { className: "pixel-token-entry" },
      tokenInput,
      h(
        "button",
        { type: "button", className: "btn btn--sm", onClick: saveToken },
        storedToken ? "Заменить" : "Сохранить",
      ),
    ),
    h(
      "div",
      { className: "pixel-capi-test" },
      h(
        "div",
        { className: "pixel-capi-test__controls" },
        testInput,
        h(
          "button",
          {
            type: "button",
            className: "btn btn--sm btn--primary",
            disabled: !storedToken || writeBusy,
            onClick: () => {
              const testEventCode = testInput.value.trim();
              vs.testCodes[pixelId] = testEventCode;
              performConfirmedWrite(root, ctx, {
                action: "capiTestEvent",
                params: { pixelId, testEventCode },
                description: `Фоновый процесс соберёт безопасное тестовое событие PageView и отправит его в пиксель «${pixel.name || pixel.id}».`,
                successText: "Тест CAPI отправлен",
                onResult: (result) => capiTestResults.set(pixelId, result),
              });
            },
          },
          "Тест CAPI",
        ),
      ),
      h("div", { className: "form-hint" }, "Events Manager → Тестовые события → код TEST…"),
      renderCapiResult(capiTestResults.get(pixelId)),
    ),
  );
}

function renderExpandedPixel(pixel, root, ctx, vs, accounts) {
  return h(
    "div",
    { className: "pixel-detail" },
    renderEventsSection(pixel),
    renderLinkedAccountsSection(pixel, root, ctx, accounts),
    renderAamSection(pixel, root, ctx, vs),
    renderCapiSection(pixel, root, ctx, vs),
  );
}

function sortPixels(items, vs, capiTokens) {
  const direction = vs.sortDir === "asc" ? 1 : -1;
  const compareText = (a, b) => String(a || "").localeCompare(String(b || ""), "ru", { sensitivity: "base" });
  const compare = (a, b) => {
    switch (vs.sortBy) {
      case "health":
        return HEALTH_META[healthOf(a)].rank - HEALTH_META[healthOf(b)].rank;
      case "name":
        return compareText(a.name, b.name);
      case "business":
        return compareText(pixelBusinessName(a), pixelBusinessName(b));
      case "lastFired":
        return toTimestamp(a.lastFiredTime) - toTimestamp(b.lastFiredTime);
      case "events24h":
        return total24h(a) - total24h(b);
      case "accounts":
        return linkedAccounts(a).length - linkedAccounts(b).length;
      case "aam":
        return Number(automaticMatchingEnabled(a)) - Number(automaticMatchingEnabled(b));
      case "capi":
        return Number(Boolean(capiTokens?.[a.id])) - Number(Boolean(capiTokens?.[b.id]));
      default:
        return compareText(a.name, b.name);
    }
  };
  return [...items].sort((a, b) => compare(a, b) * direction || compareText(a.name, b.name));
}

function renderPixelsTable(root, ctx, vs, items, accounts) {
  const tokens = ctx.state.capiTokens || {};
  const columns = [
    {
      key: "health",
      label: "",
      width: "30px",
      align: "center",
      render: (pixel) => renderHealthDot(pixel),
    },
    {
      key: "name",
      label: "Пиксель",
      render: (pixel) => renderPixelName(pixel, ctx),
    },
    {
      key: "business",
      label: "BM",
      render: (pixel) =>
        h("span", { className: "pixel-bm-cell", title: pixelBusinessName(pixel) }, pixelBusinessName(pixel)),
    },
    {
      key: "lastFired",
      label: "Последнее событие",
      render: (pixel) => {
        const ts = toTimestamp(pixel.lastFiredTime);
        return h(
          "span",
          { className: ts ? "" : "tone-muted", title: ts ? formatDateTime(ts) : "" },
          relativeEventTime(pixel.lastFiredTime),
        );
      },
    },
    {
      key: "events24h",
      label: "События · 24 ч",
      render: (pixel) => renderEventChips(pixel),
    },
    {
      key: "accounts",
      label: "Кабинеты",
      align: "center",
      render: (pixel) => (pixel.linkedAccountsLoaded === false ? "—" : formatNumber(linkedAccounts(pixel).length)),
    },
    {
      key: "aam",
      label: "AAM",
      align: "center",
      render: (pixel) => (automaticMatchingEnabled(pixel) ? pill("Вкл.", "ok") : pill("Выкл.", "muted")),
    },
    {
      key: "capi",
      label: "CAPI",
      align: "center",
      render: (pixel) => (tokens[pixel.id] ? pill("Токен есть", "ok") : pill("Нет токена", "muted")),
    },
  ];

  return buildSortableTable({
    columns,
    rows: items,
    sortBy: vs.sortBy,
    sortDir: vs.sortDir,
    onSort: (key) => {
      if (vs.sortBy === key) vs.sortDir = vs.sortDir === "desc" ? "asc" : "desc";
      else {
        vs.sortBy = key;
        vs.sortDir = key === "name" || key === "business" ? "asc" : "desc";
      }
      rerender(root, ctx);
    },
    rowClassName: (pixel) => (pixel.isUnavailable ? "pixel-row--unavailable" : ""),
    onRowClick: (pixel) => {
      if (vs.expandedIds.has(pixel.id)) vs.expandedIds.delete(pixel.id);
      else vs.expandedIds.add(pixel.id);
      rerender(root, ctx);
    },
    expandedIds: vs.expandedIds,
    renderExpanded: (pixel) => renderExpandedPixel(pixel, root, ctx, vs, accounts),
    emptyNode: "По выбранным фильтрам пикселей нет.",
  });
}

function openCreatePixelModal(root, ctx, businesses, accounts) {
  if (!businesses.length) {
    ctx.showToast("Нет доступных бизнес-менеджеров", "warn");
    return;
  }

  const nameInput = h("input", {
    type: "text",
    className: "input",
    maxlength: "100",
    placeholder: "Например, Store · Purchase",
    autocomplete: "off",
  });
  const businessSelect = h(
    "select",
    { className: "select" },
    businesses.map((business) => h("option", { value: business.id }, business.name || business.id)),
  );
  const accountSelect = h("select", { className: "select" });

  const refreshAccountOptions = () => {
    const businessId = businessSelect.value;
    const matching = accounts.filter((account) => String(account.businessId || "") === businessId);
    mount(
      accountSelect,
      h("option", { value: "" }, "Не привязывать сейчас"),
      matching.map((account) => {
        const id = accountNumericId(account);
        return h("option", { value: id }, `${account.name || `act_${id}`} (${id})`);
      }),
    );
    accountSelect.disabled = matching.length === 0;
  };
  businessSelect.addEventListener("change", refreshAccountOptions);
  refreshAccountOptions();

  const createButton = h("button", { type: "button", className: "btn btn--primary" }, "Продолжить");
  createButton.addEventListener("click", async () => {
    const name = nameInput.value.trim();
    const businessId = businessSelect.value;
    const accountId = accountSelect.value;
    const account = accounts.find((item) => accountNumericId(item) === accountId);

    let createRequest;
    let shareRequest = null;
    try {
      createRequest = buildPreview("createPixel", { businessId, name });
      if (accountId) {
        shareRequest = buildPreview(
          "sharePixel",
          { pixelId: NEW_PIXEL_PREVIEW_ID, accountId, businessId },
          "<ID нового пикселя>/shared_accounts",
        );
      }
    } catch (err) {
      ctx.showToast(errorMessage(err), "warn");
      return;
    }

    closeModal();
    const steps = [
      { label: WRITE_ACTION_LABELS.createPixel, request: createRequest },
      ...(shareRequest ? [{ label: WRITE_ACTION_LABELS.sharePixel, request: shareRequest }] : []),
    ];
    const confirmed = await confirmWrite({
      title: "Создание пикселя",
      description: accountId
        ? `Facebook создаст пиксель «${name}», затем привяжет его к кабинету «${account?.name || accountId}». Если создание не удастся, второй шаг не запустится.`
        : `Facebook создаст новый пиксель «${name}» в выбранном BM.`,
      steps,
    });
    if (!confirmed) return;

    writeBusy = true;
    rerender(root, ctx);
    let created = false;
    try {
      const createResponse = await sendWrite(ctx, "createPixel", { businessId, name });
      if (!createResponse?.ok) {
        ctx.showToast(createResponse?.error || "Пиксель не создан", "danger");
        return;
      }
      created = true;
      const pixelId = createdPixelId(createResponse);
      if (accountId) {
        if (!pixelId) {
          ctx.showToast("Пиксель создан, но Facebook не вернул его ID — привяжите кабинет после обновления", "warn");
        } else {
          const shareResponse = await sendWrite(ctx, "sharePixel", { pixelId, accountId, businessId });
          if (!shareResponse?.ok) {
            ctx.showToast(`Пиксель создан, но не привязан: ${shareResponse?.error || "ошибка Facebook"}`, "danger");
          } else {
            ctx.showToast("Пиксель создан и привязан", "success");
          }
        }
      } else {
        ctx.showToast("Пиксель создан", "success");
      }
    } catch (err) {
      ctx.showToast(errorMessage(err), "danger");
    } finally {
      if (created) await reloadPixels(root, ctx, true);
      writeBusy = false;
      rerender(root, ctx);
    }
  });

  openModal({
    title: "Создать пиксель",
    body: h(
      "div",
      { className: "pixel-modal-form" },
      h("label", null, h("span", null, "Название"), nameInput, h("small", null, "1–100 знаков")),
      h("label", null, h("span", null, "Бизнес-менеджер"), businessSelect),
      h("label", null, h("span", null, "Сразу привязать к кабинету"), accountSelect),
    ),
    actions: [h("button", { type: "button", className: "btn", onClick: closeModal }, "Отмена"), createButton],
  });
  setTimeout(() => nameInput.focus(), 0);
}

function renderToolbar(root, ctx, vs, businesses, items, accounts, cache) {
  const searchInput = h("input", {
    id: "pixels-search-input",
    type: "search",
    className: "input search-input pixel-search-input",
    value: vs.search,
    placeholder: "Поиск по имени или ID…",
    onInput: (event) => {
      vs.search = event.target.value;
      rerender(root, ctx);
      const next = document.getElementById("pixels-search-input");
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    },
  });

  const businessSelect = h(
    "select",
    {
      className: "select pixel-bm-filter",
      "aria-label": "Фильтр по бизнес-менеджеру",
      onChange: (event) => {
        vs.businessId = event.target.value;
        rerender(root, ctx);
      },
    },
    h("option", { value: "all", selected: vs.businessId === "all" }, "Все BM"),
    businesses.map((business) =>
      h("option", { value: business.id, selected: vs.businessId === business.id }, business.name || business.id),
    ),
  );

  const healthChips = h(
    "div",
    { className: "chip-row pixel-health-filters", role: "group", "aria-label": "Состояние пикселя" },
    HEALTH_FILTERS.map((filter) =>
      h(
        "button",
        {
          type: "button",
          className: `chip ${vs.health === filter.key ? "is-active" : ""}`,
          "aria-pressed": String(vs.health === filter.key),
          onClick: () => {
            vs.health = filter.key;
            rerender(root, ctx);
          },
        },
        filter.label,
      ),
    ),
  );

  return h(
    "div",
    { className: "pixels-toolbar" },
    h("div", { className: "pixels-toolbar__filters" }, businessSelect, searchInput, healthChips),
    h(
      "div",
      { className: "pixels-toolbar__actions" },
      h("span", { className: "pixels-updated" }, formatRelativeMinutes(cache?.at)),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: loadBusy || writeBusy,
          onClick: () => reloadPixels(root, ctx, true, { notify: true }),
        },
        loadBusy ? "Обновляем…" : "Обновить",
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--primary",
          disabled: writeBusy || businesses.length === 0,
          title: businesses.length === 0 ? "Нет доступных BM" : "",
          onClick: () => openCreatePixelModal(root, ctx, businesses, accounts),
        },
        "Создать пиксель",
      ),
    ),
    h("div", { className: "pixels-toolbar__count" }, `Всего: ${formatNumber(items.length)}`),
  );
}

function renderWriteLog(state) {
  const entries = [...(Array.isArray(state.writeLog) ? state.writeLog : [])].slice(-20).reverse();
  return h(
    "section",
    { className: "card pixel-write-log" },
    h(
      "div",
      { className: "pixel-detail__heading" },
      h("h3", { className: "card-title" }, "Журнал действий"),
      h("span", { className: "pixel-detail__summary" }, `Последние ${Math.min(20, entries.length)}`),
    ),
    entries.length === 0
      ? h("div", { className: "tone-muted" }, "Записей пока нет. Каждая попытка изменения появится здесь.")
      : h(
          "div",
          { className: "pixel-write-log__list" },
          entries.map((entry) =>
            h(
              "div",
              { className: "pixel-write-log__row" },
              h("span", { className: `status-dot status-dot--${entry.ok ? "success" : "danger"}` }),
              h(
                "div",
                { className: "pixel-write-log__main" },
                h("strong", null, WRITE_ACTION_LABELS[entry.action] || entry.action || "Действие"),
                h(
                  "span",
                  { className: "form-hint" },
                  [entry.pixelId ? `pixel ${entry.pixelId}` : "", entry.target || ""].filter(Boolean).join(" · ") ||
                    "Facebook",
                ),
                !entry.ok && entry.error ? h("span", { className: "pixel-write-log__error" }, entry.error) : null,
              ),
              h("time", { dateTime: entry.at ? new Date(entry.at).toISOString() : "" }, formatDateTime(entry.at)),
            ),
          ),
        ),
  );
}

export function renderPixelsView(root, ctx) {
  const state = ctx.state;
  const vs = ensureViewState(ctx);
  const { profile, cache, matches, businesses, items } = activeCache(state);
  const accounts = snapshotAccounts(state, profile);

  if (!profile) {
    mount(
      root,
      h(
        "div",
        { className: "table-empty" },
        h("p", null, "Подключите профиль Facebook, чтобы загрузить пиксели."),
        h(
          "button",
          { type: "button", className: "btn btn--primary", onClick: () => ctx.setTab?.("settings") },
          "Открыть настройки",
        ),
      ),
      renderWriteLog(state),
    );
    return;
  }

  if (vs.businessId !== "all" && !businesses.some((business) => business.id === vs.businessId)) {
    vs.businessId = "all";
  }

  const query = vs.search.trim().toLowerCase();
  const filtered = items.filter((pixel) => {
    if (vs.businessId !== "all" && pixelBusinessId(pixel) !== vs.businessId) return false;
    const health = healthOf(pixel);
    if (vs.health === "ok" && health !== "ok") return false;
    if (vs.health === "silent" && health !== "warn" && health !== "dead") return false;
    if (vs.health === "none" && health !== "none") return false;
    if (query) {
      const haystack = `${pixel.name || ""} ${pixel.id || ""}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  const sorted = sortPixels(filtered, vs, state.capiTokens || {});
  const toolbar = renderToolbar(root, ctx, vs, businesses, items, accounts, matches ? cache : {});

  let content;
  if (!matches && loadBusy) {
    content = h(
      "div",
      { className: "initial-loader" },
      h("span", { className: "spinner" }),
      h("span", null, "Загружаем BM, пиксели и события…"),
    );
  } else if (matches && items.length === 0 && loadBusy) {
    content = h(
      "div",
      { className: "initial-loader" },
      h("span", { className: "spinner" }),
      h("span", null, "Обновляем пиксели…"),
    );
  } else if (matches && items.length === 0) {
    content = h(
      "div",
      { className: "table-empty" },
      h("p", null, "Facebook не вернул доступных пикселей."),
      businesses.length > 0
        ? h(
            "button",
            {
              type: "button",
              className: "btn btn--primary",
              onClick: () => openCreatePixelModal(root, ctx, businesses, accounts),
            },
            "Создать пиксель",
          )
        : h("span", { className: "form-hint" }, "Проверьте, что у профиля есть доступ к бизнес-менеджеру."),
    );
  } else if (!matches) {
    content = h(
      "div",
      { className: "initial-loader" },
      h("span", { className: "spinner" }),
      h("span", null, "Готовим данны пикселей для этого профиля…"),
    );
  } else {
    content = renderPixelsTable(root, ctx, vs, sorted, accounts);
  }

  mount(root, toolbar, content, renderWriteLog(state));
  scheduleAutoLoad(root, ctx, profile, cache, matches);
}
