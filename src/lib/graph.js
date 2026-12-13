/**
 * Read-only Facebook Graph API client (v23.0).
 * Supports GET, paged GET, batch (<=50 GET items), rate-limit header parsing,
 * automatic backoff pause, and RU error mapping.
 */

const GRAPH_BASE = "https://graph.facebook.com";
const DEFAULT_API_VERSION = "v23.0";
const DEFAULT_TIMEOUT_MS = 10000;
const RATE_LIMIT_THRESHOLD_PCT = 85;
const MIN_PAUSE_MINUTES = 5;

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

export class GraphApiError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = "GraphApiError";
    this.code = opts.code ?? null;
    this.subcode = opts.subcode ?? null;
    this.httpStatus = opts.httpStatus ?? null;
    this.ruMessage = opts.ruMessage || message;
    this.isRateLimit = Boolean(opts.isRateLimit);
    this.isTokenExpired = Boolean(opts.isTokenExpired);
    this.regainMinutes = opts.regainMinutes ?? 0;
    this.pausedUntil = opts.pausedUntil ?? 0;
  }
}

export function isRateLimitCode(code) {
  const n = Number(code);
  if (!Number.isFinite(n)) return false;
  return RATE_LIMIT_CODES.has(n) || (n >= 80000 && n <= 80014);
}

export function mapGraphErrorRu(code, fallbackMessage = "") {
  const n = Number(code);
  if (n === 190) {
    return "Токен Facebook истёк или был отозван. Перехватите или вставьте новый токен.";
  }
  if (isRateLimitCode(n)) {
    return "Достигнут лимит запросов Facebook API. Запросы временно поставлены на паузу.";
  }
  if (n === 10 || n === 200 || n === 294) {
    return "Недостаточно прав у токена (ads_read / ads_management).";
  }
  if (n === 100) {
    return "Некорректные параметры запроса к Graph API.";
  }
  if (n === 1 || n === 2) {
    return "Временный сбой серверов Facebook. Повторите через минуту.";
  }
  if (n === 2635 || n === 2646) {
    return "Эта версия Graph API устарела или недоступна.";
  }
  return fallbackMessage ? `Ошибка Facebook API (${n || "—"}): ${fallbackMessage}` : "Ошибка запроса к Facebook API.";
}

function safeJsonParse(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Inspect FB rate-limit headers and return { maxUsagePct, regainMinutes, source }.
 */
export function parseUsageHeaders(headers) {
  if (!headers || typeof headers.get !== "function") {
    return { maxUsagePct: 0, regainMinutes: 0, source: "" };
  }

  let maxUsagePct = 0;
  let regainMinutes = 0;
  let source = "";

  const bucRaw = headers.get("x-business-use-case-usage");
  const buc = safeJsonParse(bucRaw);
  if (buc && typeof buc === "object") {
    for (const entries of Object.values(buc)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const vals = [entry?.call_count, entry?.total_cputime, entry?.total_time];
        for (const v of vals) {
          const num = Number(v);
          if (Number.isFinite(num) && num > maxUsagePct) {
            maxUsagePct = num;
            source = "x-business-use-case-usage";
          }
        }
        const regain = Number(entry?.estimated_time_to_regain_access);
        if (Number.isFinite(regain) && regain > regainMinutes) {
          regainMinutes = regain;
        }
      }
    }
  }

  const appRaw = headers.get("x-app-usage");
  const app = safeJsonParse(appRaw);
  if (app && typeof app === "object") {
    for (const key of ["call_count", "total_cputime", "total_time"]) {
      const num = Number(app[key]);
      if (Number.isFinite(num) && num > maxUsagePct) {
        maxUsagePct = num;
        source = "x-app-usage";
      }
    }
  }

  const accRaw = headers.get("x-ad-account-usage");
  const acc = safeJsonParse(accRaw);
  if (acc && typeof acc === "object") {
    const pct = Number(acc.acc_id_util_pct);
    if (Number.isFinite(pct) && pct > maxUsagePct) {
      maxUsagePct = pct;
      source = "x-ad-account-usage";
    }
    const resetSec = Number(acc.reset_time_duration);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const mins = Math.ceil(resetSec / 60);
      if (mins > regainMinutes) regainMinutes = mins;
    }
  }

  return { maxUsagePct, regainMinutes, source };
}

function assertNotRateLimited(rateLimit) {
  const pausedUntil = Number(rateLimit?.pausedUntil || 0);
  if (pausedUntil > Date.now()) {
    const minsLeft = Math.max(1, Math.ceil((pausedUntil - Date.now()) / 60000));
    throw new GraphApiError(`Rate limit active (${minsLeft} min left)`, {
      isRateLimit: true,
      pausedUntil,
      regainMinutes: minsLeft,
      ruMessage: `Пауза из-за лимитов Facebook API (ещё ~${minsLeft} мин).`,
    });
  }
}

async function handleRateLimitIfNeeded(usage, errorObj, onRateLimit) {
  const errorCode = Number(errorObj?.code);
  const hitByCode = isRateLimitCode(errorCode);
  const hitByHeader = usage.maxUsagePct >= RATE_LIMIT_THRESHOLD_PCT;

  if (!hitByCode && !hitByHeader) return null;

  const regainMinutes = Math.max(MIN_PAUSE_MINUTES, Number(usage.regainMinutes) || MIN_PAUSE_MINUTES);
  const pausedUntil = Date.now() + regainMinutes * 60 * 1000;
  const reason = hitByCode
    ? `Ошибка лимита FB #${errorCode} (пауза ${regainMinutes} мин)`
    : `Нагрузка API ${Math.round(usage.maxUsagePct)}% (пауза ${regainMinutes} мин)`;

  if (typeof onRateLimit === "function") {
    await onRateLimit({ pausedUntil, reason, usagePct: usage.maxUsagePct, code: errorCode || null });
  }
  return { pausedUntil, regainMinutes, reason };
}

async function fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new GraphApiError("Request timeout", {
        ruMessage: "Facebook не ответил вовремя (таймаут запроса).",
      });
    }
    throw new GraphApiError(err?.message || "Network error", {
      ruMessage: "Нет соединения с graph.facebook.com.",
    });
  } finally {
    clearTimeout(timer);
  }
}

function buildGraphUrl(pathOrUrl, params = {}, token = "", apiVersion = DEFAULT_API_VERSION) {
  let url;
  if (/^https:\/\/graph\.facebook\.com\//i.test(pathOrUrl)) {
    url = new URL(pathOrUrl);
  } else {
    const cleanPath = String(pathOrUrl || "").replace(/^\/+/, "");
    url = new URL(`${GRAPH_BASE}/${apiVersion}/${cleanPath}`);
  }
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
  }
  if (token && !url.searchParams.has("access_token")) {
    url.searchParams.set("access_token", token);
  }
  return url.toString();
}

/**
 * Single read-only GET request to Graph API.
 */
export async function graphGet(path, params = {}, opts = {}) {
  const {
    token,
    apiVersion = DEFAULT_API_VERSION,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rateLimit,
    onRateLimit,
  } = opts;

  if (!token) {
    throw new GraphApiError("Missing token", {
      code: 190,
      isTokenExpired: true,
      ruMessage: "Не указан токен Facebook.",
    });
  }

  assertNotRateLimited(rateLimit);

  const url = buildGraphUrl(path, params, token, apiVersion);
  const res = await fetchWithTimeout(url, { method: "GET" }, timeoutMs);
  const usage = parseUsageHeaders(res.headers);
  const text = await res.text();
  const data = safeJsonParse(text);

  if (data?.error) {
    const rl = await handleRateLimitIfNeeded(usage, data.error, onRateLimit);
    const code = Number(data.error.code);
    throw new GraphApiError(data.error.message || "Graph error", {
      code,
      subcode: data.error.error_subcode ?? null,
      httpStatus: res.status,
      isTokenExpired: code === 190,
      isRateLimit: Boolean(rl) || isRateLimitCode(code),
      regainMinutes: rl?.regainMinutes || 0,
      pausedUntil: rl?.pausedUntil || 0,
      ruMessage: rl?.reason || mapGraphErrorRu(code, data.error.message),
    });
  }

  if (usage.maxUsagePct >= RATE_LIMIT_THRESHOLD_PCT) {
    await handleRateLimitIfNeeded(usage, null, onRateLimit);
  }

  if (!res.ok) {
    throw new GraphApiError(`HTTP ${res.status}`, {
      httpStatus: res.status,
      ruMessage: `Ошибка сервера Facebook (HTTP ${res.status}).`,
    });
  }

  if (!data) {
    throw new GraphApiError("Invalid JSON response", {
      ruMessage: "Некорректный ответ от Facebook API.",
    });
  }

  return data;
}

/**
 * Paged GET request collecting `data` items across pages.
 */
export async function graphGetAll(path, params = {}, opts = {}) {
  const maxPages = opts.maxPages ?? 50;
  const items = [];
  let pageUrl = path;
  let pageParams = params;

  for (let page = 0; page < maxPages; page++) {
    const res = await graphGet(pageUrl, pageParams, opts);
    if (Array.isArray(res?.data)) {
      items.push(...res.data);
    }
    const nextUrl = res?.paging?.next;
    if (!nextUrl || !/^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
      break;
    }
    pageUrl = nextUrl;
    pageParams = {};
  }

  return items;
}

/** Batches in flight at once, across all callers. */
const MAX_PARALLEL_BATCHES = 4;
let batchesInFlight = 0;
const batchQueue = [];

async function withBatchSlot(fn) {
  if (batchesInFlight >= MAX_PARALLEL_BATCHES) await new Promise((resolve) => batchQueue.push(resolve));
  else batchesInFlight += 1;
  try {
    return await fn();
  } finally {
    const next = batchQueue.shift();
    if (next) next(); // the slot passes on
    else batchesInFlight -= 1;
  }
}

/**
 * Execute up to 50 read-only GET subrequests per Graph API batch call.
 * @param {Array<{ key?: string, relativeUrl: string }>} requests
 * @returns {Promise<Array<{ key: string, ok: boolean, code: number, data: any, error: GraphApiError|null }>>}
 */
export async function graphBatch(requests, opts = {}) {
  const {
    token,
    apiVersion = DEFAULT_API_VERSION,
    timeoutMs = 15000,
    rateLimit,
    onRateLimit,
  } = opts;

  if (!Array.isArray(requests) || requests.length === 0) return [];
  if (!token) {
    throw new GraphApiError("Missing token", {
      code: 190,
      isTokenExpired: true,
      ruMessage: "Не указан токен Facebook.",
    });
  }

  // Batches run in parallel (see MAX_PARALLEL_BATCHES). The first error stops the ones not sent yet.
  const CHUNK = 50;
  const chunks = [];
  for (let i = 0; i < requests.length; i += CHUNK) chunks.push({ offset: i, items: requests.slice(i, i + CHUNK) });
  const out = new Array(chunks.length);
  let failure = null;

  const runChunk = async (i, chunk) => {
    const results = [];
    assertNotRateLimited(rateLimit);
    const batchPayload = chunk.map((item) => ({
      method: "GET",
      relative_url: String(item.relativeUrl || "").replace(/^\/+/, ""),
    }));

    const body = new URLSearchParams();
    body.set("access_token", token);
    body.set("include_headers", "false");
    body.set("batch", JSON.stringify(batchPayload));

    const res = await fetchWithTimeout(
      `${GRAPH_BASE}/${apiVersion}/`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      timeoutMs
    );

    const usage = parseUsageHeaders(res.headers);
    const text = await res.text();
    const parsed = safeJsonParse(text);

    if (parsed && !Array.isArray(parsed) && parsed.error) {
      const rl = await handleRateLimitIfNeeded(usage, parsed.error, onRateLimit);
      const code = Number(parsed.error.code);
      throw new GraphApiError(parsed.error.message || "Batch error", {
        code,
        subcode: parsed.error.error_subcode ?? null,
        httpStatus: res.status,
        isTokenExpired: code === 190,
        isRateLimit: Boolean(rl) || isRateLimitCode(code),
        regainMinutes: rl?.regainMinutes || 0,
        pausedUntil: rl?.pausedUntil || 0,
        ruMessage: rl?.reason || mapGraphErrorRu(code, parsed.error.message),
      });
    }

    if (usage.maxUsagePct >= RATE_LIMIT_THRESHOLD_PCT) {
      const rl = await handleRateLimitIfNeeded(usage, null, onRateLimit);
      if (rl && rateLimit) {
        rateLimit.pausedUntil = rl.pausedUntil;
        rateLimit.reason = rl.reason;
      }
    }

    if (!res.ok || !Array.isArray(parsed)) {
      throw new GraphApiError(`Batch HTTP ${res.status}`, {
        httpStatus: res.status,
        ruMessage: `Ошибка пакетного запроса Facebook (HTTP ${res.status}).`,
      });
    }

    let fatalTokenError = null;
    let fatalRateLimitError = null;

    for (let j = 0; j < chunk.length; j++) {
      const reqItem = chunk[j];
      const rawResp = parsed[j];
      const key = reqItem.key ?? String(i + j);
      const httpCode = Number(rawResp?.code || 0);
      const itemBody = typeof rawResp?.body === "string" ? safeJsonParse(rawResp.body) : rawResp?.body;

      if (httpCode >= 200 && httpCode < 300 && itemBody && !itemBody.error) {
        results.push({ key, ok: true, code: httpCode, data: itemBody, error: null });
        continue;
      }

      const errObj = itemBody?.error;
      const errCode = Number(errObj?.code);
      const apiErr = new GraphApiError(errObj?.message || `Item HTTP ${httpCode}`, {
        code: errCode || null,
        subcode: errObj?.error_subcode ?? null,
        httpStatus: httpCode,
        isTokenExpired: errCode === 190,
        isRateLimit: isRateLimitCode(errCode),
        ruMessage: mapGraphErrorRu(errCode, errObj?.message),
      });

      if (errCode === 190 && !fatalTokenError) {
        fatalTokenError = apiErr;
      }
      if (isRateLimitCode(errCode) && !fatalRateLimitError) {
        const rl = await handleRateLimitIfNeeded(usage, errObj, onRateLimit);
        if (rl) {
          apiErr.pausedUntil = rl.pausedUntil;
          apiErr.regainMinutes = rl.regainMinutes;
          apiErr.ruMessage = rl.reason;
        }
        fatalRateLimitError = apiErr;
      }

      results.push({ key, ok: false, code: httpCode, data: itemBody, error: apiErr });
    }

    if (fatalTokenError) throw fatalTokenError;
    if (fatalRateLimitError) throw fatalRateLimitError;
    return results;
  };

  await Promise.all(
    chunks.map(({ offset, items }, idx) =>
      withBatchSlot(async () => {
        if (failure) return;
        try {
          out[idx] = await runChunk(offset, items);
        } catch (err) {
          failure = failure || err;
        }
      })
    )
  );
  if (failure) throw failure;
  return out.flat();
}
