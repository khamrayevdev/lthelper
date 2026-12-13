/**
 * «Комментарии»: page access, ad posts, comment filtering and bulk moderation.
 * Page tokens stay in the background worker and are never handled by this view.
 */

import { formatDateTime } from "../../src/lib/format.js";
import { matchComment, parseKeywords } from "../../src/lib/comments.js";
import { describeTasks } from "../../src/lib/comments.js";
import { WRITE_ACTION_LABELS, buildWriteRequest, commentWriteAction } from "../../src/lib/fbWrite.js";
import { h, mount } from "../components/dom.js";
import { closeModal, openModal } from "../components/modal.js";

const DEFAULT_KEYWORDS = "обман, мошенник, развод, лохотрон, scam, fake, не платят, не выводят";
const LOAD_CHUNK_SIZE = 40;
const MAX_TABLE_ROWS = 300;
const MAX_BULK_ITEMS = 300;

const PERMISSION_LABELS = [
  ["pages_show_list", "Список страниц"],
  ["pages_read_engagement", "Чтение комментариев"],
  ["pages_manage_engagement", "Модерация комментариев"],
  ["instagram_basic", "Instagram: чтение"],
  ["instagram_manage_comments", "Instagram: модерация"],
];

const ACTION_BUTTON_LABELS = {
  hideComment: "Скрыть",
  unhideComment: "Показать",
  deleteComment: "Удалить",
};

let scopeReady = false;
let scopedProfileId = null;
let scopeVersion = 0;

let access = null;
let posts = [];
let commentsByPost = new Map();
let selectedPostIds = new Set();
let selectedCommentIds = new Set();

let accessLoading = false;
let postsLoading = false;
let commentsLoading = false;
let bulkLoading = false;
let accessAttempted = false;
let postsLoaded = false;

let accessError = "";
let postsError = "";
let postErrors = [];
let commentsProgress = null;
let bulkRunningCount = 0;
let bulkFailures = [];
let bulkStopped = "";

function resetProfileScope(profileId) {
  scopedProfileId = profileId;
  scopeReady = true;
  scopeVersion += 1;

  access = null;
  posts = [];
  commentsByPost = new Map();
  selectedPostIds = new Set();
  selectedCommentIds = new Set();

  accessLoading = false;
  postsLoading = false;
  commentsLoading = false;
  bulkLoading = false;
  accessAttempted = false;
  postsLoaded = false;

  accessError = "";
  postsError = "";
  postErrors = [];
  commentsProgress = null;
  bulkRunningCount = 0;
  bulkFailures = [];
  bulkStopped = "";
}

function ensureProfileScope(profileId) {
  if (!scopeReady || scopedProfileId !== profileId) resetProfileScope(profileId);
}

function ensureViewState(ctx) {
  if (!ctx.viewState || typeof ctx.viewState !== "object") ctx.viewState = {};
  if (!ctx.viewState.comments || typeof ctx.viewState.comments !== "object") {
    ctx.viewState.comments = {};
  }
  const vs = ctx.viewState.comments;
  if (!vs.filters || typeof vs.filters !== "object") vs.filters = {};
  const filters = vs.filters;

  if (typeof filters.keywords !== "string") filters.keywords = DEFAULT_KEYWORDS;
  if (typeof filters.links !== "boolean") filters.links = false;
  if (typeof filters.phones !== "boolean") filters.phones = false;
  if (typeof filters.includePage !== "boolean") filters.includePage = false;
  if (!["all", "visible", "hidden"].includes(filters.state)) filters.state = "all";
  if (!["all", "fb", "ig"].includes(filters.source)) filters.source = "all";
  if (typeof filters.search !== "string") filters.search = "";
  return vs;
}

function errorMessage(value, fallback = "Неизвестная ошибка") {
  const message = value?.error || value?.ruMessage || value?.message;
  if (message) return String(message);
  if (typeof value === "string" && value) return value;
  return fallback;
}

function rerender(root, ctx) {
  if (root?.isConnected && (!ctx.activeView || ctx.activeView === "comments")) {
    renderCommentsView(root, ctx);
  }
}

function isCurrent(version) {
  return version === scopeVersion;
}

function normalizePost(post) {
  const postId = String(post?.postId || "");
  return {
    postId,
    pageId: String(post?.pageId || postId.split("_")[0] || ""),
    pageName: String(post?.pageName || ""),
    canModerate: Boolean(post?.canModerate),
    igOnly: Boolean(post?.igOnly),
    canRead: post?.canRead === undefined ? Boolean(post?.canModerate) : Boolean(post?.canRead),
    accessReason: String(post?.accessReason || ""),
    ads: Array.isArray(post?.ads)
      ? post.ads.map((ad) => ({
          id: String(ad?.id || ""),
          name: String(ad?.name || ad?.id || "Без названия"),
          status: String(ad?.status || ""),
          campaignName: String(ad?.campaignName || ""),
        }))
      : [],
    accountIds: Array.isArray(post?.accountIds) ? post.accountIds.map(String) : [],
    igMediaIds: Array.isArray(post?.igMediaIds) ? post.igMediaIds.map(String).filter((id) => /^\d{6,25}$/.test(id)) : [],
    accountNames: Array.isArray(post?.accountNames) ? post.accountNames.map(String) : [],
  };
}

function normalizeComment(comment, postId) {
  const permalink = String(comment?.permalink || "");
  return {
    id: String(comment?.id || ""),
    postId: String(comment?.postId || postId),
    source: comment?.source === "ig" ? "ig" : "fb",
    mediaId: String(comment?.mediaId || ""),
    message: String(comment?.message || ""),
    createdAt: Number(comment?.createdAt || 0),
    fromId: String(comment?.fromId || ""),
    fromName: String(comment?.fromName || ""),
    isHidden: Boolean(comment?.isHidden),
    canHide: Boolean(comment?.canHide),
    canRemove: Boolean(comment?.canRemove),
    replies: Number(comment?.replies || 0),
    permalink: /^https:\/\/(www\.)?(facebook|instagram)\.com\//i.test(permalink) ? permalink : "",
  };
}

function allComments() {
  const result = [];
  for (const [postId, comments] of commentsByPost.entries()) {
    for (const comment of Array.isArray(comments) ? comments : []) {
      result.push(comment?.postId ? comment : normalizeComment(comment, postId));
    }
  }
  return result.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

function pruneCommentSelection(comments = allComments()) {
  const existing = new Set(comments.map((comment) => comment.id));
  for (const id of selectedCommentIds) {
    if (!existing.has(id)) selectedCommentIds.delete(id);
  }
}

async function loadAccess(root, ctx, force, notify = false) {
  if (accessLoading) return;
  const version = scopeVersion;
  accessAttempted = true;
  accessLoading = true;
  accessError = "";
  rerender(root, ctx);

  try {
    const response = await ctx.sendBgMessage({ type: "commentsAccess", force: Boolean(force) });
    if (!isCurrent(version)) return;
    if (!response?.ok) throw new Error(errorMessage(response, "Не удалось проверить доступ к страницам."));

    access = {
      permissions: response.permissions && typeof response.permissions === "object" ? response.permissions : {},
      pages: Array.isArray(response.pages) ? response.pages : [],
      pagesError: String(response.pagesError || ""),
      igLinkError: String(response.igLinkError || ""),
    };
    if (notify) ctx.showToast("Доступ к страницам обновлён", "success", 2200);
  } catch (error) {
    if (!isCurrent(version)) return;
    accessError = errorMessage(error, "Не удалось проверить доступ к страницам.");
    ctx.showToast(accessError, "danger", 4500);
  } finally {
    if (isCurrent(version)) {
      accessLoading = false;
      rerender(root, ctx);
    }
  }
}

function scheduleAccessLoad(root, ctx) {
  if (access || accessLoading || accessAttempted) return;
  accessAttempted = true;
  Promise.resolve().then(() => loadAccess(root, ctx, false));
}

async function loadPosts(root, ctx) {
  if (postsLoading || commentsLoading || bulkLoading) return;
  const version = scopeVersion;
  postsLoading = true;
  postsError = "";
  rerender(root, ctx);

  try {
    const response = await ctx.sendBgMessage({ type: "commentsPosts" });
    if (!isCurrent(version)) return;
    if (!response?.ok) throw new Error(errorMessage(response, "Не удалось загрузить посты реклам."));

    posts = (Array.isArray(response.posts) ? response.posts : []).map(normalizePost).filter((post) => post.postId);
    postsLoaded = true;
    postErrors = [];

    const availablePostIds = new Set(posts.filter((post) => post.canRead).map((post) => post.postId));
    selectedPostIds = new Set([...selectedPostIds].filter((id) => availablePostIds.has(id)));

    const currentPostIds = new Set(posts.map((post) => post.postId));
    for (const postId of commentsByPost.keys()) {
      if (!currentPostIds.has(postId)) commentsByPost.delete(postId);
    }
    pruneCommentSelection();
    ctx.showToast(`Посты загружены: ${posts.length}`, "success", 2200);
  } catch (error) {
    if (!isCurrent(version)) return;
    postsError = errorMessage(error, "Не удалось загрузить посты реклам.");
    ctx.showToast(postsError, "danger", 4500);
  } finally {
    if (isCurrent(version)) {
      postsLoading = false;
      rerender(root, ctx);
    }
  }
}

async function loadComments(root, ctx) {
  if (commentsLoading || postsLoading || bulkLoading) return;
  const postIds = posts
    .filter((post) => post.canRead && selectedPostIds.has(post.postId))
    .map((post) => post.postId);
  if (!postIds.length) {
    ctx.showToast("Выберите хотя бы один доступный пост", "warn", 3000);
    return;
  }

  const version = scopeVersion;
  commentsLoading = true;
  commentsProgress = { done: 0, total: postIds.length };
  postErrors = [];
  rerender(root, ctx);

  try {
    for (let offset = 0; offset < postIds.length; offset += LOAD_CHUNK_SIZE) {
      const chunk = postIds.slice(offset, offset + LOAD_CHUNK_SIZE);
      let response;
      try {
        const postMap = new Map(posts.map((post) => [post.postId, post]));
        response = await ctx.sendBgMessage({
          type: "commentsLoad",
          posts: chunk.map((postId) => ({ postId, igMediaIds: postMap.get(postId)?.igMediaIds || [] })),
        });
      } catch (error) {
        response = { ok: false, error: errorMessage(error, "Не удалось загрузить комментарии.") };
      }
      if (!isCurrent(version)) return;

      if (!response?.ok) {
        const message = errorMessage(response, "Не удалось загрузить комментарии.");
        for (const postId of chunk) {
          commentsByPost.delete(postId);
          postErrors.push({ postId, error: message });
        }
      } else {
        const results = new Map(
          (Array.isArray(response.results) ? response.results : []).map((item) => [String(item?.postId || ""), item]),
        );
        for (const postId of chunk) {
          const item = results.get(postId);
          if (!item) {
            commentsByPost.delete(postId);
            postErrors.push({ postId, error: "Facebook не вернул результат для этого поста." });
          } else if (item.error) {
            commentsByPost.delete(postId);
            postErrors.push({ postId, error: String(item.error) });
          } else {
            commentsByPost.set(
              postId,
              (Array.isArray(item.comments) ? item.comments : []).map((comment) => normalizeComment(comment, postId)),
            );
            for (const warning of Array.isArray(item.warnings) ? item.warnings : []) {
              postErrors.push({ postId, error: String(warning) });
            }
          }
        }
      }

      commentsProgress = {
        done: Math.min(postIds.length, offset + chunk.length),
        total: postIds.length,
      };
      pruneCommentSelection();
      rerender(root, ctx);
    }

    ctx.showToast(
      postErrors.length ? `Загрузка завершена с ошибками: ${postErrors.length}` : "Комментарии загружены",
      postErrors.length ? "warn" : "success",
      3200,
    );
  } finally {
    if (isCurrent(version)) {
      commentsLoading = false;
      commentsProgress = null;
      rerender(root, ctx);
    }
  }
}

function truncate(text, limit) {
  const value = String(text || "");
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function filteredComments(comments, filters) {
  const matcherFilters = {
    keywords: parseKeywords(filters.keywords),
    links: filters.links,
    phones: filters.phones,
    state: filters.state,
    includePage: filters.includePage,
  };
  const search = filters.search.trim().toLowerCase();

  return comments.filter((comment) => {
    if (filters.source !== "all" && comment.source !== filters.source) return false;
    const pageId = String(comment.postId || "").split("_")[0];
    if (!matchComment(comment, matcherFilters, pageId)) return false;
    if (!search) return true;
    return comment.message.toLowerCase().includes(search) || comment.fromName.toLowerCase().includes(search);
  });
}

function rerenderTextInput(root, ctx, input, selector) {
  const start = input.selectionStart;
  const end = input.selectionEnd;
  rerender(root, ctx);
  const next = root.querySelector(selector);
  if (!next) return;
  next.focus();
  if (typeof next.setSelectionRange === "function" && start !== null && end !== null) {
    next.setSelectionRange(start, end);
  }
}

function renderAccessCard(root, ctx) {
  const pages = Array.isArray(access?.pages) ? access.pages : [];
  const moderateCount = pages.filter((page) => page?.canModerate).length;
  const igLinkedCount = pages.filter((page) => page?.igLinked).length;
  // Instagram rights only matter when a page has its own Instagram account.
  const permissionLabels = PERMISSION_LABELS.filter(([key]) => igLinkedCount > 0 || !key.startsWith("instagram_"));
  const showRoleHint = Boolean(access && (pages.length === 0 || access.pagesError));

  return h(
    "section",
    { className: "card cm-card" },
    h(
      "div",
      { className: "cm-card-head" },
      h("h2", { className: "card-title" }, "Доступ к страницам"),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: accessLoading,
          onClick: () => loadAccess(root, ctx, true, true),
        },
        accessLoading ? "Проверяем…" : "Проверить доступ",
      ),
    ),
    access
      ? h(
          "div",
          { className: "cm-access-chips" },
          permissionLabels.map(([key, label]) => {
            const granted = Boolean(access.permissions?.[key]);
            return h(
              "span",
              { className: `cm-permission cm-permission--${granted ? "ok" : "bad"}` },
              granted ? "✓" : "✗",
              label,
            );
          }),
        )
      : h(
          "p",
          { className: "form-hint cm-access-placeholder" },
          accessLoading ? "Проверяем права Facebook…" : "Права ещё не проверены.",
        ),
    access
      ? h("div", { className: "cm-access-summary" }, `Страниц: ${pages.length}, можно модерировать: ${moderateCount}`)
      : null,
    access && pages.length
      ? h(
          "div",
          { className: "form-hint" },
          access.igLinkError
            ? `Не удалось проверить, подключён ли Instagram: ${access.igLinkError}`
            : igLinkedCount
              ? `Instagram подключён к страницам: ${igLinkedCount}. Скрывать и удалять комментарии Instagram можно только на них.`
              : "Instagram к страницам не подключён: комментарии Instagram можно только читать.",
        )
      : null,
    pages.length
      ? h(
          "details",
          { className: "cm-page-list" },
          h("summary", null, "Мои страницы и роли"),
          pages.map((page) =>
            h(
              "div",
              { className: "cm-page-item" },
              h("span", { className: page.canModerate ? "tone-profit" : page.hasToken ? "tone-warn" : "tone-loss" }, page.canModerate ? "✓" : page.hasToken ? "◐" : "✗"),
              h("b", null, page.name),
              h(
                "span",
                { className: "tone-muted" },
                Array.isArray(page.tasks)
                  ? ` — ${describeTasks(page.tasks)}${page.hasToken ? "" : " · нет токена страницы"}${page.igLinked ? " · Instagram подключён" : ""}`
                  : " — роль не получена",
              ),
            ),
          ),
        )
      : null,
    accessError ? h("div", { className: "form-hint tone-loss" }, accessError) : null,
    pages.length && pages.some((page) => !Array.isArray(page.tasks))
      ? h(
          "div",
          { className: "form-hint tone-warn" },
          "Фоновая часть расширения устарела: откройте chrome://extensions и нажмите ⟳ у LThelper, затем «Проверить доступ».",
        )
      : null,
    showRoleHint
      ? h(
          "div",
          { className: "form-hint cm-role-hint" },
          access.pagesError ? `Facebook сообщил: ${access.pagesError} ` : "",
          "Токен Ads Manager может не давать доступ к страницам. Нужна роль администратора или модератора на странице.",
        )
      : null,
  );
}

function renderPostRow(root, ctx, post) {
  const selected = selectedPostIds.has(post.postId);
  const firstAds = post.ads.slice(0, 2).map((ad) => ad.name);
  const remainingAds = Math.max(0, post.ads.length - firstAds.length);
  const adSummary = firstAds.length
    ? `Объявлений: ${post.ads.length} · ${firstAds.join(", ")}${remainingAds ? ` · ещё ${remainingAds}` : ""}`
    : `Объявлений: ${post.ads.length}`;
  const accountNames = post.accountNames.length ? post.accountNames.join(", ") : "—";

  return h(
    "div",
    { className: "cm-post-row" },
    h("input", {
      type: "checkbox",
      className: "cm-post-check",
      checked: selected,
      disabled: !post.canRead || postsLoading || commentsLoading || bulkLoading,
      title: post.accessReason,
      "aria-label": `Выбрать пост страницы ${post.pageName || post.pageId}`,
      onChange: (event) => {
        if (event.currentTarget.checked) selectedPostIds.add(post.postId);
        else selectedPostIds.delete(post.postId);
        rerender(root, ctx);
      },
    }),
    h(
      "div",
      { className: "cm-post-main" },
      h(
        "div",
        { className: "cm-post-page" },
        h("span", null, post.pageName || `Страница ${post.pageId}`),
        h(
          "a",
          {
            className: "cm-link",
            href: `https://www.facebook.com/${encodeURIComponent(post.postId)}`,
            target: "_blank",
            rel: "noopener",
          },
          "пост ↗",
        ),
        !post.canRead
          ? h("span", { className: "cm-no-access", title: post.accessReason }, "нет доступа")
          : post.igOnly
            ? h("span", { className: "cm-no-access cm-no-access--warn", title: post.accessReason }, "только Instagram")
            : !post.canModerate
            ? h("span", { className: "cm-no-access cm-no-access--warn", title: post.accessReason }, "только чтение")
            : null,
      ),
      h("div", { className: "cm-post-detail", title: adSummary }, adSummary),
      post.igMediaIds.length
        ? h("div", { className: "cm-post-detail" }, `Instagram: ${post.igMediaIds.length} публикац. — комментарии загрузятся вместе с Facebook`)
        : null,
      post.accessReason ? h("div", { className: "cm-post-reason" }, post.accessReason) : null,
    ),
    h("div", { className: "cm-post-accounts", title: accountNames }, `Кабинеты: ${accountNames}`),
  );
}

function renderPostErrors() {
  if (!postErrors.length) return null;
  const postMap = new Map(posts.map((post) => [post.postId, post]));
  return h(
    "ul",
    { className: "cm-errors" },
    postErrors.map((item) => {
      const post = postMap.get(item.postId);
      const label = post?.pageName ? `${post.pageName} (${item.postId})` : item.postId;
      return h("li", null, `${label}: ${item.error}`);
    }),
  );
}

function renderPostsCard(root, ctx) {
  const available = posts.filter((post) => post.canRead);
  const selectedCount = available.filter((post) => selectedPostIds.has(post.postId)).length;

  let listContent;
  if (posts.length) {
    listContent = h(
      "div",
      { className: "cm-post-list" },
      posts.map((post) => renderPostRow(root, ctx, post)),
    );
  } else if (postsLoading) {
    listContent = h(
      "div",
      { className: "initial-loader cm-post-loader" },
      h("span", { className: "spinner" }),
      h("span", null, "Ищем посты реклам…"),
    );
  } else {
    listContent = h(
      "p",
      { className: "form-hint cm-post-empty" },
      postsLoaded ? "Посты реклам не найдены." : "Загрузите посты, связанные с активными объявлениями.",
    );
  }

  return h(
    "section",
    { className: "card cm-card" },
    h(
      "div",
      { className: "cm-card-head" },
      h("h2", { className: "card-title" }, "Посты реклам"),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: postsLoading || commentsLoading || bulkLoading,
          onClick: () => loadPosts(root, ctx),
        },
        postsLoading ? "Загружаем…" : "Загрузить посты",
      ),
    ),
    postsError ? h("div", { className: "form-hint tone-loss" }, postsError) : null,
    listContent,
    renderPostErrors(),
    h(
      "div",
      { className: "cm-actions cm-post-actions" },
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: !available.length || postsLoading || commentsLoading || bulkLoading,
          onClick: () => {
            selectedPostIds = new Set(available.map((post) => post.postId));
            rerender(root, ctx);
          },
        },
        "Выбрать все доступные",
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--sm",
          disabled: !selectedPostIds.size || postsLoading || commentsLoading || bulkLoading,
          onClick: () => {
            selectedPostIds.clear();
            rerender(root, ctx);
          },
        },
        "Снять выбор",
      ),
      h(
        "button",
        {
          type: "button",
          className: "btn btn--primary",
          disabled: selectedCount === 0 || postsLoading || commentsLoading || bulkLoading,
          onClick: () => loadComments(root, ctx),
        },
        commentsLoading ? "Загружаем комментарии…" : `Загрузить комментарии (${selectedCount})`,
      ),
    ),
    commentsLoading && commentsProgress
      ? h(
          "div",
          { className: "cm-progress", role: "status" },
          `Загружено постов: ${commentsProgress.done} из ${commentsProgress.total}`,
        )
      : null,
  );
}

function renderFilterCard(root, ctx, vs, foundCount, totalCount, selectedCount) {
  const filters = vs.filters;
  const keywordInput = h("textarea", {
    className: "textarea cm-keywords",
    rows: "3",
    value: filters.keywords,
    "aria-label": "Ключевые слова",
    onInput: (event) => {
      filters.keywords = event.currentTarget.value;
      rerenderTextInput(root, ctx, event.currentTarget, ".cm-keywords");
    },
  });
  const searchInput = h("input", {
    type: "search",
    className: "input cm-search",
    value: filters.search,
    placeholder: "Поиск по тексту или автору",
    "aria-label": "Поиск по тексту комментария или автору",
    onInput: (event) => {
      filters.search = event.currentTarget.value;
      rerenderTextInput(root, ctx, event.currentTarget, ".cm-search");
    },
  });

  const filterCheck = (key, label) =>
    h(
      "label",
      { className: "check-label" },
      h("input", {
        type: "checkbox",
        checked: filters[key],
        onChange: (event) => {
          filters[key] = event.currentTarget.checked;
          rerender(root, ctx);
        },
      }),
      label,
    );

  return h(
    "section",
    { className: "card cm-card" },
    h("h2", { className: "card-title" }, "Фильтр"),
    h(
      "div",
      { className: "cm-filter-fields" },
      h(
        "label",
        { className: "cm-keyword-field" },
        h("span", { className: "cm-field-label" }, "Ключевые слова через запятую или с новой строки"),
        keywordInput,
      ),
      h(
        "div",
        { className: "cm-filter-side" },
        h(
          "div",
          { className: "cm-filter-checks" },
          filterCheck("links", "Со ссылками"),
          filterCheck("phones", "С телефонами"),
          filterCheck("includePage", "Включая ответы страницы"),
        ),
        searchInput,
      ),
    ),
    h(
      "div",
      { className: "cm-filter-state" },
      h(
        "div",
        { className: "segmented", role: "group", "aria-label": "Статус комментария" },
        [
          ["all", "Все"],
          ["visible", "Видимые"],
          ["hidden", "Скрытые"],
        ].map(([value, label]) =>
          h(
            "button",
            {
              type: "button",
              className: `segment${filters.state === value ? " is-active" : ""}`,
              "aria-pressed": String(filters.state === value),
              onClick: () => {
                filters.state = value;
                rerender(root, ctx);
              },
            },
            label,
          ),
        ),
      ),
      h(
        "div",
        { className: "segmented", role: "group", "aria-label": "Площадка" },
        [
          ["all", "FB + IG"],
          ["fb", "Facebook"],
          ["ig", "Instagram"],
        ].map(([value, label]) =>
          h(
            "button",
            {
              type: "button",
              className: `segment${filters.source === value ? " is-active" : ""}`,
              "aria-pressed": String(filters.source === value),
              onClick: () => {
                filters.source = value;
                rerender(root, ctx);
              },
            },
            label,
          ),
        ),
      ),
      h("div", { className: "cm-match-summary" }, `Найдено ${foundCount} из ${totalCount} · выбрано ${selectedCount}`),
    ),
  );
}

function commentPageName(comment, postsById) {
  return postsById.get(comment.postId)?.pageName || "—";
}

function renderCommentsTable(root, ctx, filtered, postsById) {
  const shown = filtered.slice(0, MAX_TABLE_ROWS);
  const allFilteredSelected = filtered.length > 0 && filtered.every((comment) => selectedCommentIds.has(comment.id));
  const someFilteredSelected = filtered.some((comment) => selectedCommentIds.has(comment.id));
  const headerCheckbox = h("input", {
    type: "checkbox",
    checked: allFilteredSelected,
    disabled: filtered.length === 0 || commentsLoading || bulkLoading,
    "aria-label": "Выбрать все найденные комментарии",
    onChange: (event) => {
      for (const comment of filtered) {
        if (event.currentTarget.checked) selectedCommentIds.add(comment.id);
        else selectedCommentIds.delete(comment.id);
      }
      rerender(root, ctx);
    },
  });
  headerCheckbox.indeterminate = someFilteredSelected && !allFilteredSelected;

  return h(
    "div",
    { className: "table-scroll cm-table-wrap" },
    h(
      "table",
      { className: "data-table cm-table" },
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          h("th", { className: "cm-check-cell" }, headerCheckbox),
          h("th", { className: "cm-author-cell" }, "Автор"),
          h("th", { className: "cm-message-cell" }, "Комментарий"),
          h("th", { className: "cm-date-cell" }, "Дата"),
          h("th", { className: "cm-status-cell" }, "Статус"),
          h("th", { className: "cm-page-cell" }, "Страница"),
          h("th", { className: "cm-link-cell", "aria-label": "Ссылка" }, "↗"),
        ),
      ),
      h(
        "tbody",
        null,
        shown.length
          ? shown.map((comment) => {
              const message = comment.message || "Без текста";
              const author = comment.fromName || "Без имени";
              return h(
                "tr",
                { className: `data-row${comment.isHidden ? " cm-row--hidden" : ""}` },
                h(
                  "td",
                  { className: "cm-check-cell" },
                  h("input", {
                    type: "checkbox",
                    checked: selectedCommentIds.has(comment.id),
                    disabled: commentsLoading || bulkLoading,
                    "aria-label": `Выбрать комментарий автора ${author}`,
                    onChange: (event) => {
                      if (event.currentTarget.checked) selectedCommentIds.add(comment.id);
                      else selectedCommentIds.delete(comment.id);
                      rerender(root, ctx);
                    },
                  }),
                ),
                h(
                  "td",
                  { className: "cm-author-cell", title: author },
                  h("span", { className: `cm-src cm-src--${comment.source}` }, comment.source === "ig" ? "IG" : "FB"),
                  h("span", { className: "cm-cell-clip" }, author),
                ),
                h(
                  "td",
                  { className: "cm-message-cell", title: comment.message },
                  h("span", { className: comment.message ? "" : "tone-muted" }, truncate(message, 180)),
                ),
                h("td", { className: "cm-date-cell" }, formatDateTime(comment.createdAt)),
                h(
                  "td",
                  { className: `cm-status-cell${comment.isHidden ? " tone-muted" : ""}` },
                  comment.isHidden ? "Скрыт" : "Виден",
                ),
                h(
                  "td",
                  { className: "cm-page-cell", title: commentPageName(comment, postsById) },
                  h("span", { className: "cm-cell-clip" }, commentPageName(comment, postsById)),
                ),
                h(
                  "td",
                  { className: "cm-link-cell" },
                  comment.permalink
                    ? h(
                        "a",
                        {
                          className: "cm-link",
                          href: comment.permalink,
                          target: "_blank",
                          rel: "noopener",
                          title: comment.source === "ig" ? "Открыть публикацию в Instagram" : "Открыть комментарий в Facebook",
                          "aria-label": comment.source === "ig" ? "Открыть публикацию в Instagram" : "Открыть комментарий в Facebook",
                        },
                        "↗",
                      )
                    : h("span", { className: "tone-muted" }, "—"),
                ),
              );
            })
          : h("tr", null, h("td", { className: "cm-table-empty", colspan: "7" }, "Комментарии не найдены.")),
      ),
    ),
  );
}

function prepareBulkAction(action, selectedComments) {
  const applicable = [];
  const reasons = new Map();
  const skip = (reason) => reasons.set(reason, (reasons.get(reason) || 0) + 1);

  for (const comment of selectedComments) {
    if (comment.source === "ig" && !comment.canHide) {
      skip("Instagram не подключён к странице");
    } else if (action === "hideComment") {
      if (comment.isHidden) skip("уже скрыты");
      else if (!comment.canHide) skip("нет права скрыть");
      else applicable.push(comment);
    } else if (action === "unhideComment") {
      if (!comment.isHidden) skip("уже видны");
      else applicable.push(comment);
    } else if (action === "deleteComment") {
      if (!comment.canRemove) skip("нет права удалить");
      else applicable.push(comment);
    }
  }

  const skipped = selectedComments.length - applicable.length;
  const skipText = skipped
    ? `Пропущено: ${skipped} (${[...reasons.entries()].map(([reason, count]) => `${count} — ${reason}`).join("; ")}).`
    : "";
  return { applicable, skipped, skipText };
}

function confirmBulkAction(action, comments, request, skipText) {
  return new Promise((resolve) => {
    if (!document.getElementById("modal-root")) {
      resolve(false);
      return;
    }

    let settled = false;
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(confirmed);
    };

    const pageCount = new Set(comments.map((comment) => comment.postId.split("_")[0])).size;
    const isDelete = action === "deleteComment";
    const confirmButton = h(
      "button",
      {
        type: "button",
        className: isDelete ? "btn btn--danger" : "btn btn--primary",
        disabled: isDelete,
        onClick: () => finish(true),
      },
      ACTION_BUTTON_LABELS[action],
    );

    const body = h(
      "div",
      { className: "write-confirm cm-confirm" },
      h(
        "p",
        { className: "write-confirm__description" },
        `Будет обработано ${comments.length} комментариев на ${pageCount} страницах`,
      ),
      skipText ? h("div", { className: "cm-confirm-skip" }, skipText) : null,
      action === "hideComment" || action === "unhideComment"
        ? h(
            "div",
            { className: "write-confirm__warning" },
            "Скрытие обратимо: комментарий видит только автор и его друзья",
          )
        : h("div", { className: "cm-delete-warning" }, "Удаление необратимо"),
      h(
        "ol",
        { className: "cm-confirm-preview" },
        comments.slice(0, 5).map((comment) => h("li", null, comment.message || "Без текста")),
      ),
      comments.length > 5 ? h("div", { className: "form-hint" }, `И ещё ${comments.length - 5} комментариев`) : null,
      h(
        "details",
        { className: "cm-confirm-technical" },
        h("summary", null, "Технически"),
        h(
          "div",
          { className: "write-confirm-request" },
          h("span", { className: `write-method write-method--${request.method.toLowerCase()}` }, request.method),
          h("code", null, request.path),
        ),
        h("pre", { className: "write-confirm-body" }, JSON.stringify(request.body, null, 2)),
      ),
      isDelete
        ? h(
            "label",
            { className: "cm-delete-field" },
            h("span", null, `Введите число ${comments.length} для подтверждения`),
            h("input", {
              type: "text",
              className: "input cm-delete-confirm",
              inputmode: "numeric",
              autocomplete: "off",
              "aria-label": `Введите число ${comments.length} для подтверждения удаления`,
              onInput: (event) => {
                confirmButton.disabled = event.currentTarget.value !== String(comments.length);
              },
            }),
          )
        : null,
    );

    openModal({
      title: WRITE_ACTION_LABELS[action],
      body,
      actions: [
        h("button", { type: "button", className: "btn", onClick: () => finish(false) }, "Отмена"),
        confirmButton,
      ],
      onClose: () => {
        if (settled) return;
        settled = true;
        resolve(false);
      },
    });
  });
}

function applySuccessfulBulkResult(action, successfulIds) {
  if (!successfulIds.size) return;
  for (const [postId, comments] of commentsByPost.entries()) {
    if (action === "deleteComment") {
      commentsByPost.set(
        postId,
        comments.filter((comment) => !successfulIds.has(comment.id)),
      );
    } else {
      commentsByPost.set(
        postId,
        comments.map((comment) =>
          successfulIds.has(comment.id) ? { ...comment, isHidden: action === "hideComment" } : comment,
        ),
      );
    }
  }
}

async function runBulkAction(root, ctx, action) {
  if (bulkLoading || postsLoading || commentsLoading) return;
  if (bulkFailures.length || bulkStopped) {
    bulkFailures = [];
    bulkStopped = "";
    rerender(root, ctx);
  }
  const comments = allComments();
  const selected = comments.filter((comment) => selectedCommentIds.has(comment.id));
  const { applicable, skipText } = prepareBulkAction(action, selected);

  if (!applicable.length) {
    ctx.showToast(skipText || "Для этого действия нет подходящих комментариев", "warn", 4200);
    return;
  }
  if (applicable.length > MAX_BULK_ITEMS) {
    ctx.showToast(`Для действия выбрано ${applicable.length} комментариев. Сузьте выбор до 300.`, "warn", 4500);
    return;
  }

  let requests;
  try {
    requests = applicable.map((comment) =>
      buildWriteRequest(commentWriteAction(action, comment.source), {
        commentId: comment.id,
        pageId: comment.postId.split("_")[0],
      }),
    );
  } catch (error) {
    ctx.showToast(errorMessage(error, "Неверные данные комментария."), "danger", 4500);
    return;
  }

  const version = scopeVersion;
  const confirmed = await confirmBulkAction(action, applicable, requests[0], skipText);
  if (!confirmed || !isCurrent(version)) return;

  bulkFailures = [];
  bulkStopped = "";
  bulkLoading = true;
  bulkRunningCount = applicable.length;
  rerender(root, ctx);

  const items = applicable.map((comment) => ({
    commentId: comment.id,
    pageId: comment.postId.split("_")[0],
    source: comment.source,
  }));

  try {
    const response = await ctx.sendBgMessage({ type: "commentsBulk", action, items });
    if (!isCurrent(version)) return;
    if (!response?.ok) {
      const message = errorMessage(response, "Не удалось выполнить действие.");
      bulkFailures = items.map((item) => ({ commentId: item.commentId, error: message }));
      ctx.showToast(message, "danger", 5000);
      return;
    }

    const results = Array.isArray(response.results) ? response.results : [];
    const successfulIds = new Set(
      results.filter((result) => result?.ok).map((result) => String(result.commentId || "")),
    );
    const processedIds = new Set(
      results.filter((result) => !result?.skipped).map((result) => String(result?.commentId || "")),
    );
    applySuccessfulBulkResult(action, successfulIds);
    for (const id of processedIds) selectedCommentIds.delete(id);

    bulkFailures = results
      .filter((result) => !result?.ok)
      .map((result) => ({
        commentId: String(result?.commentId || "—"),
        error: String(result?.error || "Неизвестная ошибка"),
      }));
    bulkStopped = String(response.stopped || "");

    const done = Number(response.done || 0);
    const failed = Number(response.failed || 0);
    ctx.showToast(`Готово: ${done} из ${items.length}`, failed > 0 ? "warn" : "success", 3500);
    if (bulkStopped) ctx.showToast(`Остановлено: ${bulkStopped}`, "warn", 5200);
  } catch (error) {
    if (!isCurrent(version)) return;
    const message = errorMessage(error, "Не удалось выполнить действие.");
    bulkFailures = items.map((item) => ({ commentId: item.commentId, error: message }));
    ctx.showToast(message, "danger", 5000);
  } finally {
    if (isCurrent(version)) {
      bulkLoading = false;
      bulkRunningCount = 0;
      pruneCommentSelection();
      rerender(root, ctx);
    }
  }
}

function renderBulkControls(root, ctx, selectedCount) {
  if (!selectedCount) return null;
  const seconds = Math.max(1, Math.ceil(bulkRunningCount * 0.4));
  return h(
    "div",
    { className: `cm-bulk-bar${bulkLoading ? " cm-bulk-bar--busy" : ""}` },
    h(
      "div",
      { className: "cm-bulk-status", role: bulkLoading ? "status" : null },
      bulkLoading ? `Выполняется… это может занять ~${seconds} сек` : `Выбрано комментариев: ${selectedCount}`,
    ),
    h(
      "button",
      {
        type: "button",
        className: "btn btn--sm",
        disabled: bulkLoading || postsLoading || commentsLoading,
        onClick: () => runBulkAction(root, ctx, "hideComment"),
      },
      `Скрыть (${selectedCount})`,
    ),
    h(
      "button",
      {
        type: "button",
        className: "btn btn--sm",
        disabled: bulkLoading || postsLoading || commentsLoading,
        onClick: () => runBulkAction(root, ctx, "unhideComment"),
      },
      `Показать (${selectedCount})`,
    ),
    h(
      "button",
      {
        type: "button",
        className: "btn btn--sm btn--danger",
        disabled: bulkLoading || postsLoading || commentsLoading,
        onClick: () => runBulkAction(root, ctx, "deleteComment"),
      },
      `Удалить (${selectedCount})`,
    ),
  );
}

function renderBulkFeedback() {
  if (!bulkStopped && !bulkFailures.length) return null;
  return h(
    "div",
    { className: "cm-bulk-feedback" },
    bulkStopped ? h("div", { className: "cm-stopped" }, `Остановлено: ${bulkStopped}`) : null,
    bulkFailures.length
      ? h(
          "ul",
          { className: "cm-failures" },
          bulkFailures.map((item) => h("li", null, `${item.commentId}: ${item.error}`)),
        )
      : null,
  );
}

function renderCommentsCard(root, ctx, filtered, postsById, selectedCount) {
  return h(
    "section",
    { className: "card cm-card" },
    h("h2", { className: "card-title" }, "Комментарии"),
    renderCommentsTable(root, ctx, filtered, postsById),
    filtered.length > MAX_TABLE_ROWS
      ? h(
          "div",
          { className: "cm-limit-note" },
          `Показаны первые ${MAX_TABLE_ROWS} из ${filtered.length}. Сузьте фильтр, чтобы увидеть остальные.`,
        )
      : null,
    renderBulkControls(root, ctx, selectedCount),
    renderBulkFeedback(),
  );
}

export function renderCommentsView(root, ctx) {
  const profileId = ctx.state?.activeProfileId ? String(ctx.state.activeProfileId) : null;
  ensureProfileScope(profileId);

  if (!profileId) {
    mount(
      root,
      h(
        "div",
        { className: "card cm-empty-card" },
        h("h2", { className: "card-title" }, "Комментарии"),
        h(
          "p",
          { className: "form-hint" },
          "Добавьте профиль Facebook в разделе «Настройки», чтобы загружать и модерировать комментарии.",
        ),
      ),
    );
    return;
  }

  const vs = ensureViewState(ctx);
  const comments = allComments();
  pruneCommentSelection(comments);
  const filtered = filteredComments(comments, vs.filters);
  const selectedCount = comments.filter((comment) => selectedCommentIds.has(comment.id)).length;
  const postsById = new Map(posts.map((post) => [post.postId, post]));

  mount(
    root,
    h(
      "div",
      { className: "cm-view" },
      renderAccessCard(root, ctx),
      renderPostsCard(root, ctx),
      renderFilterCard(root, ctx, vs, filtered.length, comments.length, selectedCount),
      renderCommentsCard(root, ctx, filtered, postsById, selectedCount),
      h(
        "footer",
        { className: "cm-footer-hint" },
        "Совет: в настройках страницы Facebook есть встроенный фильтр по ключевым словам — он скрывает комментарии автоматически и круглосуточно.",
      ),
    ),
  );

  scheduleAccessLoad(root, ctx);
}
