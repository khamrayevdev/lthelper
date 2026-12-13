/**
 * Read-only Facebook Pixel domain helpers.
 *
 * All network access goes through graph.js. This module never performs a
 * Facebook write and never accepts or stores a CAPI token.
 */

import { graphGetAll, graphBatch, GraphApiError } from "./graph.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PIXEL_FIELDS = [
  "id",
  "name",
  "last_fired_time",
  "creation_time",
  "is_unavailable",
  "owner_business{id,name}",
  "enable_automatic_matching",
  "automatic_matching_fields",
].join(",");

function toEpochMs(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      return Math.abs(numeric) < 100_000_000_000 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function normalizeNow(now) {
  const parsed = toEpochMs(now);
  return parsed === null ? Date.now() : parsed;
}

function compareText(a, b) {
  const left = String(a || "").toLocaleLowerCase();
  const right = String(b || "").toLocaleLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Sum hourly Facebook pixel-stat buckets by event for the trailing 24h and 7d.
 *
 * Input bucket shape:
 * `{ start_time, data: [{ value: "PageView", count: 12 }] }`.
 * Numeric timestamps may be Unix seconds or milliseconds; ISO strings work too.
 *
 * @returns {{events: Array<{event: string, count24h: number, count7d: number}>, total24h: number, total7d: number}}
 */
export function aggregatePixelStats(buckets, now = Date.now()) {
  const nowMs = normalizeNow(now);
  const cutoff24h = nowMs - DAY_MS;
  const cutoff7d = nowMs - 7 * DAY_MS;
  const byEvent = new Map();

  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    const bucketTime = toEpochMs(bucket?.start_time);
    if (bucketTime === null || bucketTime < cutoff7d || bucketTime > nowMs) continue;

    for (const row of Array.isArray(bucket?.data) ? bucket.data : []) {
      const event = String(row?.value ?? "").trim();
      const count = Number(row?.count);
      if (!event || !Number.isFinite(count) || count < 0) continue;

      const totals = byEvent.get(event) || { event, count24h: 0, count7d: 0 };
      totals.count7d += count;
      if (bucketTime >= cutoff24h) totals.count24h += count;
      byEvent.set(event, totals);
    }
  }

  const events = Array.from(byEvent.values()).sort(
    (a, b) => b.count24h - a.count24h || b.count7d - a.count7d || compareText(a.event, b.event),
  );

  return {
    events,
    total24h: events.reduce((sum, row) => sum + row.count24h, 0),
    total7d: events.reduce((sum, row) => sum + row.count7d, 0),
  };
}

/**
 * Classify a pixel by the age of its last event.
 * `none`: missing/invalid, `ok`: <1h, `warn`: <24h, `dead`: >=24h.
 */
export function pixelHealth(lastFiredTime, now = Date.now()) {
  const firedAt = toEpochMs(lastFiredTime);
  if (firedAt === null || firedAt <= 0) return "none";

  const age = normalizeNow(now) - firedAt;
  if (age < 60 * 60 * 1000) return "ok";
  if (age < DAY_MS) return "warn";
  return "dead";
}

function numericId(value) {
  const id = String(value ?? "").trim();
  return /^\d{1,25}$/.test(id) ? id : "";
}

function normalizeBusiness(raw) {
  const id = numericId(raw?.id);
  if (!id) return null;
  return { id, name: String(raw?.name || id) };
}

function normalizeAccountNodeId(account) {
  const candidates = [account?.id, account?.accountId];
  for (const candidate of candidates) {
    const digits = numericId(String(candidate ?? "").replace(/^act_/, ""));
    if (digits) return `act_${digits}`;
  }
  return "";
}

function normalizeBool(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function normalizeMatchingFields(value) {
  let fields = value;
  if (typeof fields === "string") {
    try {
      fields = JSON.parse(fields);
    } catch {
      fields = [];
    }
  }
  if (!Array.isArray(fields)) return [];
  return [...new Set(fields.map((field) => String(field || "").trim()).filter(Boolean))];
}

function pickLatestTimestamp(current, candidate) {
  if (candidate === undefined || candidate === null || candidate === "") return current;
  if (current === undefined || current === null || current === "") return candidate;
  const currentMs = toEpochMs(current);
  const candidateMs = toEpochMs(candidate);
  if (currentMs === null) return candidateMs === null ? current : candidate;
  if (candidateMs === null) return current;
  return candidateMs > currentMs ? candidate : current;
}

function createPixel(raw, fallbackBusiness = null) {
  const id = numericId(raw?.id);
  if (!id) return null;
  const explicitOwner = normalizeBusiness(raw?.owner_business);
  const ownerBusiness = explicitOwner || fallbackBusiness || null;
  return {
    id,
    name: String(raw?.name || id),
    lastFiredTime: raw?.last_fired_time ?? null,
    creationTime: raw?.creation_time ?? null,
    isUnavailable: normalizeBool(raw?.is_unavailable),
    ownerBusiness,
    enableAutomaticMatching: normalizeBool(raw?.enable_automatic_matching),
    automaticMatchingFields: normalizeMatchingFields(raw?.automatic_matching_fields),
    accountIds: new Set(),
  };
}

function mergePixel(pixel, raw, fallbackBusiness = null) {
  const explicitOwner = normalizeBusiness(raw?.owner_business);
  if (explicitOwner) pixel.ownerBusiness = explicitOwner;
  else if (!pixel.ownerBusiness && fallbackBusiness) pixel.ownerBusiness = fallbackBusiness;

  const incomingName = String(raw?.name || "").trim();
  if (incomingName && (!pixel.name || pixel.name === pixel.id)) pixel.name = incomingName;
  pixel.lastFiredTime = pickLatestTimestamp(pixel.lastFiredTime, raw?.last_fired_time);
  if (!pixel.creationTime && raw?.creation_time) pixel.creationTime = raw.creation_time;
  pixel.isUnavailable = pixel.isUnavailable || normalizeBool(raw?.is_unavailable);
  pixel.enableAutomaticMatching = pixel.enableAutomaticMatching || normalizeBool(raw?.enable_automatic_matching);
  pixel.automaticMatchingFields = [
    ...new Set([...pixel.automaticMatchingFields, ...normalizeMatchingFields(raw?.automatic_matching_fields)]),
  ];
}

function upsertPixel(pixelMap, raw, { fallbackBusiness = null, accountId = "" } = {}) {
  const id = numericId(raw?.id);
  if (!id) return;
  let pixel = pixelMap.get(id);
  if (!pixel) {
    pixel = createPixel(raw, fallbackBusiness);
    if (!pixel) return;
    pixelMap.set(id, pixel);
  } else {
    mergePixel(pixel, raw, fallbackBusiness);
  }
  if (accountId) pixel.accountIds.add(accountId);
}

function isFatalGraphError(error) {
  return error instanceof GraphApiError && (error.isTokenExpired || error.isRateLimit);
}

async function rowsFromBatchResponse(response, graphOpts) {
  const rows = Array.isArray(response?.data?.data) ? [...response.data.data] : [];
  const nextUrl = response?.data?.paging?.next;
  if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
    try {
      rows.push(...(await graphGetAll(nextUrl, {}, graphOpts)));
    } catch (error) {
      if (isFatalGraphError(error)) throw error;
      // Keep the successfully fetched first page when a later page is unavailable.
    }
  }
  return rows;
}

function normalizeLinkedAccount(raw) {
  const accountId = numericId(raw?.account_id) || numericId(String(raw?.id || "").replace(/^act_/, ""));
  if (!accountId) return null;
  return {
    id: `act_${accountId}`,
    accountId,
    name: String(raw?.name || `act_${accountId}`),
  };
}

/**
 * Load businesses and all visible pixels for an active Facebook profile.
 *
 * Stable normalized item shape:
 * `{ id, name, lastFiredTime, creationTime, isUnavailable,
 *    ownerBusiness: {id,name}|null, businessId, businessName,
 *    enableAutomaticMatching, automaticMatchingFields,
 *    accountIds: ["act_..."], linkedAccounts: [{id,accountId,name}],
 *    events: [{event,count24h,count7d}], total24h, total7d, health,
 *    statsLoaded, linkedAccountsLoaded }`.
 */
export async function loadPixels(token, { accounts = [], apiVersion, rateLimit, onRateLimit, now = Date.now() } = {}) {
  const nowMs = normalizeNow(now);
  const graphOpts = { token, apiVersion, rateLimit, onRateLimit };

  const rawBusinesses = await graphGetAll("me/businesses", { fields: "id,name", limit: 100 }, graphOpts);
  const businessMap = new Map();
  for (const raw of rawBusinesses) {
    const business = normalizeBusiness(raw);
    if (business && !businessMap.has(business.id)) businessMap.set(business.id, business);
  }
  const businesses = Array.from(businessMap.values()).sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.id, b.id),
  );

  const pixelMap = new Map();
  for (const business of businesses) {
    try {
      const rawPixels = await graphGetAll(`${business.id}/adspixels`, { fields: PIXEL_FIELDS, limit: 200 }, graphOpts);
      for (const raw of rawPixels) upsertPixel(pixelMap, raw, { fallbackBusiness: business });
    } catch (error) {
      if (isFatalGraphError(error)) throw error;
      // Access can differ between businesses; continue with the businesses we can read.
    }
  }

  const eligibleAccounts = (Array.isArray(accounts) ? accounts : [])
    .filter((account) => Number(account?.status) !== 101)
    .map((account) => normalizeAccountNodeId(account))
    .filter(Boolean);
  const uniqueAccountIds = [...new Set(eligibleAccounts)];
  const accountRequests = uniqueAccountIds.map((accountId) => ({
    key: accountId,
    relativeUrl: `${accountId}/adspixels?fields=${encodeURIComponent(PIXEL_FIELDS)}&limit=100`,
  }));
  const accountResponses = await graphBatch(accountRequests, graphOpts);
  for (const response of accountResponses) {
    if (!response.ok) continue;
    const rows = await rowsFromBatchResponse(response, graphOpts);
    for (const raw of rows) upsertPixel(pixelMap, raw, { accountId: response.key });
  }

  const pixels = Array.from(pixelMap.values());

  const linkedRequests = pixels
    .filter((pixel) => pixel.ownerBusiness?.id)
    .map((pixel) => ({
      key: pixel.id,
      relativeUrl: `${pixel.id}/shared_accounts?business=${encodeURIComponent(
        pixel.ownerBusiness.id,
      )}&fields=id,account_id,name&limit=200`,
    }));
  const linkedResponses = await graphBatch(linkedRequests, graphOpts);
  const linkedByPixel = new Map();
  const linkedLoaded = new Set();
  for (const response of linkedResponses) {
    if (!response.ok) continue;
    linkedLoaded.add(response.key);
    const rows = await rowsFromBatchResponse(response, graphOpts);
    const accountsById = new Map();
    for (const raw of rows) {
      const linked = normalizeLinkedAccount(raw);
      if (linked && !accountsById.has(linked.id)) accountsById.set(linked.id, linked);
    }
    linkedByPixel.set(
      response.key,
      Array.from(accountsById.values()).sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id)),
    );
  }

  const startTime = Math.floor((nowMs - 7 * DAY_MS) / 1000);
  const statsRequests = pixels.map((pixel) => ({
    key: pixel.id,
    relativeUrl: `${pixel.id}/stats?aggregation=event&start_time=${startTime}`,
  }));
  const statsResponses = await graphBatch(statsRequests, graphOpts);
  const statsByPixel = new Map();
  const statsLoaded = new Set();
  for (const response of statsResponses) {
    if (!response.ok) continue;
    statsLoaded.add(response.key);
    statsByPixel.set(
      response.key,
      aggregatePixelStats(Array.isArray(response.data?.data) ? response.data.data : [], nowMs),
    );
  }

  const items = pixels
    .map((pixel) => {
      const stats = statsByPixel.get(pixel.id) || {
        events: [],
        total24h: 0,
        total7d: 0,
      };
      const ownerBusiness = pixel.ownerBusiness ? { id: pixel.ownerBusiness.id, name: pixel.ownerBusiness.name } : null;
      return {
        id: pixel.id,
        name: pixel.name,
        lastFiredTime: pixel.lastFiredTime,
        creationTime: pixel.creationTime,
        isUnavailable: pixel.isUnavailable,
        ownerBusiness,
        businessId: ownerBusiness?.id || "",
        businessName: ownerBusiness?.name || "",
        enableAutomaticMatching: pixel.enableAutomaticMatching,
        automaticMatchingFields: [...pixel.automaticMatchingFields],
        accountIds: Array.from(pixel.accountIds).sort(compareText),
        linkedAccounts: linkedByPixel.get(pixel.id) || [],
        events: stats.events,
        total24h: stats.total24h,
        total7d: stats.total7d,
        health: pixelHealth(pixel.lastFiredTime, nowMs),
        statsLoaded: statsLoaded.has(pixel.id),
        linkedAccountsLoaded: linkedLoaded.has(pixel.id),
      };
    })
    .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));

  return { at: nowMs, businesses, items };
}
