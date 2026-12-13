/**
 * LThelper — read side of comment moderation (no writes here; writes go through fbWrite.js).
 *
 * Ads → their posts (creative.effective_object_story_id = "<pageId>_<postId>") → comments.
 * Comments are read with the PAGE token from me/accounts. Page tokens never leave the background
 * worker and are not persisted.
 *
 * Instagram placements: an ad's Instagram comments live on a separate IG media
 * (creative.effective_instagram_media_id) — also when no Instagram account is connected and the
 * ad runs from the page itself (page-backed Instagram account). They are read from <media>/comments.
 */

import { graphGet, graphGetAll, graphBatch, GraphApiError } from "./graph.js";

export const PAGE_PERMISSIONS = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_engagement",
  "instagram_basic",
  "instagram_manage_comments",
];

const COMMENT_FIELDS = "id,message,created_time,from{id,name},is_hidden,can_hide,can_remove,comment_count,permalink_url";
const AD_FIELDS = "id,name,effective_status,campaign{id,name},creative{effective_object_story_id,effective_instagram_media_id}";
const IG_COMMENT_FIELDS = "id,text,timestamp,username,from{id,username},hidden,like_count";
const IG_COMMENT_FIELDS_MIN = "id,text,timestamp,username,hidden";
const IG_MEDIA_RE = /^\d{6,25}$/;
const MAX_COMMENTS_PER_POST = 500;

/** Which page permissions the token has, and the pages it can act on (with page tokens). */
export async function checkPageAccess(token, opts = {}) {
  const permissions = Object.fromEntries(PAGE_PERMISSIONS.map((p) => [p, false]));
  try {
    const res = await graphGet("me/permissions", {}, { ...opts, token });
    for (const p of Array.isArray(res?.data) ? res.data : []) {
      if (p?.permission in permissions) permissions[p.permission] = p.status === "granted";
    }
  } catch (err) {
    if (err instanceof GraphApiError && (err.isTokenExpired || err.isRateLimit)) throw err;
    // Some tokens cannot read me/permissions: the pages list below is the real test.
  }

  let pages = [];
  let pagesError = "";
  try {
    const rows = await graphGetAll("me/accounts", { fields: "id,name,access_token,tasks", limit: 100 }, { ...opts, token, maxPages: 10 });
    pages = rows
      .filter((r) => r?.id)
      .map((r) => ({
        id: String(r.id),
        name: String(r.name || r.id),
        token: typeof r.access_token === "string" ? r.access_token : "",
        tasks: Array.isArray(r.tasks) ? r.tasks.map(String) : [],
        igAccountId: "",
      }));
  } catch (err) {
    if (err instanceof GraphApiError && (err.isTokenExpired || err.isRateLimit)) throw err;
    pagesError = err instanceof GraphApiError ? err.ruMessage : String(err?.message || err);
  }

  // Separate call: if Facebook refuses these fields, the page list itself must keep working.
  let igLinkError = "";
  if (pages.length) {
    try {
      const rows = await graphGetAll(
        "me/accounts",
        { fields: "id,instagram_business_account,connected_instagram_account", limit: 100 },
        { ...opts, token, maxPages: 10 },
      );
      const linked = new Map(rows.map((r) => [String(r?.id), linkedInstagramId(r)]));
      for (const p of pages) p.igAccountId = linked.get(p.id) || "";
    } catch (err) {
      if (err instanceof GraphApiError && (err.isTokenExpired || err.isRateLimit)) throw err;
      igLinkError = graphErrorText(err);
    }
  }
  return { permissions, pages, pagesError, igLinkError };
}

/** Id of the Instagram account connected to a page, or "". */
export function linkedInstagramId(row) {
  const id = String(row?.instagram_business_account?.id || row?.connected_instagram_account?.id || "");
  return /^\d{1,25}$/.test(id) ? id : "";
}

export const IG_NOT_LINKED_RU = "К странице не подключён Instagram-аккаунт: комментарии Instagram можно только читать.";

/** Instagram comments can be hidden / deleted only when the page has its own Instagram account. */
export function canModerateInstagram(page) {
  return Boolean(page?.token && page?.igAccountId);
}

/** Can this page's comments be moderated with its token? */
/**
 * New Pages Experience pages (often named like a person) report tasks as PROFILE_PLUS_MODERATE,
 * PROFILE_PLUS_FULL_CONTROL, … — the same roles with a prefix.
 */
export function normalizeTask(task) {
  return String(task || "").toUpperCase().replace(/^PROFILE_PLUS_/, "");
}

const MODERATION_TASKS = new Set(["MODERATE", "MANAGE", "FULL_CONTROL", "FACEBOOK_ACCESS"]);

export function canModeratePage(page) {
  if (!page?.token) return false;
  if (!page.tasks?.length) return true; // tasks not returned: let Facebook decide
  return page.tasks.some((t) => MODERATION_TASKS.has(normalizeTask(t)));
}

const TASK_RU = {
  FULL_CONTROL: "Полный контроль",
  FACEBOOK_ACCESS: "Доступ к Facebook",
  MANAGE: "Полный доступ",
  MODERATE: "Модерация",
  CREATE_CONTENT: "Публикации",
  MESSAGING: "Сообщения",
  ADVERTISE: "Реклама",
  ANALYZE: "Статистика",
  REVENUE: "Монетизация",
  LIVE_STREAM: "Эфиры",
  MANAGE_LEADS: "Лиды",
};

/** Page tasks in Russian, e.g. "Реклама, Статистика". */
export function describeTasks(tasks = []) {
  if (!tasks.length) return "не указаны";
  const names = [...new Set(tasks.map((t) => TASK_RU[normalizeTask(t)] || normalizeTask(t)))];
  return names.join(", ");
}

/**
 * Why a page's comments can or cannot be handled.
 * canRead: a page token exists (comments can be loaded — Facebook decides the rest).
 * canModerate: the role includes moderation (hide / delete should work).
 */
export function pageAccessInfo(page) {
  if (!page) {
    return {
      canRead: false,
      canModerate: false,
      tasks: [],
      reason: "Страницы нет в списке ваших страниц: у этого профиля Facebook нет роли на ней (реклама может идти через доступ BM).",
    };
  }
  if (!page.token) {
    return {
      canRead: false,
      canModerate: false,
      tasks: page.tasks || [],
      reason: `Facebook не выдал токен этой страницы. Ваша роль: ${describeTasks(page.tasks)}. Нужна задача «Модерация» или полный доступ.`,
    };
  }
  const canModerate = canModeratePage(page);
  return {
    canRead: true,
    canModerate,
    tasks: page.tasks || [],
    reason: canModerate
      ? ""
      : `Ваша роль на странице: ${describeTasks(page.tasks)} — без «Модерации». Комментарии можно загрузить, но скрыть/удалить Facebook, скорее всего, не даст.`,
  };
}

/**
 * Posts behind the accounts' ads. Returns [{ postId, pageId, ads: [{id,name,status,campaignName}], accountIds }].
 */
export async function loadAdPosts(accounts, token, opts = {}) {
  const statuses = encodeURIComponent(JSON.stringify(["ACTIVE", "PAUSED", "PENDING_REVIEW", "WITH_ISSUES", "IN_PROCESS"]));
  const requests = accounts
    .filter((a) => a?.id && a.status !== 101)
    .map((a) => ({ key: a.id, relativeUrl: `${a.id}/ads?fields=${encodeURIComponent(AD_FIELDS)}&effective_status=${statuses}&limit=200` }));
  if (!requests.length) return [];

  const posts = new Map();
  const responses = await graphBatch(requests, { ...opts, token });
  for (const resp of responses) {
    if (!resp.ok) continue;
    const rows = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
    const nextUrl = resp.data?.paging?.next;
    if (nextUrl && /^https:\/\/graph\.facebook\.com\//i.test(nextUrl)) {
      try {
        rows.push(...(await graphGetAll(nextUrl, {}, { ...opts, token, maxPages: 10 })));
      } catch (err) {
        if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired)) throw err;
      }
    }
    for (const ad of rows) {
      const postId = String(ad?.creative?.effective_object_story_id || "");
      if (!/^\d+_\d+$/.test(postId)) continue;
      if (!posts.has(postId)) posts.set(postId, { postId, pageId: postId.split("_")[0], ads: [], accountIds: [], igMediaIds: [] });
      const p = posts.get(postId);
      const igMedia = String(ad?.creative?.effective_instagram_media_id || "");
      if (IG_MEDIA_RE.test(igMedia) && !p.igMediaIds.includes(igMedia)) p.igMediaIds.push(igMedia);
      p.ads.push({
        id: String(ad.id),
        name: String(ad.name || ad.id),
        status: String(ad.effective_status || ""),
        campaignName: String(ad.campaign?.name || ""),
      });
      if (!p.accountIds.includes(resp.key)) p.accountIds.push(resp.key);
    }
  }
  return [...posts.values()];
}

/** Comments of one post (newest first, at most 500), read with the page token. */
export async function loadPostComments(postId, pageToken, opts = {}) {
  if (!/^\d+_\d+$/.test(String(postId))) throw new Error("Неверный ID поста.");
  const rows = await graphGetAll(
    `${postId}/comments`,
    { fields: COMMENT_FIELDS, filter: "stream", order: "reverse_chronological", limit: 100 },
    { ...opts, token: pageToken, maxPages: Math.ceil(MAX_COMMENTS_PER_POST / 100) },
  );
  return rows.slice(0, MAX_COMMENTS_PER_POST).map((c) => normalizeComment(c, postId));
}

/** Instagram comments of one ad media (at most 500), as comments of the ad's Facebook post. */
export async function loadIgComments(mediaId, token, postId, opts = {}) {
  if (!IG_MEDIA_RE.test(String(mediaId))) throw new Error("Неверный ID Instagram-публикации.");
  const read = (fields) =>
    graphGetAll(`${mediaId}/comments`, { fields, limit: 100 }, { ...opts, token, maxPages: Math.ceil(MAX_COMMENTS_PER_POST / 100) });
  let rows;
  try {
    rows = await read(IG_COMMENT_FIELDS);
  } catch (err) {
    // Some ad publications reject optional fields (from, like_count): retry with the bare minimum.
    if (!(err instanceof GraphApiError) || Number(err.code) !== 100) throw err;
    rows = await read(IG_COMMENT_FIELDS_MIN);
  }
  const permalink = await loadIgPermalink(mediaId, token, opts);
  return rows.slice(0, MAX_COMMENTS_PER_POST).map((c) => normalizeIgComment(c, postId, mediaId, permalink));
}

const IG_LINK_RE = /^https:\/\/(www\.)?instagram\.com\//i;

/** Link to the Instagram publication (comments have no own link). "" when Facebook gives none. */
async function loadIgPermalink(mediaId, token, opts = {}) {
  try {
    const m = await graphGet(String(mediaId), { fields: "permalink,shortcode" }, { ...opts, token });
    if (typeof m?.permalink === "string" && IG_LINK_RE.test(m.permalink)) return m.permalink;
    if (typeof m?.shortcode === "string" && /^[A-Za-z0-9_-]{5,40}$/.test(m.shortcode)) {
      return `https://www.instagram.com/p/${m.shortcode}/`;
    }
  } catch (err) {
    if (err instanceof GraphApiError && err.isRateLimit) throw err;
  }
  return "";
}

export function normalizeIgComment(c, postId, mediaId, permalink = "") {
  return {
    id: String(c?.id || ""),
    postId,
    mediaId: String(mediaId),
    source: "ig",
    message: String(c?.text || ""),
    createdAt: Date.parse(c?.timestamp || "") || 0,
    fromId: String(c?.from?.id || ""),
    fromName: String(c?.username || c?.from?.username || ""),
    isHidden: Boolean(c?.hidden),
    canHide: true,
    canRemove: true,
    replies: 0,
    permalink: IG_LINK_RE.test(String(permalink)) ? String(permalink) : "",
  };
}

/** Russian error text plus Facebook's own message (token-free), for diagnosis. */
export function graphErrorText(err) {
  if (!(err instanceof GraphApiError)) return String(err?.message || err);
  const raw = String(err.message || "").replace(/EAA[A-Za-z0-9]{20,}/g, "EAA…").trim();
  return raw && raw !== err.ruMessage ? `${err.ruMessage} [FB: ${raw.slice(0, 160)}]` : err.ruMessage;
}

export function normalizeComment(c, postId) {
  return {
    id: String(c?.id || ""),
    postId,
    source: "fb",
    message: String(c?.message || ""),
    createdAt: Date.parse(c?.created_time || "") || 0,
    fromId: String(c?.from?.id || ""),
    fromName: String(c?.from?.name || ""),
    isHidden: Boolean(c?.is_hidden),
    canHide: c?.can_hide !== false,
    canRemove: c?.can_remove !== false,
    replies: Number(c?.comment_count) || 0,
    permalink: typeof c?.permalink_url === "string" && /^https:\/\/(www\.)?facebook\.com\//.test(c.permalink_url) ? c.permalink_url : "",
  };
}

const LINK_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|ru|net|org|info|xyz|top|site|online|io|me|uz|kz|ua|by|link|click|shop)\b|t\.me\/|wa\.me\/)/i;
const PHONE_RE = /(\+?\d[\d\s().-]{7,}\d)/;

/** Keywords from a comma/newline separated string. */
export function parseKeywords(raw) {
  return String(raw || "")
    .split(/[,\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Does a comment match the filters?
 * filters: { keywords: string[], links: bool, phones: bool, state: "all"|"visible"|"hidden", pageAuthored: bool }
 * With no content filter (keywords/links/phones) every comment matches; otherwise ANY of them.
 */
export function matchComment(c, filters = {}, pageId = "") {
  if (filters.state === "visible" && c.isHidden) return false;
  if (filters.state === "hidden" && !c.isHidden) return false;
  if (!filters.includePage && pageId && c.fromId === pageId) return false; // the page's own replies
  const kws = filters.keywords || [];
  const hasContentFilter = kws.length > 0 || filters.links || filters.phones;
  if (!hasContentFilter) return true;
  const text = c.message.toLowerCase();
  if (kws.some((k) => text.includes(k))) return true;
  if (filters.links && LINK_RE.test(c.message)) return true;
  if (filters.phones && PHONE_RE.test(c.message)) return true;
  return false;
}
