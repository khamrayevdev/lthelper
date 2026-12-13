/**
 * Creative ranking helpers: the same creative launched in many accounts is one row.
 */

const COPY_SUFFIX_RE = /\s*[-–—]\s*(copy|копия)(\s*\(?\d+\)?)?$/i;

/** Ad name without Ads Manager's «- Copy» / «— копия» endings: "01 - Copy 2" → "01". */
export function creativeName(adName) {
  let s = String(adName || "").replace(/\s+/g, " ").trim();
  while (COPY_SUFFIX_RE.test(s)) {
    const next = s.replace(COPY_SUFFIX_RE, "").trim();
    if (!next) break; // the name is only a suffix: keep it
    s = next;
  }
  return s;
}

/**
 * Group key. The type is part of it: "01" of PWA and "01" of NUTRA are different creatives
 * and count different conversions. "1", "01" and "001" stay separate names.
 */
export function creativeKey(adName, verticalId) {
  return `${verticalId || "none"}|${creativeName(adName).toLowerCase()}`;
}

/** What each group consists of: Map key → { ads, accountIds, topAdIds (by spend, at most 3) }. */
export function creativeGroups(items) {
  const groups = new Map();
  for (const { raw, metrics, verticalId } of items || []) {
    if (!raw?.ad_id) continue;
    const key = creativeKey(raw.ad_name || raw.ad_id, verticalId);
    if (!groups.has(key)) groups.set(key, { spendByAd: new Map(), accounts: new Set() });
    const g = groups.get(key);
    g.spendByAd.set(raw.ad_id, (g.spendByAd.get(raw.ad_id) || 0) + (Number(metrics?.spendUsd) || 0));
    g.accounts.add(raw.accountId);
  }
  return new Map(
    [...groups].map(([key, g]) => [
      key,
      {
        ads: g.spendByAd.size,
        accountIds: [...g.accounts],
        topAdIds: [...g.spendByAd].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id),
      },
    ]),
  );
}
