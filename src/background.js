/**
 * LThelper MV3 Service Worker
 * Manages background alarms, FB token grabbing, periodic refreshes, alerts, and badge state.
 */

import { getState, updateState, getActiveProfile, pruneHistory, pruneAlertLog, pruneDedupeMap } from "./lib/store.js";
import { GraphApiError } from "./lib/graph.js";
import { loadPixels as loadPixelData } from "./lib/pixels.js";
import { buildWriteRequest, executeWrite, buildCapiTestEventData, commentWriteAction, WRITE_ACTION_LABELS } from "./lib/fbWrite.js";
import { checkPageAccess, canModeratePage, pageAccessInfo, loadAdPosts, loadPostComments, loadIgComments, graphErrorText, canModerateInstagram, IG_NOT_LINKED_RU } from "./lib/comments.js";
import {
  ALL_PERIODS,
  loadSameHourYesterday,
  validateToken,
  loadAdAccounts,
  loadInsightsForAccounts,
  loadCampaignInsightsForAccounts,
  backfillHistoryForAccounts,
  updateTodayHistory,
  loadDisapprovedAds,
  fetchFxRates,
  collectActionTypes,
} from "./lib/fb.js";
import {
  convertCurrency,
  extractConversions,
  extractActionValue,
  resolveVertical,
  resolvePayout,
  computeRevenue,
  rowConversions,
  hasConversionSetup,
  computeMetrics,
} from "./lib/metrics.js";
import {
  diffAlerts,
  diffBurnAlerts,
  diffPixelSilentAlerts,
  createTokenExpiredEvent,
  dispatchAlerts,
  sendTelegramMessage,
  buildDailyReportHtml,
} from "./lib/alerts.js";
import { formatBadgeMoney, getLocalDateKey } from "./lib/format.js";

const ALARM_REFRESH = "refresh";
const ALARM_DAILY = "daily";

let refreshInFlight = null;
const pixelLoadsInFlight = new Map();

/**
 * Injected into Facebook tabs (MAIN world) to gather candidate EAA... tokens.
 */
function collectFbTokensFromDom() {
  const found = new Set();
  const tokenRe = /EAA[A-Za-z0-9]{60,}/g;
  const maxScriptBytes = 2 * 1024 * 1024;

  const scanText = (text) => {
    if (!text || typeof text !== "string" || text.length > maxScriptBytes) return;
    const matches = text.match(tokenRe);
    if (matches) {
      for (const m of matches) found.add(m);
    }
  };

  try {
    if (typeof window.__accessToken === "string") {
      scanText(window.__accessToken);
    }
  } catch {
    // ignore
  }

  try {
    const scripts = document.querySelectorAll("script:not([src])");
    for (const s of scripts) {
      scanText(s.textContent);
    }
  } catch {
    // ignore
  }

  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      scanText(window.localStorage.getItem(k));
    }
  } catch {
    // ignore
  }

  try {
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      scanText(window.sessionStorage.getItem(k));
    }
  } catch {
    // ignore
  }

  return Array.from(found);
}

async function fetchAdsManagerTokens() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch("https://adsmanager.facebook.com/adsmanager/manage/campaigns", {
      method: "GET",
      credentials: "include",
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const html = await res.text();
    const matches = html.match(/EAA[A-Za-z0-9]{60,}/g);
    return matches ? Array.from(new Set(matches)) : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Grab FB token from open facebook.com tabs or Ads Manager HTML, validate, and save profile.
 */
async function grabToken() {
  const state = await getState();
  const candidates = new Set();

  try {
    const tabs = await chrome.tabs.query({ url: "https://*.facebook.com/*" });
    // Prefer Ads Manager tabs first
    const sortedTabs = [...tabs].sort((a, b) => {
      const aAds = (a.url || "").includes("adsmanager") ? 0 : 1;
      const bAds = (b.url || "").includes("adsmanager") ? 0 : 1;
      return aAds - bAds;
    });

    for (const tab of sortedTabs.slice(0, 6)) {
      if (!tab.id) continue;
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "MAIN",
          func: collectFbTokensFromDom,
        });
        for (const frame of results || []) {
          if (Array.isArray(frame?.result)) {
            for (const tok of frame.result) candidates.add(tok);
          }
        }
      } catch {
        // Tab might not be scriptable (e.g., discarded or restricted)
      }
    }
  } catch {
    // ignore tab query errors
  }

  if (candidates.size === 0) {
    const fetched = await fetchAdsManagerTokens();
    for (const tok of fetched) candidates.add(tok);
  }

  if (candidates.size === 0) {
    return {
      ok: false,
      error: "Токен не найден. Откройте Ads Manager в соседней вкладке и повторите.",
    };
  }

  let lastErr = "Не удалось подтвердить токен через Graph API.";
  for (const token of candidates) {
    const res = await validateToken(token, state.apiVersion || "v23.0");
    if (!res.valid) {
      lastErr = res.error || lastErr;
      continue;
    }

    let savedProfile = null;
    const nextState = await updateState((cur) => {
      const profiles = [...cur.profiles];
      const existingIdx = profiles.findIndex((p) => p.fbUserId === res.user.id);
      if (existingIdx >= 0) {
        savedProfile = {
          ...profiles[existingIdx],
          token,
          fbUserName: res.user.name,
          name: profiles[existingIdx].name || res.user.name,
          expired: false,
        };
        profiles[existingIdx] = savedProfile;
      } else {
        savedProfile = {
          id: `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name: res.user.name,
          token,
          fbUserName: res.user.name,
          fbUserId: res.user.id,
          addedAt: Date.now(),
          expired: false,
        };
        profiles.push(savedProfile);
      }
      const tokenExpiredAlerted = { ...(cur.alertState?.tokenExpiredAlerted || {}) };
      delete tokenExpiredAlerted[savedProfile.id];
      return {
        ...cur,
        profiles,
        activeProfileId: savedProfile.id,
        alertState: { ...cur.alertState, tokenExpiredAlerted },
      };
    });

    await updateBadge(nextState);
    return { ok: true, profile: savedProfile, state: nextState };
  }

  return { ok: false, error: lastErr };
}

/**
 * Configure periodic alarms from current settings.
 */
async function syncAlarms(stateArg = null) {
  const state = stateArg || (await getState());
  const refreshMin = Number(state.settings?.refreshMin ?? 15);

  await chrome.alarms.clear(ALARM_REFRESH);
  if (refreshMin > 0) {
    chrome.alarms.create(ALARM_REFRESH, { periodInMinutes: refreshMin });
  }

  const dailyAlarm = await chrome.alarms.get(ALARM_DAILY);
  if (!dailyAlarm) {
    chrome.alarms.create(ALARM_DAILY, { periodInMinutes: 15 });
  }
}

function pixelLoadKey(profileId, accounts) {
  const ids = (Array.isArray(accounts) ? accounts : [])
    .map((account) => String(account?.id || ""))
    .filter(Boolean)
    .sort();
  return `${profileId}:${ids.join(",")}`;
}

async function fetchPixelsForProfile(state, profile, accounts) {
  const key = pixelLoadKey(profile.id, accounts);
  if (pixelLoadsInFlight.has(key)) return pixelLoadsInFlight.get(key);

  const onRateLimit = async (rl) => {
    state.rateLimit.pausedUntil = rl.pausedUntil;
    state.rateLimit.reason = rl.reason;
    await updateState((cur) => ({
      ...cur,
      rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason },
    }));
  };

  const promise = loadPixelData(profile.token, {
    accounts,
    apiVersion: state.apiVersion || "v23.0",
    rateLimit: state.rateLimit,
    onRateLimit,
    now: Date.now(),
  }).finally(() => pixelLoadsInFlight.delete(key));
  pixelLoadsInFlight.set(key, promise);
  return promise;
}

async function handleLoadPixels(force = false) {
  const state = await getState();
  const profile = getActiveProfile(state);
  if (!profile?.token) {
    return { ok: false, error: "Нет активного профиля Facebook.", state };
  }

  const cached = state.pixels;
  const cacheFresh = cached?.profileId === profile.id && Date.now() - Number(cached?.at || 0) < 10 * 60 * 1000;
  if (!force && cacheFresh) {
    return { ok: true, cached: true, pixels: cached, state };
  }

  const accounts = state.snapshot?.profileId === profile.id ? state.snapshot?.accounts || [] : [];
  try {
    const loaded = await fetchPixelsForProfile(state, profile, accounts);
    const pixels = {
      at: Number(loaded?.at || Date.now()),
      profileId: profile.id,
      businesses: Array.isArray(loaded?.businesses) ? loaded.businesses : [],
      items: Array.isArray(loaded?.items) ? loaded.items : [],
    };
    const nextState = await updateState((cur) => {
      if (getActiveProfile(cur)?.id !== profile.id) return cur;
      const currentAt = cur.pixels?.profileId === profile.id ? Number(cur.pixels?.at || 0) : 0;
      return currentAt > pixels.at ? cur : { ...cur, pixels };
    });
    return { ok: true, pixels: nextState.pixels, state: nextState };
  } catch (err) {
    let latest;
    if (err instanceof GraphApiError && err.isTokenExpired) {
      latest = (await markSessionTokenExpired(profile)).state;
    } else {
      latest = await getState();
    }
    return {
      ok: false,
      tokenExpired: err instanceof GraphApiError && err.isTokenExpired,
      rateLimited: err instanceof GraphApiError && err.isRateLimit,
      error: err instanceof GraphApiError ? err.ruMessage : err?.message || "Не удалось загрузить пиксели Facebook.",
      state: latest,
    };
  }
}

function assertCapiMessageParams(params) {
  const allowed = new Set(["pixelId", "testEventCode"]);
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("Не заполнены параметры тестового события CAPI.");
  }
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) {
      throw new Error(`Поле «${String(key).slice(0, 40)}» не разрешено. Запрос не отправлен.`);
    }
  }
}

async function appendWriteLog(entry) {
  return updateState((cur) => ({
    ...cur,
    writeLog: [...(cur.writeLog || []), entry].slice(-200),
  }));
}

async function markSessionTokenExpired(profile, now = Date.now()) {
  const event = createTokenExpiredEvent(profile, now);
  let shouldNotify = false;
  const nextState = await updateState((cur) => {
    shouldNotify = !cur.alertState?.tokenExpiredAlerted?.[profile.id];
    return {
      ...cur,
      profiles: cur.profiles.map((item) => (item.id === profile.id ? { ...item, expired: true } : item)),
      alertLog: shouldNotify ? pruneAlertLog([...(cur.alertLog || []), event]) : cur.alertLog,
      alertState: {
        ...cur.alertState,
        tokenExpiredAlerted: {
          ...(cur.alertState?.tokenExpiredAlerted || {}),
          [profile.id]: true,
        },
      },
    };
  });
  if (shouldNotify && nextState.alerts?.enabled) {
    await dispatchAlerts([event], nextState.alerts);
  }
  await updateBadge(nextState);
  return { state: nextState, event, notified: shouldNotify };
}

// ---------------------------------------------------------------------------
// Comment moderation. Page tokens live only in this worker's memory (never stored, never sent to the UI).
// ---------------------------------------------------------------------------
let pageCache = { profileId: null, at: 0, pages: [], permissions: {}, pagesError: "" };
const PAGE_CACHE_MS = 30 * 60 * 1000;
const COMMENT_ACTIONS = new Set(["hideComment", "unhideComment", "deleteComment"]);
const MAX_BULK = 300;
const BULK_DELAY_MS = 350;

const publicPages = (pages) =>
  pages.map((p) => ({ id: p.id, name: p.name, hasToken: Boolean(p.token), canModerate: canModeratePage(p), tasks: p.tasks || [], igLinked: Boolean(p.igAccountId) }));

function graphOpts(state) {
  return {
    apiVersion: state.apiVersion || "v23.0",
    rateLimit: state.rateLimit,
    onRateLimit: async (rl) => {
      await updateState((cur) => ({ ...cur, rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason } }));
    },
  };
}

async function getPageCache(profile, state, force = false) {
  const fresh = pageCache.profileId === profile.id && Date.now() - pageCache.at < PAGE_CACHE_MS;
  if (!force && fresh) return pageCache;
  const r = await checkPageAccess(profile.token, graphOpts(state));
  pageCache = { profileId: profile.id, at: Date.now(), ...r };
  return pageCache;
}

async function commentsError(err, profile) {
  if (err instanceof GraphApiError && err.isTokenExpired && profile) await markSessionTokenExpired(profile);
  return {
    ok: false,
    tokenExpired: err instanceof GraphApiError && err.isTokenExpired,
    rateLimited: err instanceof GraphApiError && err.isRateLimit,
    error: err instanceof GraphApiError ? err.ruMessage : String(err?.message || "Ошибка загрузки комментариев."),
  };
}

async function handleCommentsAccess(force) {
  const state = await getState();
  const profile = getActiveProfile(state);
  if (!profile) return { ok: false, error: "Нет активного профиля Facebook." };
  try {
    const c = await getPageCache(profile, state, force);
    return { ok: true, permissions: c.permissions, pages: publicPages(c.pages), pagesError: c.pagesError, igLinkError: c.igLinkError || "" };
  } catch (err) {
    return commentsError(err, profile);
  }
}

async function handleCommentsPosts() {
  const state = await getState();
  const profile = getActiveProfile(state);
  if (!profile) return { ok: false, error: "Нет активного профиля Facebook." };
  const accounts = state.snapshot?.profileId === profile.id ? state.snapshot?.accounts || [] : [];
  if (!accounts.length) return { ok: false, error: "Сначала обновите данные кабинетов." };
  try {
    const c = await getPageCache(profile, state);
    const posts = await loadAdPosts(accounts, profile.token, graphOpts(state));
    const pages = new Map(c.pages.map((p) => [p.id, p]));
    const accNames = new Map(accounts.map((a) => [a.id, a.name]));
    return {
      ok: true,
      posts: posts.map((p) => {
        const info = pageAccessInfo(pages.get(p.pageId));
        return {
          ...p,
          pageName: pages.get(p.pageId)?.name || "",
          // Instagram comments may be readable with the profile token even without a page role.
          canRead: info.canRead || p.igMediaIds.length > 0,
          canModerate: info.canModerate,
          igOnly: !info.canRead && p.igMediaIds.length > 0,
          tasks: info.tasks,
          accessReason:
            !info.canRead && p.igMediaIds.length > 0
              ? "Комментарии Facebook недоступны (нет роли на странице). Комментарии Instagram попробуем загрузить токеном профиля."
              : info.reason,
          accountNames: p.accountIds.map((id) => accNames.get(id) || id),
        };
      }),
    };
  } catch (err) {
    return commentsError(err, profile);
  }
}

const IG_MEDIA_ID_RE = /^\d{6,25}$/;

/** Reads one IG media's comments: page token first, then the profile token. */
async function readIgComments(mediaId, postId, page, profile, state) {
  const canWrite = canModerateInstagram(page);
  let lastErr = null;
  for (const token of [page?.token, profile.token].filter(Boolean)) {
    try {
      const comments = await loadIgComments(mediaId, token, postId, graphOpts(state));
      return comments.map((c) => ({ ...c, canHide: canWrite, canRemove: canWrite }));
    } catch (err) {
      if (err instanceof GraphApiError && err.isRateLimit) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

async function handleCommentsLoad(postsInput) {
  const state = await getState();
  const profile = getActiveProfile(state);
  if (!profile) return { ok: false, error: "Нет активного профиля Facebook." };
  const posts = (Array.isArray(postsInput) ? postsInput : [])
    .map((p) => (typeof p === "string" ? { postId: p, igMediaIds: [] } : p))
    .map((p) => ({
      postId: String(p?.postId || ""),
      igMediaIds: (Array.isArray(p?.igMediaIds) ? p.igMediaIds : []).map(String).filter((id) => IG_MEDIA_ID_RE.test(id)).slice(0, 10),
    }))
    .filter((p) => /^\d{1,25}_\d{1,25}$/.test(p.postId))
    .slice(0, 40);
  if (!posts.length) return { ok: false, error: "Не выбраны посты." };
  try {
    const c = await getPageCache(profile, state);
    const results = [];
    for (const { postId, igMediaIds } of posts) {
      const page = c.pages.find((p) => p.id === postId.split("_")[0]);
      const comments = [];
      const warnings = [];
      let fbError = "";
      if (!page?.token) {
        fbError = "Facebook: нет доступа к странице этого поста (нужна роль на странице).";
      } else {
        try {
          comments.push(...(await loadPostComments(postId, page.token, graphOpts(state))));
        } catch (err) {
          if (err instanceof GraphApiError && err.isRateLimit) throw err;
          fbError = `Facebook: ${graphErrorText(err)}`;
        }
      }
      let igOk = 0;
      for (const mediaId of igMediaIds) {
        try {
          comments.push(...(await readIgComments(mediaId, postId, page, profile, state)));
          igOk += 1;
        } catch (err) {
          if (err instanceof GraphApiError && err.isRateLimit) throw err;
          warnings.push(`Instagram (${mediaId}): ${graphErrorText(err)}`);
        }
      }
      const fbOk = !fbError;
      if (!fbOk && igOk === 0) {
        results.push({ postId, comments: [], error: [fbError, ...warnings].join(" · ") });
      } else {
        // No page role but Instagram worked: the post row already says "только Instagram".
        if (fbError && page?.token) warnings.unshift(fbError);
        results.push({ postId, comments, error: "", warnings });
      }
    }
    return { ok: true, results };
  } catch (err) {
    return commentsError(err, null); // a page-token failure must not mark the profile expired
  }
}

/** Hide / unhide / delete many comments: validated up front, sent one by one with a pause, never retried. */
async function handleCommentsBulk(actionValue, items) {
  const action = String(actionValue || "");
  if (!COMMENT_ACTIONS.has(action)) return { ok: false, error: "Это действие не разрешено." };
  const list = Array.isArray(items) ? items.slice(0, MAX_BULK + 1) : [];
  if (!list.length) return { ok: false, error: "Не выбраны комментарии." };
  if (list.length > MAX_BULK) return { ok: false, error: `За один раз — не больше ${MAX_BULK} комментариев.` };

  const state = await getState();
  const profile = getActiveProfile(state);
  if (!profile) return { ok: false, error: "Нет активного профиля Facebook." };

  // Validate everything before sending anything.
  let requests;
  try {
    requests = list.map((it) => {
      const source = it?.source === "ig" ? "ig" : "fb";
      const writeAction = commentWriteAction(action, source);
      return { ...buildWriteRequest(writeAction, { commentId: it?.commentId, pageId: it?.pageId }), source };
    });
  } catch (err) {
    return { ok: false, error: err?.ruMessage || err?.message || "Неверные данные." };
  }

  const attemptedAt = Date.now();
  let cache;
  try {
    cache = await getPageCache(profile, state);
  } catch (err) {
    return commentsError(err, profile);
  }
  const results = [];
  let stopped = "";
  for (const req of requests) {
    if (stopped) {
      results.push({ commentId: req.target, ok: false, error: "Не отправлено (остановлено)", skipped: true });
      continue;
    }
    const page = cache.pages.find((p) => p.id === req.pageId);
    if (req.source === "ig" && !canModerateInstagram(page)) {
      results.push({ commentId: req.target, ok: false, error: IG_NOT_LINKED_RU });
      continue; // nothing is sent
    }
    const pageToken = page?.token || "";
    try {
      const cur = await getState();
      await executeWrite(req.action, { commentId: req.target, pageId: req.pageId }, { pageToken, ...graphOpts(cur) });
      results.push({ commentId: req.target, ok: true, error: "" });
    } catch (err) {
      const error = String(err?.ruMessage || err?.message || "Ошибка").slice(0, 300);
      results.push({ commentId: req.target, ok: false, error });
      if (err instanceof GraphApiError && (err.isRateLimit || err.isTokenExpired || err.code === "network")) {
        stopped = error;
      }
    }
    await new Promise((r) => setTimeout(r, BULK_DELAY_MS));
  }

  const done = results.filter((r) => r.ok).length;
  const failed = results.length - done;
  await appendWriteLog({
    at: attemptedAt,
    action,
    pixelId: "",
    target: `${WRITE_ACTION_LABELS[action] || action}: ${done} из ${results.length}`,
    ok: failed === 0,
    error: failed ? (stopped || results.find((r) => !r.ok)?.error || "").slice(0, 300) : "",
  });
  return { ok: true, done, failed, stopped, results, state: await getState() };
}

async function handleFbWrite(actionValue, incomingParams) {
  const attemptedAt = Date.now();
  const action = typeof actionValue === "string" ? actionValue.slice(0, 40) : "";
  let request = null;
  let state = null;
  let profile = null;

  try {
    state = await getState();
    profile = getActiveProfile(state);
    if (!profile) throw new Error("Нет активного профиля Facebook.");

    let params = incomingParams;
    if (action === "capiTestEvent") {
      assertCapiMessageParams(incomingParams);
      const eventData = await buildCapiTestEventData(
        typeof navigator !== "undefined" ? navigator.userAgent : "LThelper",
      );
      params = {
        pixelId: incomingParams.pixelId,
        testEventCode: incomingParams.testEventCode,
        eventData,
      };
    }

    request = buildWriteRequest(action, params);
    const onRateLimit = async (rl) => {
      await updateState((cur) => ({
        ...cur,
        rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason },
      }));
    };
    const result = await executeWrite(action, params, {
      sessionToken: profile.token,
      capiToken: request.pixelId ? state.capiTokens?.[request.pixelId] : "",
      apiVersion: state.apiVersion || "v23.0",
      rateLimit: state.rateLimit,
      onRateLimit,
    });

    await appendWriteLog({
      at: attemptedAt,
      action,
      pixelId: request.pixelId || result?.response?.id || "",
      target: request.target || "",
      ok: true,
      error: "",
    });
    return { ok: true, result };
  } catch (err) {
    const error = String(err?.ruMessage || err?.message || "Ошибка записи Facebook.").slice(0, 500);
    await appendWriteLog({
      at: attemptedAt,
      action,
      pixelId: request?.pixelId || "",
      target: request?.target || "",
      ok: false,
      error,
    });
    // A 190 from the CAPI test means the pasted CAPI token is bad, not the FB session token.
    const sessionTokenFailed = !request || request.tokenKind === "session";
    if (err instanceof GraphApiError && err.isTokenExpired && profile && sessionTokenFailed) {
      const expiredEvent = createTokenExpiredEvent(profile);
      const shouldNotify = !state?.alertState?.tokenExpiredAlerted?.[profile.id];
      if (shouldNotify && state?.alerts?.enabled) {
        await dispatchAlerts([expiredEvent], state.alerts);
      }
      const nextState = await updateState((cur) => ({
        ...cur,
        profiles: cur.profiles.map((item) => (item.id === profile.id ? { ...item, expired: true } : item)),
        alertLog: shouldNotify ? pruneAlertLog([...(cur.alertLog || []), expiredEvent]) : cur.alertLog,
        alertState: {
          ...cur.alertState,
          tokenExpiredAlerted: {
            ...(cur.alertState?.tokenExpiredAlerted || {}),
            [profile.id]: true,
          },
        },
      }));
      await updateBadge(nextState);
    }
    return {
      ok: false,
      tokenExpired: err instanceof GraphApiError && err.isTokenExpired,
      rateLimited: err instanceof GraphApiError && err.isRateLimit,
      error,
    };
  }
}

/**
 * Update extension action badge with today's compact spend & ROI color, or "!" on critical alert.
 */
export async function updateBadge(stateArg = null) {
  const state = stateArg || (await getState());
  const profile = getActiveProfile(state);

  if (!profile) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }

  const todayKey = getLocalDateKey();
  const hasNewBanToday = (state.alertLog || []).some(
    (ev) =>
      ev?.type === "status_change" && getLocalDateKey(ev.at) === todayKey && /Забанен|DISABLED/i.test(ev.text || ""),
  );

  if (profile.expired || hasNewBanToday) {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#EF4444" });
    return;
  }

  const accounts = state.snapshot?.profileId === profile.id ? state.snapshot?.accounts || [] : [];
  if (accounts.length === 0) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }

  const fx = state.settings?.fxRates || {};
  const targetCur = state.settings?.displayCurrency || "USD";
  const campaignsToday =
    state.snapshot?.profileId === profile.id && Array.isArray(state.snapshot?.campaigns?.today)
      ? state.snapshot.campaigns.today
      : null;
  const campaignsByAcc = new Map();
  if (campaignsToday) {
    for (const c of campaignsToday) {
      if (!c?.accountId) continue;
      if (!campaignsByAcc.has(c.accountId)) campaignsByAcc.set(c.accountId, []);
      campaignsByAcc.get(c.accountId).push(c);
    }
  }

  let spendUsd = 0;
  let revUsd = 0;

  for (const acc of accounts) {
    const accCampaigns = campaignsByAcc.get(acc.id);
    if (accCampaigns && accCampaigns.length > 0) {
      for (const c of accCampaigns) {
        const spU = convertCurrency(Number(c.spend || 0), acc.currency, "USD", fx);
        const vId = resolveVertical({
          campaignId: c.campaignId,
          campaignName: c.campaignName,
          accountId: acc.id,
          verticals: state.verticals,
          campaignVertical: state.campaignVertical,
          accountVertical: state.accountVertical,
        });
        const rU = rowConversions({
          row: c,
          accountCurrency: acc.currency,
          accountId: acc.id,
          campaignId: c.campaignId,
          verticalId: vId,
          state,
        }).revenueUsd;
        spendUsd += spU;
        revUsd += rU;
      }
      continue;
    }

    const todayInsight = acc.insights?.today;
    if (!todayInsight) continue;
    const spAcc = Number(todayInsight.spend || 0);
    const spU = convertCurrency(spAcc, acc.currency, "USD", fx);
    const rU = rowConversions({
      row: todayInsight,
      accountCurrency: acc.currency,
      accountId: acc.id,
      verticalId: state.accountVertical?.[acc.id] || null,
      state,
    }).revenueUsd;
    spendUsd += spU;
    revUsd += rU;
  }

  const displaySpend = convertCurrency(spendUsd, "USD", targetCur, fx);
  const metrics = computeMetrics({ spend: spendUsd, revenue: revUsd });
  const text = formatBadgeMoney(displaySpend, targetCur);

  let color = "#64748B"; // gray when no conversion event or zero spend
  if (hasConversionSetup(state) && spendUsd > 0 && metrics.roi !== null) {
    color = metrics.roi >= 0 ? "#22C55E" : "#EF4444";
  }

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

/** Hands «Сегодня» to the open popup before the refresh is finished. Not saved: alerts compare saved snapshots. */
function announceSnapshot(snapshot) {
  Promise.resolve(chrome.runtime.sendMessage({ type: "snapshotPreview", snapshot })).catch(() => {}); // nobody is listening
}

/**
 * Run background/foreground refresh for the active profile.
 */
async function runRefresh({ full = false } = {}) {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    const state = await getState();
    const profile = getActiveProfile(state);

    if (!profile || !profile.token) {
      await updateBadge(state);
      return { ok: false, error: "Нет активного профиля Facebook.", state };
    }

    const now = Date.now();
    if (state.rateLimit?.pausedUntil > now) {
      const minsLeft = Math.max(1, Math.ceil((state.rateLimit.pausedUntil - now) / 60000));
      return {
        ok: false,
        rateLimited: true,
        pausedUntil: state.rateLimit.pausedUntil,
        error: `Пауза лимитов FB API (ещё ~${minsLeft} мин).`,
        state,
      };
    }

    const persistRateLimit = async (rl) => {
      state.rateLimit.pausedUntil = rl.pausedUntil;
      state.rateLimit.reason = rl.reason;
      await updateState((cur) => ({
        ...cur,
        rateLimit: { pausedUntil: rl.pausedUntil, reason: rl.reason },
      }));
    };

    try {
      const prevSameProfile = state.snapshot?.profileId === profile.id;
      const prevSnapshot = prevSameProfile ? state.snapshot : { at: 0, profileId: profile.id, accounts: [] };

      const accounts = await loadAdAccounts(profile.token, {
        apiVersion: state.apiVersion || "v23.0",
        prevAccounts: prevSnapshot.accounts,
        rateLimit: state.rateLimit,
        onRateLimit: persistRateLimit,
      });

      const loadOpts = {
        apiVersion: state.apiVersion || "v23.0",
        reportTz: state.settings?.reportTz || "",
        rateLimit: state.rateLimit,
        onRateLimit: persistRateLimit,
      };
      const prevCampaigns =
        prevSameProfile && prevSnapshot.campaigns && typeof prevSnapshot.campaigns === "object"
          ? prevSnapshot.campaigns
          : {};

      // «Сегодня» first: the open popup shows it at once, the other periods follow.
      await loadInsightsForAccounts(accounts, ["today"], profile.token, { ...loadOpts, markDisabled: false });
      const loadedCampaigns = await loadCampaignInsightsForAccounts(accounts, ["today"], profile.token, loadOpts);
      announceSnapshot({
        ...prevSnapshot,
        at: now,
        profileId: profile.id,
        accounts,
        campaigns: { ...prevCampaigns, ...loadedCampaigns },
      });

      let fullDone = false;
      if (full) {
        const rest = ALL_PERIODS.filter((p) => p !== "today");
        try {
          await loadInsightsForAccounts(accounts, rest, profile.token, loadOpts);
          Object.assign(loadedCampaigns, await loadCampaignInsightsForAccounts(accounts, rest, profile.token, loadOpts));
          fullDone = true;
        } catch (err) {
          // Out of API limits halfway: «Сегодня» is kept, the other periods stay as they were.
          if (!(err instanceof GraphApiError && err.isRateLimit)) throw err;
        }
      }

      const nextCampaigns = {
        today: loadedCampaigns.today ?? prevCampaigns.today ?? [],
        yesterday: loadedCampaigns.yesterday ?? prevCampaigns.yesterday ?? [],
        last_7d: loadedCampaigns.last_7d ?? prevCampaigns.last_7d ?? [],
        last_30d: loadedCampaigns.last_30d ?? prevCampaigns.last_30d ?? [],
      };

      // Optionally refresh FX rates if auto-FX enabled and > 6h old
      let nextSettings = state.settings;
      if (state.settings?.fxAuto && Date.now() - Number(state.settings.fxUpdatedAt || 0) > 6 * 3600 * 1000) {
        try {
          const fxRes = await fetchFxRates();
          nextSettings = {
            ...state.settings,
            fxRates: { ...state.settings.fxRates, ...fxRes.rates },
            fxUpdatedAt: fxRes.updatedAt,
          };
        } catch {
          // Non-fatal if optional permission not granted or offline
        }
      }

      // History update for today + backfill last_30d for accounts due for backfill
      let nextHistory = updateTodayHistory({
        history: state.history,
        accounts,
        campaignsToday: nextCampaigns.today,
        settings: nextSettings,
        payouts: state.payouts,
        accountCategory: state.accountCategory,
        verticals: state.verticals,
        campaignVertical: state.campaignVertical,
        accountVertical: state.accountVertical,
        now,
      });

      let nextBackfillAt = state.alertState?.lastBackfillAt || {};
      let disapprovedByAccount = null;
      let nextDisapprovedCheckAt = Number(state.alertState?.lastDisapprovedCheckAt || 0);
      let nextPixels = state.pixels;
      let didRefreshPixels = false;
      let sameHour = null;

      // Side data loads in parallel. A rate limit here only pauses later requests (it is already
      // saved by persistRateLimit); the numbers loaded above are kept.
      const backfillHistory = async () => {
        try {
          const bf = await backfillHistoryForAccounts({
            accounts,
            history: nextHistory,
            lastBackfillAt: nextBackfillAt,
            settings: nextSettings,
            payouts: state.payouts,
            accountCategory: state.accountCategory,
            verticals: state.verticals,
            campaignVertical: state.campaignVertical,
            accountVertical: state.accountVertical,
            token: profile.token,
            opts: {
              apiVersion: state.apiVersion || "v23.0",
              rateLimit: state.rateLimit,
              onRateLimit: persistRateLimit,
            },
            maxAccounts: full ? 30 : 10,
          });
          nextHistory = bf.history;
          nextBackfillAt = bf.lastBackfillAt;
        } catch (err) {
          if (err instanceof GraphApiError && err.isTokenExpired) {
            throw err;
          }
        }
      };

      const checkDisapproved = async () => {
        // Disapproved ads check (max once every 30 min)
        if (state.alerts?.onDisapproved && now - nextDisapprovedCheckAt >= 30 * 60 * 1000) {
          try {
            disapprovedByAccount = await loadDisapprovedAds(accounts, profile.token, {
              apiVersion: state.apiVersion || "v23.0",
              rateLimit: state.rateLimit,
              onRateLimit: persistRateLimit,
            });
            nextDisapprovedCheckAt = now;
            for (const acc of accounts) {
              if (Array.isArray(disapprovedByAccount[acc.id])) {
                acc.disapprovedCount = disapprovedByAccount[acc.id].length;
              }
            }
          } catch (err) {
            if (err instanceof GraphApiError && err.isTokenExpired) {
              throw err;
            }
          }
        }
      };

      const checkPixels = async () => {
        // Pixel health is intentionally much less frequent than account refreshes.
        const pixelCacheAt = state.pixels?.profileId === profile.id ? Number(state.pixels?.at || 0) : 0;
        if (state.alerts?.enabled && state.alerts?.pixelSilent?.on && now - pixelCacheAt >= 30 * 60 * 1000) {
          try {
            const loadedPixels = await fetchPixelsForProfile(state, profile, accounts);
            nextPixels = {
              at: Number(loadedPixels?.at || now),
              profileId: profile.id,
              businesses: Array.isArray(loadedPixels?.businesses) ? loadedPixels.businesses : [],
              items: Array.isArray(loadedPixels?.items) ? loadedPixels.items : [],
            };
            didRefreshPixels = true;
          } catch (err) {
            if (err instanceof GraphApiError && err.isTokenExpired) {
              throw err;
            }
            // Pixel permissions can differ from ads_read; account refresh still succeeds.
          }
        }
      };

      const loadSameHour = async () => {
        // Yesterday up to this same hour, for the KPI comparison. Optional: a failure only hides it.
        try {
          const yesterdayHistory = state.history?.[getLocalDateKey(now - 86400000)] || {};
          const recent = accounts.filter(
            (a) =>
              a.status !== 101 &&
              !(a.status === 2 && a.disabledChecked) &&
              (!a.insights?.yesterday ||
                ["today", "yesterday", "last_7d"].some((p) => Number(a.insights?.[p]?.spend) > 0) ||
                Number(yesterdayHistory[a.id]?.spend) > 0),
          );
          sameHour = await loadSameHourYesterday(recent, profile.token, {
            prev: prevSameProfile ? prevSnapshot.sameHour : null,
            reportTz: nextSettings?.reportTz || "",
            now,
            apiVersion: state.apiVersion || "v23.0",
            rateLimit: state.rateLimit,
            onRateLimit: persistRateLimit,
          });
        } catch (err) {
          if (err instanceof GraphApiError && err.isTokenExpired) throw err;
        }
      };

      await Promise.all([loadSameHour(), backfillHistory(), checkDisapproved(), checkPixels()]);

      const nextSnapshot = {
        at: now,
        fullAt: fullDone ? now : Number(prevSnapshot.fullAt || 0),
        profileId: profile.id,
        accounts,
        campaigns: nextCampaigns,
        sameHour,
        discoveredEvents: collectActionTypes(accounts),
      };

      const accountAlertDiff = diffAlerts({
        prevSnapshot: prevSameProfile ? prevSnapshot : null,
        nextSnapshot,
        settings: nextSettings,
        payouts: state.payouts,
        accountCategory: state.accountCategory,
        accountVertical: state.accountVertical,
        verticals: state.verticals,
        alertsConfig: state.alerts,
        fxRates: nextSettings.fxRates,
        alertState: state.alertState,
        disapprovedByAccount,
        now,
      });

      const pixelAlertDiff = didRefreshPixels
        ? diffPixelSilentAlerts({
            pixels: nextPixels?.items || [],
            alertsConfig: state.alerts,
            alertState: accountAlertDiff.nextAlertState,
            now,
          })
        : { events: [], nextAlertState: accountAlertDiff.nextAlertState };
      // Only rows loaded in this very refresh (not the previous snapshot's "today").
      const burnAlertDiff = diffBurnAlerts({
        campaigns: loadedCampaigns.today || [],
        accounts,
        state,
        settings: nextSettings,
        alertsConfig: state.alerts,
        alertState: pixelAlertDiff.nextAlertState,
        now,
      });
      const events = [...accountAlertDiff.events, ...pixelAlertDiff.events, ...burnAlertDiff.events];
      const nextAlertState = burnAlertDiff.nextAlertState;

      if (events.length > 0 && state.alerts?.enabled) {
        await dispatchAlerts(events, state.alerts);
      }

      const finalState = await updateState((cur) => {
        const profiles = cur.profiles.map((p) => (p.id === profile.id ? { ...p, expired: false } : p));
        const tokenExpiredAlerted = { ...(cur.alertState?.tokenExpiredAlerted || {}) };
        delete tokenExpiredAlerted[profile.id];

        return {
          ...cur,
          profiles,
          settings: nextSettings,
          snapshot: nextSnapshot,
          pixels:
            cur.pixels?.profileId === profile.id && Number(cur.pixels?.at || 0) > Number(nextPixels?.at || 0)
              ? cur.pixels
              : nextPixels,
          history: pruneHistory(nextHistory, 120, now),
          alertLog: pruneAlertLog([...(cur.alertLog || []), ...events]),
          alertState: {
            ...nextAlertState,
            dedupe: pruneDedupeMap(nextAlertState.dedupe, now),
            lastBackfillAt: nextBackfillAt,
            lastDisapprovedCheckAt: nextDisapprovedCheckAt,
            tokenExpiredAlerted,
          },
          rateLimit: cur.rateLimit?.pausedUntil > now ? cur.rateLimit : { pausedUntil: 0, reason: "" },
        };
      });

      await updateBadge(finalState);
      return { ok: true, state: finalState, events };
    } catch (err) {
      if (err instanceof GraphApiError && err.isTokenExpired) {
        const expiredEvent = createTokenExpiredEvent(profile, now);
        const shouldNotify = !state.alertState?.tokenExpiredAlerted?.[profile.id];

        if (shouldNotify && state.alerts?.enabled) {
          await dispatchAlerts([expiredEvent], state.alerts);
        }

        const nextState = await updateState((cur) => ({
          ...cur,
          profiles: cur.profiles.map((p) => (p.id === profile.id ? { ...p, expired: true } : p)),
          alertLog: shouldNotify ? pruneAlertLog([...(cur.alertLog || []), expiredEvent]) : cur.alertLog,
          alertState: {
            ...cur.alertState,
            tokenExpiredAlerted: {
              ...(cur.alertState?.tokenExpiredAlerted || {}),
              [profile.id]: true,
            },
          },
        }));

        await updateBadge(nextState);
        return { ok: false, tokenExpired: true, error: err.ruMessage, state: nextState };
      }

      const message =
        err instanceof GraphApiError ? err.ruMessage : err?.message || "Ошибка обновления данных Facebook.";
      const latestState = await getState();
      return {
        ok: false,
        rateLimited: err instanceof GraphApiError && err.isRateLimit,
        error: message,
        state: latestState,
      };
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

/**
 * Check if Telegram daily summary report should be sent right now.
 */
async function checkDailyReport() {
  const state = await getState();
  const dr = state.alerts?.dailyReport;
  const tg = state.alerts?.telegram;
  if (!state.alerts?.enabled || !dr?.on || !tg?.on || !tg.botToken || !tg.chatId) {
    return;
  }

  const now = new Date();
  const todayKey = getLocalDateKey(now.getTime());
  if (state.alertState?.lastDailyReportDate === todayKey) {
    return;
  }
  if (now.getHours() !== Number(dr.hour ?? 23)) {
    return;
  }

  const html = buildDailyReportHtml({
    snapshot: state.snapshot,
    settings: state.settings,
    payouts: state.payouts,
    accountCategory: state.accountCategory,
    verticals: state.verticals,
    campaignVertical: state.campaignVertical,
    accountVertical: state.accountVertical,
    alertLog: state.alertLog,
    now: now.getTime(),
  });

  try {
    await sendTelegramMessage(tg.botToken, tg.chatId, html);
    await updateState((cur) => ({
      ...cur,
      alertState: { ...cur.alertState, lastDailyReportDate: todayKey },
    }));
  } catch {
    // Will retry on next 15m tick if still within the hour
  }
}

// Lifecycle & Alarm Listeners
chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  await syncAlarms(state);
  await updateBadge(state);
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await getState();
  await syncAlarms(state);
  await updateBadge(state);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_REFRESH) {
    await runRefresh({ full: false });
  } else if (alarm.name === ALARM_DAILY) {
    await checkDailyReport();
  }
});

// Message Handler (strictly from this extension)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) {
    return false;
  }

  (async () => {
    switch (msg?.type) {
      case "grabToken":
        return await grabToken();

      case "refresh":
        return await runRefresh({ full: Boolean(msg.full) });

      case "loadPixels":
        return await handleLoadPixels(Boolean(msg.force));

      case "fbWrite":
        return await handleFbWrite(msg.action, msg.params);

      case "commentsAccess":
        return await handleCommentsAccess(Boolean(msg.force));

      case "commentsPosts":
        return await handleCommentsPosts();

      case "commentsLoad":
        return await handleCommentsLoad(msg.posts || msg.postIds);

      case "commentsBulk":
        return await handleCommentsBulk(msg.action, msg.items);

      case "testTelegram": {
        const state = await getState();
        const botToken = state.alerts?.telegram?.botToken;
        const chatId = state.alerts?.telegram?.chatId;
        await sendTelegramMessage(botToken, chatId, "✅ <b>LThelper</b>: тестовое уведомление успешно доставлено!");
        return { ok: true };
      }

      case "getState": {
        const state = await getState();
        return { ok: true, state };
      }

      case "syncAlarms": {
        const state = await getState();
        await syncAlarms(state);
        return { ok: true };
      }

      case "updateBadge": {
        await updateBadge();
        return { ok: true };
      }

      default:
        return { ok: false, error: "Неизвестная команда" };
    }
  })()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || "Внутренняя ошибка" });
    });

  return true;
});
