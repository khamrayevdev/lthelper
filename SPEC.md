# LThelper — Chrome extension spec (v0.1)

Personal tool for a Facebook media buyer. Shows all ad accounts with spend, limits, statuses
and **profit/ROI computed from pixel conversions × payout**. Runs checks in the background,
alerts via Chrome notifications and Telegram, keeps spend history with charts.

Write **original code**. Do NOT read, copy or adapt `../app.js`, `../background.js` or `../app.css`
(that is a different, third-party extension; this folder is a fresh project).

## Hard constraints
- Manifest V3, plain ES modules, **no build step, no npm, no external libraries, no CDN**.
  Everything runs as-is via `chrome://extensions → Load unpacked → LThelper/`.
- Charts: hand-written inline SVG.
- UI language: **Russian** for all user-facing text (user reads Russian/Uzbek; Russian is the FB-buyer lingo).
  Code/comments in English.
- Never send the FB token anywhere except `https://graph.facebook.com`. Telegram bot token only to
  `https://api.telegram.org`. No analytics, no remote config, no eval / new Function.
- Never put FB data into `innerHTML`; use `textContent` / DOM building (small `h(tag, attrs, ...children)` helper).
- **Read-only toward Facebook** in v0.1: only GET requests and the batch endpoint with GET items.
- Respect FB rate limits: read `x-business-use-case-usage`, `x-app-usage`, `x-ad-account-usage`
  headers; if any usage ≥ 85% or error code 4/17/32/613/80000-80014, pause all FB requests for
  `estimated_time_to_regain_access` minutes (min 5) and show this in the UI.

## File layout
```
LThelper/
  manifest.json
  icons/ (icon16.png icon32.png icon48.png icon128.png — provided separately, do not create)
  src/
    background.js        service worker (module): alarms, token grab, refresh, alerts, badge
    lib/graph.js         Graph API client (get, getAll w/ paging, batch ≤50, usage headers, backoff)
    lib/store.js         chrome.storage.local wrapper, defaults, migrations (schemaVersion)
    lib/fb.js            domain logic: load accounts, insights per period, conversions, history backfill, disapproved ads
    lib/metrics.js       pure functions: conversions from actions, revenue, profit, ROI, CPA, currency conversion
    lib/alerts.js        diff previous vs current snapshot → alert events; notifications + telegram
    lib/format.js        money/number/date formatting, status labels
  ui/
    app.html app.css app.js   popup (780×600) and full-tab mode (?view=tab → fluid width)
    views/accounts.js views/stats.js views/history.js views/settings.js views/alerts.js
    components/*.js (chart.js, table.js, toast.js, modal.js as needed)
  tests/metrics.test.html     opens in browser, runs pure-function asserts for lib/metrics.js & lib/alerts.js diff logic
```

## manifest.json
- name `LThelper`, version `0.1.0`, description (RU) "Спенд, лимиты, статусы и ROI всех кабинетов Facebook. Профит считается по конверсиям пикселя × выплате."
- permissions: `storage`, `unlimitedStorage`, `alarms`, `notifications`, `scripting`, `tabs`
- host_permissions: `https://graph.facebook.com/*`, `https://*.facebook.com/*`
- optional_host_permissions: `https://api.telegram.org/*`, `https://open.er-api.com/*`
  (request with `chrome.permissions.request` when the user enables Telegram / auto FX).
- action popup `ui/app.html`; background `src/background.js` type module; icons 16/32/48/128.
- commands: `_execute_action` suggested key `Alt+Shift+L`.

## Data model (chrome.storage.local)
```js
{
  schemaVersion: 1,
  profiles: [{ id, name, token, fbUserName, fbUserId, addedAt }],   // multiple FB tokens
  activeProfileId,
  apiVersion: "v23.0",
  settings: {
    refreshMin: 15,                 // background interval, 0 = off; options 5/10/15/30/60
    displayCurrency: "USD",         // "" = account currency
    fxRates: { EUR: 0.92, ... }, fxAuto: false, fxUpdatedAt,
    conversionEvent: "",            // FB action_type, e.g. "offsite_conversion.fb_pixel_purchase"; "" until chosen
    revenueMode: "payout",          // "payout" = conversions × payout ; "value" = pixel action_values for that event
    defaultPayout: 0,               // USD per conversion
    hideClosed: false,
    theme: "dark",                  // "dark" | "light"
    columns: {...}                  // toggleable table columns
  },
  payouts: { byCategory: {catId: usd}, byAccount: {act_id: usd}, byCampaign: {campaign_id: usd} },
  categories: [{ id, name, color }], accountCategory: { act_id: catId },
  notes: { act_id: "free text" },
  alerts: {
    enabled: true,
    onStatusChange: true, onBillingIssue: true, onDisapproved: true,
    limitPct: 85,                   // spend vs adtrust_dsl (daily limit) and vs spend_cap
    onLimitChange: true,            // adtrust_dsl went up/down
    roiBelow: null,                 // number or null: alert if today ROI < X% and spend ≥ minSpend
    minSpend: 20,
    dailyReport: { on: false, hour: 23 },  // telegram summary
    telegram: { on: false, botToken: "", chatId: "" },
    muted: { act_id: untilTs }
  },
  snapshot: { at, profileId, accounts: [...] },   // last full refresh (used by UI instantly + alert diff)
  history: { "YYYY-MM-DD": { act_id: { spend, conv, revenue } } },  // keep 120 days, USD
  alertLog: [{ at, type, accountId, text }],      // last 300
  rateLimit: { pausedUntil, reason }
}
```
Payout resolution order: campaign → account → category → defaultPayout.

## Facebook API (Graph v23.0)
- Validate token: `GET /me?fields=id,name`.
- Accounts: `GET /me/adaccounts?limit=200&fields=id,account_id,name,account_status,disable_reason,currency,timezone_name,amount_spent,spend_cap,balance,adtrust_dsl,business{id,name},funding_source_details,created_time` with paging.
  - `amount_spent`, `spend_cap`, `balance` are strings in **minor units** (cents) — divide by 100
    (except zero-decimal currencies: JPY, KRW, VND, CLP, COP, IDR? — keep a small set: JPY KRW VND CLP ISK HUF? use offset map, default 100).
  - `adtrust_dsl` = daily spend limit in major units, `-1` = unlimited.
  - account_status: 1 ACTIVE, 2 DISABLED, 3 UNSETTLED, 7 PENDING_RISK_REVIEW, 8 PENDING_SETTLEMENT,
    9 IN_GRACE_PERIOD, 100 PENDING_CLOSURE, 101 CLOSED. Map to RU labels + color.
- Insights via **batch** (≤50 per POST to `https://graph.facebook.com/v23.0/` with `batch=[{method:"GET",relative_url}]`, `include_headers=false`):
  `act_<id>/insights?date_preset=<p>&fields=spend,impressions,clicks,ctr,cpm,actions,action_values` for p in today, yesterday, last_7d, last_30d.
  Only for accounts not CLOSED/DISABLED-for-long (still query DISABLED accounts once: they may have spend).
- Campaign level (Stats view, on demand for one account or all active): `act_<id>/insights?level=campaign&date_preset=<p>&fields=campaign_id,campaign_name,spend,actions,action_values,impressions,clicks&limit=500`.
- History backfill (on first load per account, then daily): `act_<id>/insights?date_preset=last_30d&time_increment=1&fields=spend,actions,action_values` → fills `history`.
- Disapproved ads (background, only active accounts, max every 30 min): `act_<id>/ads?fields=id,name,campaign{name},ad_review_feedback&filtering=[{"field":"effective_status","operator":"IN","value":["DISAPPROVED"]}]&limit=50`.
- Discover conversion events: collect all `action_type` values seen in `actions` across accounts; settings shows a dropdown of them with counts (pixel ones first: `offsite_conversion.fb_pixel_*`, `offsite_conversion.custom.*`, `purchase`, `lead`, `complete_registration`). If `conversionEvent` is empty, UI shows a banner "Выберите событие конверсии" linking to settings.

## Token handling (background)
- "Перехватить токен" button → background: `chrome.tabs.query({url:"https://*.facebook.com/*"})`,
  `chrome.scripting.executeScript({world:"MAIN"})` a function that collects `/EAA[A-Za-z0-9]{60,}/g` matches
  from `window.__accessToken`, inline `<script>` texts (skip > 2 MB), local/sessionStorage. If none, fetch
  `https://adsmanager.facebook.com/adsmanager/manage/campaigns` with `credentials:"include"` and regex the HTML.
  Dedupe, validate each with `/me` + `/me/adaccounts?limit=1`; first valid wins. Save as a profile named by FB user name
  (update token if that fbUserId already exists). Timeouts on everything (8 s).
- Manual paste token also supported. Token shown masked (`EAA…last6`) with reveal/copy buttons.
- On error 190 (invalid token) → mark profile expired, badge "!" red, notification once.

## Background service worker
- `chrome.alarms` "refresh" every `refreshMin`; "daily" check every 15 min for the daily report hour.
- refresh = load accounts + insights(today) for active profile (cheap path); full (all periods) when popup asks.
  Save `snapshot`, update `history[today]`, run alert diff, update badge.
- Badge: today's total spend in display currency, compact (`$842`, `$1.2k`, `$12k`); background color
  green if today ROI ≥ 0, red if < 0, gray if no conversion event set; red "!" for expired token / new ban.
- Messages from UI: `{type:"grabToken"}`, `{type:"refresh", full:true}`, `{type:"testTelegram"}`, `{type:"getState"}`.
  Only accept messages whose `sender.id === chrome.runtime.id`.

## Alerts (lib/alerts.js — pure diff function + side-effect sender)
Events (deduped per account+type per day, respect `muted`):
- status changed (esp. → DISABLED / UNSETTLED / PENDING_RISK_REVIEW / IN_GRACE_PERIOD) — with disable_reason text
- billing issue (UNSETTLED, grace period)
- today spend ≥ limitPct% of adtrust_dsl; lifetime amount_spent ≥ limitPct% of spend_cap
- adtrust_dsl changed (limit up/down) — "Лимит вырос 50 → 250"
- new disapproved ads (by ad id, remember seen ids)
- ROI below threshold (once per day per account)
- token expired
Send to: `chrome.notifications` (icon128) + Telegram `sendMessage` (HTML parse_mode, escape text) if on.
Daily report (Telegram): totals spend / conversions / revenue / profit / ROI for today + top 5 accounts by spend + bans of the day.

## UI / design
Goal: cleaner and more convenient than typical buyer tools. Dense but calm.
- Dark theme default (bg `#0B0F17`, surface `#121826`, border `#1F2937`, text `#E5E7EB`, muted `#94A3B8`),
  accent gradient emerald→cyan (`#10B981`→`#06B6D4`) matching the logo; profit green `#22C55E`, loss red `#EF4444`, warn amber `#F59E0B`.
  Light theme via `[data-theme=light]` CSS variables. Font: system-ui stack, tabular numbers (`font-variant-numeric: tabular-nums`).
- Layout: header (logo 24px + "LThelper", profile switcher dropdown, period segmented control
  Сегодня/Вчера/7д/30д, refresh button with spin + "обновлено N мин назад", open-in-tab, settings) →
  **KPI strip**: Спенд · Конверсии · Доход · Профит · ROI · CPA for the selected period (with delta vs previous period where data exists) →
  tabs: Кабинеты · Статистика · История · Алерты · Настройки.
- **Кабинеты**: search, category filter chips, status filter (Все / Активные / Проблемные / Бан), sort by any column.
  Table rows: status dot + name (+ note icon, BM name small), category chip, spend (period), limit (adtrust_dsl, with mini progress bar of today spend vs limit), balance/billing, conv, revenue, profit (colored), ROI (colored pill), CPA.
  Row click → expandable detail: account id (copy), currency, timezone, card (funding_source_details.display_string), spend_cap, created date, per-account payout input, note textarea, mute alerts 24h, links to Ads Manager / Billing / Account Quality.
  Banned accounts dimmed at the bottom. Sticky table header. Totals row at bottom.
  Bulk: select rows → assign category / set payout.
- **Статистика**: campaign-level table for the chosen period across active accounts (lazy, with progress bar), group by account or category, per-campaign payout override input, ROI coloring, hide zero-spend toggle.
- **История**: stacked bar chart (SVG) spend per day (last 30/60/90 d) with profit line; filter by category/account; hover tooltip; table of days below.
- **Алерты**: settings for every alert type + Telegram (bot token, chat id, "Отправить тест" button, short RU instruction how to get them from @BotFather and @userinfobot) + log of last alerts.
- **Настройки**: profiles (add via grab / paste, rename, delete), conversion event dropdown, revenue mode, default payout, categories CRUD with color, payouts per category, currency (display + manual rates + auto FX toggle), refresh interval, theme, columns toggles, **Export CSV** (accounts for period; campaigns), **Export/Import settings JSON** (without tokens unless checkbox).
- Empty / loading / error / rate-limited states for every view. Onboarding card when no profile:
  1) Откройте Ads Manager 2) Нажмите «Перехватить токен».
- Popup 780×600; `?view=tab` full width up to 1400px.
- Keyboard: `/` focus search, `r` refresh, `1..5` tabs.

## Quality bar
- Every FB call has timeout + error mapping to a short RU message.
- No uncaught promise rejections; UI never stuck on spinner.
- `tests/metrics.test.html` covers: conversion extraction for chosen event, payout resolution order,
  revenue in both modes, ROI/CPA with zero spend/conv, currency conversion, minor-unit parsing, alert diff (status change, limit change, limit pct, dedupe).
- Keep files reasonably small and readable.

## v0.2 — vertical types, richer KPI, analytics (implement now)

Everything stays **read-only toward Facebook** (GET + batch of GETs). Keep all v0.1 constraints.
Bump manifest version to `0.2.0`. Add a `schemaVersion: 2` migration that fills the new defaults
without losing v0.1 data.

### A. Vertical types (PWA / NUTRA / SXEMKA)
- New state:
  ```js
  verticals: [
    { id: "pwa",    name: "PWA",    color: "#8B5CF6", keywords: ["pwa"] },
    { id: "nutra",  name: "NUTRA",  color: "#22C55E", keywords: ["nutra"] },
    { id: "sxemka", name: "SXEMKA", color: "#F59E0B", keywords: ["sxem", "схем"] }
  ],
  accountVertical: { act_id: verticalId },
  campaignVertical: { campaign_id: verticalId },
  payouts.byVertical: { verticalId: usd }
  ```
- Settings → new card **«Типы (вертикали)»**: add / rename / recolor / delete types, edit keywords
  (comma-separated), payout per type. Deleting a type removes its assignments.
- Type of a **campaign** resolves in order: `campaignVertical[id]` → first vertical whose keyword is a
  case-insensitive substring of the campaign name → `accountVertical[accountId]` → `null` («Без типа»).
  Put this in `lib/metrics.js` as a pure function `resolveVertical(...)` and test it.
- Payout resolution becomes: campaign → **vertical** → account → category → default. Update tests.
- Per-type numbers need campaign-level data. Data loading change:
  - background refresh (cheap path) additionally loads **campaign-level insights for today** for every
    account that had spend today (batch, `act_<id>/insights?level=campaign&date_preset=today&fields=campaign_id,campaign_name,spend,impressions,clicks,actions,action_values&limit=500`).
  - full refresh (popup) loads campaign-level for today, yesterday, last_7d, last_30d (only accounts with spend in that period).
  - stored as `snapshot.campaigns = { today: [...], yesterday: [...], last_7d: [...], last_30d: [...] }`,
    each row `{ accountId, campaignId, campaignName, spend, impressions, clicks, actions, action_values }` (spend in account currency).
  - history backfill switches to campaign level with `time_increment=1` (same batch), and history day entries
    gain `byVertical: { verticalId|"none": { spend, conv, revenue } }` next to the per-account entries.
- UI:
  - **Type switcher** chips right under the header, above the KPI strip: «Все · PWA · NUTRA · SXEMKA · Без типа»
    (colored dot per type). It is a global filter stored in UI state (`ui.vertical`).
  - When a type is selected: the KPI strip, the Кабинеты table numbers (sum of that type's campaigns in the account;
    accounts with no such campaigns are hidden), Статистика, История and Аналитика all show only that type.
  - When «Все» is selected, show a **type breakdown band** below the KPI strip: one compact card per type
    (+ «Без типа» if non-zero) with spend · profit · ROI and a thin bar showing its share of spend. Clicking a card selects that type.
  - Кабинеты → row detail: select «Тип кабинета».
  - Статистика: new column «Тип» with a select per campaign (writes `campaignVertical`), and group-by option «По типу» with subtotals.

### B. KPI strip: more cards + configurable
- Available cards (id → label): `spend` Спенд, `conv` Конверсии, `revenue` Доход, `profit` Профит, `roi` ROI,
  `cpa` CPA, `forecast` Прогноз спенда (only for «Сегодня»: spend ÷ elapsed share of the local day, hidden before 01:00),
  `ctr` CTR, `cpm` CPM, `cpc` CPC, `clicks` Клики, `impressions` Показы,
  `accounts` Кабинеты («12 акт · 2 проб · 1 бан»), `limitUse` Лимит загружен (Σ today spend ÷ Σ adtrust_dsl of active accounts with a limit, %).
- `settings.kpiCards`: ordered array of ids, default `["spend","profit","roi","conv","cpa","forecast","ctr","cpm","accounts"]`.
- Settings → «Карточки KPI»: checkbox per card + ↑/↓ to reorder.
- Strip layout: CSS grid `repeat(auto-fit, minmax(118px, 1fr))`, wraps to 2 rows when needed, never overflows.
- Deltas vs previous period stay as in v0.1 where data exists.

### C. New tab «Аналитика» (between История and Алерты)
On-demand («Загрузить» button, progress bar, cancel), uses the global period and type filter,
queries only accounts with spend > 0 in that period (from snapshot). Four sub-tabs:
1. **По часам** — `act_<id>/insights?level=campaign&date_preset=<p>&breakdowns=hourly_stats_aggregated_by_advertiser_time_zone&fields=campaign_id,campaign_name,spend,actions,action_values,impressions,clicks&limit=500`.
   SVG chart: 24 bars of spend, ROI line on a second axis; table below (hour, spend, conv, CPA, ROI). Highlight best/worst 3 hours.
2. **Гео** — same with `breakdowns=country`. Table: country (flag emoji from ISO code + code), spend, conv, CPA, revenue, profit, ROI; sortable.
3. **Плейсменты** — `breakdowns=publisher_platform,platform_position`. Same table shape.
4. **Креативы** — `act_<id>/insights?level=ad&date_preset=<p>&fields=ad_id,ad_name,campaign_id,campaign_name,spend,impressions,clicks,ctr,actions,action_values&limit=500`,
   then thumbnails via `GET /?ids=<≤50 ad ids>&fields=creative{thumbnail_url}` (batched). Table with 48px thumbnail,
   ad name, campaign, spend, CTR, conv, CPA, profit, ROI; sort by profit by default; toggle «Топ / Худшие».
   Thumbnails are plain `<img>` (no innerHTML); if a thumbnail fails, show a placeholder.
Revenue/type resolution for breakdown rows uses the campaign of the row (campaign → vertical → … payout chain).
Cache results per (period, profile) in memory for the popup session.

### D. Кабинеты: grouping
Control «Группировка: нет / BM / Категория / Тип». Group header rows with subtotal (spend, conv, revenue, profit, ROI)
and collapse/expand. With «Тип», an account appears under each type it has campaigns in (with that type's numbers).

### E. Tests
Extend `tests/metrics.test.js`: resolveVertical order + keyword matching, payout chain with vertical,
per-type aggregation from campaign rows, forecast calculation, kpiCards default/migration.

### F. Dev harness compatibility
The UI must keep working when `snapshot.campaigns` is missing (v0.1 data): per-type views show
«Нет данных по кампаниям — нажмите Обновить».

## v0.3 — «Пиксели» tab (implement now)

First feature that **writes** to Facebook. Safety rules below are mandatory. Bump manifest to `0.3.0`,
`schemaVersion: 3` migration (add new keys with defaults, keep everything else). No new permissions.

### Read side (lib/pixels.js, read-only, uses graph.js)
- Businesses: `GET me/businesses?fields=id,name&limit=100` (paged).
- Pixels: for each business `GET <bm_id>/adspixels?fields=id,name,last_fired_time,creation_time,is_unavailable,owner_business{id,name},enable_automatic_matching,automatic_matching_fields&limit=200`,
  plus for each non-closed ad account in the snapshot `act_<id>/adspixels?fields=<same>&limit=100` (batch ≤50) to catch pixels shared into accounts.
  Dedupe by pixel id; remember for each pixel which ad accounts returned it.
- Linked accounts: `GET <pixel_id>/shared_accounts?business=<owner_bm_id>&fields=id,account_id,name&limit=200` (batch).
- Stats (batch): `GET <pixel_id>/stats?aggregation=event&start_time=<unix now-7d>`. Response: `data: [{ start_time, aggregation, data: [{ value: "<EventName>", count }] }]` hourly buckets.
  Sum per event for last 24h and 7d (pure function `aggregatePixelStats(buckets, now)` in lib/pixels.js, tested).
- Health (pure fn `pixelHealth(lastFiredTime, now)`): never → `none` (gray «Нет событий»); < 1h `ok` (green); < 24h `warn` (amber); else `dead` (red).
- Cache in `state.pixels = { at, profileId, businesses:[...], items:[...] }`. Load on opening the tab if older than 10 min, plus a refresh button.

### Write side (src/lib/fbWrite.js) — strict allowlist
One exported `executeWrite(action, params, { token, apiVersion, rateLimit })`. Only these actions exist:

| action | method | path | body fields (exactly) |
|---|---|---|---|
| `createPixel` | POST | `<business_id>/adspixels` | `name` |
| `sharePixel` | POST | `<pixel_id>/shared_accounts` | `account_id` (digits, no `act_`), `business` |
| `unsharePixel` | DELETE | `<pixel_id>/shared_accounts` | `account_id`, `business` |
| `enableAutoMatching` | POST | `<pixel_id>` | `enable_automatic_matching=true`, `automatic_matching_fields` (JSON array, subset of `em,ph,fn,ln,ge,db,ct,st,zp,country,external_id`) |
| `capiTestEvent` | POST | `<pixel_id>/events` | `data` (JSON, built internally), `test_event_code`; uses the **CAPI token for that pixel**, never the FB session token |

- Every id must match `^\d{5,25}$`; name 1–100 chars, trimmed, no control chars. Unknown action, extra field,
  bad id → throw before any network call (RU message). Paths are built only from validated ids — never from free text.
- No automatic retries for writes. On network error/timeout say «Неизвестно, дошёл ли запрос до Facebook — проверьте результат, прежде чем повторять».
- Respect `rateLimit.pausedUntil` (refuse while paused) and read usage headers like graph.js.
- After success the UI re-reads the affected object (pixel / shared_accounts) and shows the verified state.
- Append every attempt to `state.writeLog` (keep 200): `{ at, action, pixelId, target, ok, error }` (never store tokens).
- Writes run in the background worker: UI sends `{ type: "fbWrite", action, params }`; the handler (sender check already exists)
  takes the token from the active profile / `capiTokens`, calls executeWrite, logs, returns `{ ok, result | error }`.
- `capiTestEvent` payload: `[{ event_name: "PageView", event_time: <unix now>, action_source: "website",
  event_source_url: "https://example.com/lthelper-test", user_data: { client_user_agent: navigator.userAgent,
  external_id: [sha256(random uuid)] } }]` (SHA-256 via crypto.subtle, hex lowercase).

### UI: new tab «Пиксели» (between Аналитика and Алерты)
- Toolbar: BM filter select, search (name/id), health filter chips (Все / Работают / Тишина / Без событий),
  «Создать пиксель» primary button, refresh button with «обновлено N мин назад».
- Table: health dot, name + id (copy), BM, «Последнее событие» (relative time), events 24h (top 3 event chips with counts),
  linked accounts count, AAM status chip, CAPI chip («Токен есть» / «Нет токена»). Sortable.
- Row expand:
  - Events table (event, 24h, 7d).
  - Linked accounts list, each with «Отвязать». «Привязать к кабинету» select listing snapshot accounts:
    accounts whose BM equals the pixel's owner BM are enabled; others disabled with hint «Кабинет в другом BM — Facebook не даст привязать».
  - «Включить расширенное сопоставление» (button shows the field checkboxes, default all) — hidden if already enabled with all fields.
  - **CAPI block**: link button «Создать токен в Events Manager ↗» opening
    `https://business.facebook.com/events_manager2/list/pixel/<pixel_id>/settings?business_id=<bm_id>` in a new tab;
    short RU hint: «Events Manager → Настройки → Conversions API → Сгенерировать маркер доступа. Скопируйте и вставьте сюда.»
    Token input (password type) + «Сохранить», saved token shown masked with Показать / Копировать / Удалить.
    Stored in `state.capiTokens = { pixelId: token }` (local only; excluded from JSON export unless «включить токены» is checked).
    «Тест CAPI»: input for test_event_code (hint: «Events Manager → Тестовые события → код TEST…»), sends capiTestEvent,
    shows Facebook's response (`events_received`, `fbtrace_id`) or the error.
  - Link «Открыть в Events Manager ↗».
- «Создать пиксель» modal: name, BM select (from businesses), optional «Сразу привязать к кабинету» (accounts of that BM).
- **Every write shows a confirmation modal first**: plain RU description of what will happen + a technical block
  `METHOD path` and the body fields (tokens masked). Buttons «Отмена» / «Выполнить». Nothing is sent without «Выполнить».
  Create+link = two steps listed in one confirmation, executed sequentially; stop if step 1 fails.
- Section «Журнал действий» at the bottom of the tab (last 20 from writeLog).

### Alert: pixel went silent
- New alert type `pixel_silent` (toggle in Алерты, default on, threshold hours default 3):
  background refreshes pixels at most every 30 min; if a pixel had events in the previous 24h and `last_fired_time`
  is older than the threshold → alert «Пиксель «X» молчит N ч». Dedupe per pixel per day.

### Tests (extend tests/metrics.test.js)
`aggregatePixelStats`, `pixelHealth`, and fbWrite validation: rejects unknown action, extra field, `act_`-prefixed or
non-digit ids, empty/too-long name, bad AAM field; accepts valid params (validation function exported separately, no network).

## v0.4 — per-type events, report timezone

- **Per-type events** (`metrics.js`: `EVENT_CATALOG`, `DEFAULT_VERTICAL_EVENTS`, `resolveEventPlan`, `evaluateConversions`).
  Each type tracks several events (count + cost per event), one of which is «Конверсии»; revenue is either the
  value of an event or count × payout. Defaults: PWA — Purchase (conv., revenue = value), Lead (installs),
  CompleteRegistration; NUTRA — Lead × payout; SXEMKA — Subscribe (conv.), Purchase (sales, revenue = value),
  Contact (dialogs). One event maps to several action_types in priority order; the first one present is used
  (no double counting). Campaigns without a type use the global event. Editable in Настройки → Типы.
- **Report timezone** (`tz.js`, header select). Account days fully inside the report-zone window are one
  aggregate query; partly covered days use the hourly breakdown filtered to the window. Applies to KPI,
  accounts, campaigns (Статистика) and the badge. History and Аналитика breakdowns stay in account time.
- 7д / 30д include today (time_range in the account's zone) — Facebook's presets end yesterday.

## v0.5 — «Комментарии» (comment moderation)

- Read (`src/lib/comments.js`): me/permissions + me/accounts (page tokens) → ads' posts via
  creative.effective_object_story_id → comments (newest 500 per post) read with the page token.
- Write (`fbWrite.js` allowlist): hideComment / unhideComment (POST <comment> is_hidden), deleteComment
  (sent as POST + method=delete). Page tokens live only in the background worker's memory (30 min).
- Bulk (`commentsBulk`): max 300 per call, all validated before the first send, 350 ms between requests, stops on
  rate limit / token / network error, never retried, one write-log entry per batch. Delete needs the count typed in.
- Page roles: classic tasks and New Pages Experience PROFILE_PLUS_* tasks.

## v0.6 — Instagram comments on ads

- creative.effective_instagram_media_id → <ig_media>/comments, read with the page token, then the profile token.
  Reading works on real accounts, also for ads without a connected Instagram account. Retries with minimal fields on #100.
- v0.6.5: hide / unhide / delete only when the page has a connected Instagram account (me/accounts
  instagram_business_account / connected_instagram_account); enforced in the background worker and the UI,
  otherwise read-only. Writes use the page token and still need Facebook to grant instagram_manage_comments.
  Not verified on a real account with a connected Instagram.
- v0.6.5 removed the Business Suite token search (v0.6.2–0.6.4); a stored igToken is dropped from profiles.

## v0.7 — creative ranking, loss alert

- **Аналитика → Креативы** (`lib/creatives.js`): «По названию» (default) merges ads with the same name from all accounts;
  "- Copy" / "— копия" endings are dropped. Type is part of the key; 01 and 001 stay separate. The row shows ad and
  account counts and up to 3 different thumbnails (different pictures = different creatives under one name).
  «По объявлениям» keeps one row per ad.
- **Alert `burn`** (`diffBurnAlerts`, alerts.burn {on, spend}, default on / $20): a campaign spent the threshold today
  with 0 primary conversions. Uses only campaign rows loaded in the same refresh. Repeats when spend doubles; day =
  report timezone or account timezone. Campaigns without a conversion event are skipped. Read-only.

## v0.8 — today against yesterday at the same hour

- `planSameHour` (tz.js), `loadSameHourYesterday` / `sameHourRows` (fb.js): yesterday 00:00 → the same clock time, in the
  report timezone or each account's own. Hourly insights per campaign; the hour in progress is counted by its elapsed share.
- `snapshot.sameHour` = {at, reportTz, byAccount, failed}. One query per account and hour (reused by `key`); loaded last in a
  refresh, and a failure only hides the comparison. Accounts in `failed` are left out of both sides.
- KPI strip («Сегодня» only): delta and «вчера …» lines use it instead of yesterday's full day; works with the type filter.
- «Прогноз спенда» uses each account's own day when no report timezone is set (it used the computer's clock before).
- Yesterday already has its late conversions and today does not, so today can look slightly worse than it is.

## v0.9 — speed and layout

- Refresh order: accounts → «Сегодня» → `snapshotPreview` message (the open popup shows it at once, nothing is saved, so
  alerts still compare saved snapshots) → other periods → side data in parallel → one save.
- `graphBatch` sends batches in parallel, at most 4 at once across all callers; results keep the request order.
- `snapshot.fullAt` + `needsFullRefresh`: opening the popup reloads only «Сегодня» when the other periods are under 20 min old
  and no new day has started. The refresh button always loads everything.
- A rate limit in side data or in the older periods no longer discards «Сегодня».
- `updateState` does not rewrite snapshot / history / pixels / alertLog when they did not change.
- Layout: sections on top; type filter and type numbers are one row of tiles; totals are one panel (main) and one line
  (the rest); both are shown only where they matter (TYPE_BAR_VIEWS, KPI_VIEWS). Settings open from the gear.
- `mount(#view-root)` keeps scroll and focus; a refresh does not rebuild a view while a field in it is being edited.
- UI memory in localStorage (`lt_ui_*`): last section, hidden FX hint, last time alerts were opened (badge = unread).

## v0.9.1 — types are opt-in

- No built-in types. A new install has none; PWA / NUTRA / SXEMKA are templates in «Типы» (`VERTICAL_TEMPLATES`).
- Schema v4 removes the three old automatic types if the user never set them up (no edits, events, payout, or assigned
  account/campaign). The same rule applies to settings files exported before v4. Set-up types stay.
- Without types, the type bar, the «Тип» column, «По типу» grouping and the account's type field are hidden.
- A type whose events were all removed uses the general event; template events do not come back.

## v0.9.2 — project links

- Footer on every screen: «Source» (GitHub repository) and «Telegram-канал» (t.me/traffdev).
- `README.md` with icons and screenshots in `docs/`; the screenshots use generated demo data.

## Backlog

- 24/7 alerts when Chrome is closed (needs a server; trade-off: the FB token would live outside the browser).
- Campaign write actions (pause/resume, budgets, auto-rules) — only with confirmation dialogs; not yet.
- Automatic CAPI token generation: intentionally not done (needs undocumented endpoints / system-user app; risk to the account).
