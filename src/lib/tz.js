/**
 * LThelper — report timezone helpers.
 *
 * Facebook reports a day in the AD ACCOUNT's timezone. To show spend for a day in another zone
 * (account UTC−8, report UTC+5), the account days that the report window fully covers are
 * fetched as one aggregate, and the account days it only partly covers are fetched hour by hour
 * (hourly_stats_aggregated_by_advertiser_time_zone) and filtered to the window.
 */

/** Zones offered in the UI. "" = each account's own timezone (Facebook default). */
export const REPORT_TIMEZONES = [
  { id: "", label: "Часовой пояс кабинета" },
  { id: "Asia/Tashkent", label: "UTC+5 — Ташкент" },
  { id: "Europe/Moscow", label: "UTC+3 — Москва" },
  { id: "Asia/Almaty", label: "UTC+5 — Алматы" },
  { id: "Europe/Kyiv", label: "UTC+2/+3 — Киев" },
  { id: "Asia/Dubai", label: "UTC+4 — Дубай" },
  { id: "Europe/Istanbul", label: "UTC+3 — Стамбул" },
  { id: "UTC", label: "UTC" },
  { id: "Europe/Berlin", label: "UTC+1/+2 — Берлин" },
  { id: "America/New_York", label: "UTC−5/−4 — Нью-Йорк" },
  { id: "America/Los_Angeles", label: "UTC−8/−7 — Лос-Анджелес" },
  { id: "Asia/Bangkok", label: "UTC+7 — Бангкок" },
  { id: "Asia/Kolkata", label: "UTC+5:30 — Индия" },
];

const offsetFormats = new Map();

/** Offset of a timezone from UTC in minutes at a given instant (UTC+5 → 300). */
export function tzOffsetMin(timeZone, at = Date.now()) {
  const date = new Date(at);
  try {
    let format = offsetFormats.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat("en-US", { timeZone: timeZone || undefined, timeZoneName: "longOffset" });
      offsetFormats.set(timeZone, format);
    }
    const part = format
      .formatToParts(date)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = String(part || "").match(/GMT([+-])(\d{1,2}):?(\d{2})?/);
    if (!m) return 0; // "GMT" = UTC
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
  } catch {
    return -date.getTimezoneOffset();
  }
}

/** Calendar date ("YYYY-MM-DD") and hour of an instant in a timezone. */
export function zonedParts(ms, timeZone) {
  const shifted = new Date(ms + tzOffsetMin(timeZone, ms) * 60000);
  return { ymd: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours() };
}

/** UTC instant of `ymd` `hour`:00 local time in a timezone (DST-safe). */
export function zonedToUtc(ymd, hour, timeZone) {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour);
  const off = tzOffsetMin(timeZone, guess);
  let t = guess - off * 60000;
  const off2 = tzOffsetMin(timeZone, t);
  if (off2 !== off) t = guess - off2 * 60000;
  return t;
}

/** Date `days` before `ymd`. */
export function shiftYmd(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10);
}

/** [start, end) instants of a period in the report timezone. */
export function reportWindow(period, timeZone, now = Date.now()) {
  const today = zonedParts(now, timeZone).ymd;
  const startOf = (ymd) => zonedToUtc(ymd, 0, timeZone);
  switch (period) {
    case "today":
      return { start: startOf(today), end: now };
    case "yesterday":
      return { start: startOf(shiftYmd(today, 1)), end: startOf(today) };
    case "last_7d":
      return { start: startOf(shiftYmd(today, 6)), end: now };
    case "last_30d":
      return { start: startOf(shiftYmd(today, 29)), end: now };
    default:
      return null;
  }
}

/**
 * What to request for one account and period. null = the report zone matches the account zone
 * (use the normal query). Otherwise: `full` — account dates fully inside the window (one aggregate
 * query), `hourly` — partly covered account dates (hourly breakdown, filtered by [start, end)).
 */
export function planTzQueries(period, reportTz, accountTz, now = Date.now()) {
  if (!reportTz) return null;
  const win = reportWindow(period, reportTz, now);
  if (!win) return null;
  const { start, end } = win;
  if (tzOffsetMin(reportTz, start) === tzOffsetMin(accountTz, start) && tzOffsetMin(reportTz, end) === tzOffsetMin(accountTz, end)) {
    return null;
  }
  const first = zonedParts(start, accountTz).ymd;
  const last = zonedParts(end - 1, accountTz).ymd;
  const firstPartial = zonedToUtc(first, 0, accountTz) !== start;
  // A window ending "now" covers everything the last account day has so far; a fixed end (yesterday) cuts it.
  const lastPartial = end < now && zonedToUtc(shiftYmd(last, -1), 0, accountTz) !== end;

  const hourly = [];
  if (firstPartial) hourly.push(first);
  if (lastPartial && !(firstPartial && last === first)) hourly.push(last);
  const since = firstPartial ? shiftYmd(first, -1) : first;
  const until = lastPartial ? shiftYmd(last, 1) : last;
  return { start, end, full: since <= until ? { since, until } : null, hourly };
}

/**
 * Yesterday from 00:00 to this same clock time, in the report zone (or the account's own).
 * Read by account hours: rows from `splitAt` on are the hour still in progress, counted by `share`.
 * `key` changes once an hour, so the rows can be reused until then.
 */
export function planSameHour(reportTz, accountTz, now = Date.now()) {
  const zone = reportTz || accountTz;
  const { ymd, hour } = zonedParts(now, zone);
  const yesterday = shiftYmd(ymd, 1);
  const start = zonedToUtc(yesterday, 0, zone);
  const cutoff = zonedToUtc(yesterday, hour, zone) + (now - zonedToUtc(ymd, hour, zone));
  const last = zonedParts(cutoff, accountTz);
  const splitAt = zonedToUtc(last.ymd, last.hour, accountTz);
  const first = zonedParts(start, accountTz).ymd;
  return {
    start,
    cutoff,
    splitAt,
    end: splitAt + 3600000,
    share: (cutoff - splitAt) / 3600000,
    full: null,
    hourly: first === last.ymd ? [first] : [first, last.ymd],
    key: `${start}:${splitAt}`,
  };
}

/** Hour (0–23) of an hourly_stats_aggregated_by_advertiser_time_zone value ("13:00:00 - 13:59:59"). */
export function parseHourBucket(value) {
  const m = String(value || "").match(/^(\d{1,2}):/);
  return m ? Number(m[1]) : null;
}

/** Adds one insights row into an accumulator (spend, impressions, clicks, actions, action_values). */
export function addInsightRow(acc, row) {
  acc.spend = (Number(acc.spend) || 0) + (Number(row.spend) || 0);
  acc.impressions = (Number(acc.impressions) || 0) + (Number(row.impressions) || 0);
  acc.clicks = (Number(acc.clicks) || 0) + (Number(row.clicks) || 0);
  for (const field of ["actions", "action_values"]) {
    const map = new Map((acc[field] || []).map((a) => [a.action_type, Number(a.value) || 0]));
    for (const a of Array.isArray(row[field]) ? row[field] : []) {
      if (!a?.action_type) continue;
      map.set(a.action_type, (map.get(a.action_type) || 0) + (Number(a.value) || 0));
    }
    acc[field] = [...map.entries()].map(([action_type, value]) => ({ action_type, value: String(value) }));
  }
  if (row.campaign_id && !acc.campaign_id) {
    acc.campaign_id = row.campaign_id;
    acc.campaign_name = row.campaign_name;
  }
  return acc;
}

/** Elapsed share (0–1) of the current day in a timezone, for the spend forecast. */
export function dayElapsedShare(timeZone, now = Date.now()) {
  const { ymd } = zonedParts(now, timeZone);
  return Math.max(0, Math.min(1, (now - zonedToUtc(ymd, 0, timeZone)) / 86400000));
}
