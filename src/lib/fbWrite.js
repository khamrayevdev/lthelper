/**
 * The ONLY module in LThelper that writes to Facebook.
 *
 * Strict allowlist: pixel actions and comment moderation, each with a fixed HTTP method, a path built only from
 * validated numeric ids, and an exact set of body fields. Anything else is rejected
 * before a network call is made. Writes are never retried automatically.
 */

import { GraphApiError, isRateLimitCode, mapGraphErrorRu, parseUsageHeaders } from "./graph.js";

const GRAPH_BASE = "https://graph.facebook.com";
const WRITE_TIMEOUT_MS = 15000;
// Digits only: that is what keeps paths safe; Facebook ids are long, test fixtures are short.
const ID_RE = /^\d{1,25}$/;
const API_VERSION_RE = /^v\d{1,2}\.\d$/;
// Comment ids are "<object>_<comment>", both numeric.
const COMMENT_ID_RE = /^\d{1,25}_\d{1,25}$/;
// Instagram comment ids are plain numbers.
const IG_COMMENT_ID_RE = /^\d{6,25}$/;

const IG_ACTION = { hideComment: "hideIgComment", unhideComment: "unhideIgComment", deleteComment: "deleteIgComment" };

/** The allowlisted write action for a comment of the given source ("fb" | "ig"). */
export function commentWriteAction(action, source) {
  return source === "ig" ? IG_ACTION[action] || "" : action;
}

export const AAM_FIELDS = ["em", "ph", "fn", "ln", "ge", "db", "ct", "st", "zp", "country", "external_id"];

/** Human-readable RU labels, used by the confirmation dialog and the write log. */
export const WRITE_ACTION_LABELS = {
  createPixel: "Создать пиксель",
  sharePixel: "Привязать пиксель к кабинету",
  unsharePixel: "Отвязать пиксель от кабинета",
  enableAutoMatching: "Включить расширенное сопоставление",
  capiTestEvent: "Тестовое событие CAPI",
  hideComment: "Скрыть комментарий",
  unhideComment: "Показать комментарий",
  deleteComment: "Удалить комментарий",
  hideIgComment: "Скрыть комментарий Instagram",
  unhideIgComment: "Показать комментарий Instagram",
  deleteIgComment: "Удалить комментарий Instagram",
};

const UNKNOWN_DELIVERY_RU =
  "Связь оборвалась. Неизвестно, дошёл ли запрос до Facebook — проверьте результат, прежде чем повторять.";

function fail(ruMessage) {
  throw new GraphApiError(ruMessage, { ruMessage, code: "refused" });
}

function requireId(value, label) {
  const s = String(value ?? "");
  if (!ID_RE.test(s)) fail(`${label}: ожидается числовой ID Facebook (без «act_»).`);
  return s;
}

function requireExactKeys(params, allowed) {
  const keys = Object.keys(params || {});
  for (const k of keys) {
    if (!allowed.includes(k)) fail(`Поле «${String(k).slice(0, 40)}» не разрешено для этого действия. Запрос не отправлен.`);
  }
  for (const k of allowed) {
    if (params?.[k] === undefined || params?.[k] === null || params?.[k] === "") {
      fail(`Не заполнено поле «${k}». Запрос не отправлен.`);
    }
  }
}

function requireCommentId(value) {
  const s = String(value ?? "");
  if (!COMMENT_ID_RE.test(s)) fail("Комментарий: ожидается ID вида 123_456.");
  return s;
}

function requireIgCommentId(value) {
  const s = String(value ?? "");
  if (!IG_COMMENT_ID_RE.test(s)) fail("Комментарий Instagram: ожидается числовой ID.");
  return s;
}

function requireName(value) {
  const s = String(value ?? "").trim();
  if (!s) fail("Впишите имя пикселя.");
  if (s.length > 100) fail("Имя пикселя длиннее 100 знаков.");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) fail("В имени пикселя есть служебные символы.");
  return s;
}

function requireTestCode(value) {
  const s = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(s)) fail("Код тестового события выглядит неверно (пример: TEST12345).");
  return s;
}

/**
 * Pure validation: returns the exact request to send, or throws. No network.
 * params use friendly names; the returned `body` holds the exact Facebook fields.
 * @returns {{ action, method: "POST"|"DELETE", path: string, body: Record<string,string>, tokenKind: "session"|"capi", pixelId: string|null, target: string }}
 */
export function buildWriteRequest(action, params = {}) {
  switch (action) {
    case "createPixel": {
      requireExactKeys(params, ["businessId", "name"]);
      const businessId = requireId(params.businessId, "Бизнес-менеджер");
      const name = requireName(params.name);
      return { action, method: "POST", path: `${businessId}/adspixels`, body: { name }, tokenKind: "session", pixelId: null, target: businessId };
    }
    case "sharePixel":
    case "unsharePixel": {
      requireExactKeys(params, ["pixelId", "accountId", "businessId"]);
      const pixelId = requireId(params.pixelId, "Пиксель");
      const accountId = requireId(params.accountId, "Кабинет");
      const businessId = requireId(params.businessId, "Бизнес-менеджер");
      return {
        action,
        method: action === "sharePixel" ? "POST" : "DELETE",
        path: `${pixelId}/shared_accounts`,
        body: { account_id: accountId, business: businessId },
        tokenKind: "session",
        pixelId,
        target: `act_${accountId}`,
      };
    }
    case "enableAutoMatching": {
      requireExactKeys(params, ["pixelId", "fields"]);
      const pixelId = requireId(params.pixelId, "Пиксель");
      const fields = Array.isArray(params.fields) ? [...new Set(params.fields.map(String))] : [];
      if (!fields.length) fail("Выберите хотя бы одно поле сопоставления.");
      for (const f of fields) if (!AAM_FIELDS.includes(f)) fail(`Поле сопоставления «${f.slice(0, 20)}» не поддерживается.`);
      return {
        action,
        method: "POST",
        path: pixelId,
        body: { enable_automatic_matching: "true", automatic_matching_fields: JSON.stringify(fields) },
        tokenKind: "session",
        pixelId,
        target: pixelId,
      };
    }
    case "capiTestEvent": {
      requireExactKeys(params, ["pixelId", "testEventCode", "eventData"]);
      const pixelId = requireId(params.pixelId, "Пиксель");
      const testEventCode = requireTestCode(params.testEventCode);
      if (!Array.isArray(params.eventData) || params.eventData.length !== 1) fail("Тестовое событие собрано неверно.");
      return {
        action,
        method: "POST",
        path: `${pixelId}/events`,
        body: { data: JSON.stringify(params.eventData), test_event_code: testEventCode },
        tokenKind: "capi",
        pixelId,
        target: pixelId,
      };
    }
    case "hideComment":
    case "unhideComment": {
      requireExactKeys(params, ["commentId", "pageId"]);
      const commentId = requireCommentId(params.commentId);
      const pageId = requireId(params.pageId, "Страница");
      return {
        action,
        method: "POST",
        path: commentId,
        body: { is_hidden: action === "hideComment" ? "true" : "false" },
        tokenKind: "page",
        pageId,
        pixelId: null,
        target: commentId,
      };
    }
    case "deleteComment": {
      requireExactKeys(params, ["commentId", "pageId"]);
      const commentId = requireCommentId(params.commentId);
      const pageId = requireId(params.pageId, "Страница");
      return { action, method: "DELETE", path: commentId, body: {}, tokenKind: "page", pageId, pixelId: null, target: commentId };
    }
    case "hideIgComment":
    case "unhideIgComment": {
      requireExactKeys(params, ["commentId", "pageId"]);
      const commentId = requireIgCommentId(params.commentId);
      const pageId = requireId(params.pageId, "Страница");
      return {
        action,
        method: "POST",
        path: commentId,
        body: { hide: action === "hideIgComment" ? "true" : "false" },
        tokenKind: "page",
        pageId,
        pixelId: null,
        target: commentId,
      };
    }
    case "deleteIgComment": {
      requireExactKeys(params, ["commentId", "pageId"]);
      const commentId = requireIgCommentId(params.commentId);
      const pageId = requireId(params.pageId, "Страница");
      return { action, method: "DELETE", path: commentId, body: {}, tokenKind: "page", pageId, pixelId: null, target: commentId };
    }
    default:
      fail("Это действие не разрешено. Расширение умеет только: пиксели (создать, привязать/отвязать, сопоставление, тест CAPI) и комментарии Facebook/Instagram (скрыть, показать, удалить).");
  }
  return null; // unreachable
}

/** SHA-256 hex (lowercase) of a string, via WebCrypto. */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Builds the single test event sent by «Тест CAPI». Contains no real user data. */
export async function buildCapiTestEventData(userAgent = "") {
  return [
    {
      event_name: "PageView",
      event_time: Math.floor(Date.now() / 1000),
      action_source: "website",
      event_source_url: "https://example.com/lthelper-test",
      user_data: {
        client_user_agent: String(userAgent || "LThelper").slice(0, 400),
        external_id: [await sha256Hex(crypto.randomUUID())],
      },
    },
  ];
}

/** Facebook's own error text, shortened, for diagnosis. Never contains the token. */
function rawFb(msg) {
  const s = String(msg || "").replace(/EAA[A-Za-z0-9]{20,}/g, "EAA…").trim();
  return s ? ` [FB: ${s.slice(0, 160)}]` : "";
}

/** Masks a token for display / confirmation dialogs. */
export function maskToken(token) {
  const s = String(token || "");
  return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : "•••";
}

/**
 * Executes one allowlisted write. Never retries.
 * @param {string} action
 * @param {object} params friendly params (see buildWriteRequest)
 * @param {{ sessionToken?: string, capiToken?: string, apiVersion?: string, rateLimit?: object, onRateLimit?: Function }} opts
 * @returns {Promise<{ request: object, response: any }>}
 */
export async function executeWrite(action, params, opts = {}) {
  const req = buildWriteRequest(action, params);
  const token = req.tokenKind === "capi" ? opts.capiToken : req.tokenKind === "page" ? opts.pageToken : opts.sessionToken;
  if (!token) {
    fail(
      req.tokenKind === "capi"
        ? "Для этого пикселя не сохранён токен CAPI."
        : req.tokenKind === "page"
          ? "Нет доступа к этой странице: токен страницы не получен. Обновите список страниц."
          : "Нет токена Facebook для активного профиля.",
    );
  }
  const apiVersion = API_VERSION_RE.test(String(opts.apiVersion || "")) ? opts.apiVersion : "v23.0";

  const pausedUntil = Number(opts.rateLimit?.pausedUntil || 0);
  if (pausedUntil > Date.now()) {
    const mins = Math.max(1, Math.ceil((pausedUntil - Date.now()) / 60000));
    throw new GraphApiError("rate limited", { isRateLimit: true, pausedUntil, ruMessage: `Facebook просит сбавить темп — запись отложена (ещё ~${mins} мин).` });
  }

  const body = new URLSearchParams(req.body);
  body.set("access_token", token);
  // DELETE is sent as POST + method=delete (documented Graph API override): parameters in a
  // DELETE request body are not reliably read.
  if (req.method === "DELETE") body.set("method", "delete");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${GRAPH_BASE}/${apiVersion}/${req.path}`, { method: "POST", body, signal: controller.signal });
  } catch {
    throw new GraphApiError("network", { ruMessage: UNKNOWN_DELIVERY_RU, code: "network" });
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new GraphApiError("bad json", { ruMessage: `Facebook ответил (HTTP ${res.status}), но ответ не разобрать. ${UNKNOWN_DELIVERY_RU}` });
  }

  const usage = parseUsageHeaders(res.headers);
  const err = data?.error;
  if ((err && isRateLimitCode(err.code)) || usage.maxUsagePct >= 85) {
    if (typeof opts.onRateLimit === "function") {
      const mins = Math.max(5, Number(usage.regainMinutes) || 5);
      await opts.onRateLimit({ pausedUntil: Date.now() + mins * 60000, reason: `Лимит FB после записи (пауза ${mins} мин)` });
    }
  }
  if (err) {
    const fbMsg = String(err.error_user_msg || err.message || "").slice(0, 300);
    throw new GraphApiError(fbMsg || "write error", {
      code: err.code,
      subcode: err.error_subcode,
      httpStatus: res.status,
      isTokenExpired: Number(err.code) === 190,
      isRateLimit: isRateLimitCode(err.code),
      ruMessage:
        req.tokenKind === "capi" && Number(err.code) === 190
          ? "Токен CAPI неверный или отозван. Создайте новый в Events Manager и сохраните его здесь."
          : /IgComment$/.test(req.action) && Number(err.code) === 190
            ? `Токен страницы недействителен. Обновите список страниц.${rawFb(fbMsg)}`
            : /IgComment$/.test(req.action) && [10, 200, 3].includes(Number(err.code))
              ? `Facebook не дал права на комментарии Instagram (instagram_manage_comments).${rawFb(fbMsg)}`
              : req.tokenKind === "page" && Number(err.code) === 190
                ? "Токен страницы недействителен. Обновите список страниц."
                : req.tokenKind === "page" && [10, 200].includes(Number(err.code))
                  ? `Нет права модерировать комментарии этой страницы (нужна роль модератора/админа).${rawFb(fbMsg)}`
                  : mapGraphErrorRu(err.code, fbMsg),
    });
  }
  return { request: { ...req, body: { ...req.body } }, response: data };
}
