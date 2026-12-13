import {
  parseMinorUnits,
  convertCurrency,
  extractConversions,
  extractActionValue,
  resolveVertical,
  resolvePayout,
  computeRevenue,
  computeMetrics,
  computeSpendForecast,
  aggregateCampaignsByVertical,
  collectActionTypes,
  fxStatus,
  resolveEventPlan,
  evaluateConversions,
} from "../src/lib/metrics.js";
import {
  SCHEMA_VERSION,
  VERTICAL_TEMPLATES,
  DEFAULT_KPI_CARDS,
  MAX_WRITE_LOG,
  exportConfigJson,
  mergeImportedConfig,
  migrateState,
} from "../src/lib/store.js";
import { diffAlerts } from "../src/lib/alerts.js";
import { aggregatePixelStats, pixelHealth } from "../src/lib/pixels.js";
import { buildWriteRequest } from "../src/lib/fbWrite.js";

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function assertEqual(actual, expected, msg = "") {
  if (actual !== expected) {
    throw new Error(`${msg ? `${msg}: ` : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertApprox(actual, expected, eps = 1e-6, msg = "") {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${msg ? `${msg}: ` : ""}expected ~${expected}, got ${actual}`);
  }
}

function assertTrue(cond, msg = "expected true") {
  if (!cond) throw new Error(msg);
}

function assertThrows(fn, expectedText = "") {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  if (!thrown) throw new Error("expected function to throw");
  const message = String(thrown.ruMessage || thrown.message || thrown);
  if (expectedText && !message.includes(expectedText)) {
    throw new Error(`expected error containing ${JSON.stringify(expectedText)}, got ${JSON.stringify(message)}`);
  }
  return thrown;
}

// 1. Minor unit parsing
test("parseMinorUnits: standard USD cents & zero-decimal currencies", () => {
  assertApprox(parseMinorUnits("12345", "USD"), 123.45);
  assertApprox(parseMinorUnits("5000", "EUR"), 50);
  assertApprox(parseMinorUnits("15000", "JPY"), 15000);
  assertApprox(parseMinorUnits("250000", "VND"), 250000);
  assertApprox(parseMinorUnits("80000", "KRW"), 80000);
  assertEqual(parseMinorUnits(null, "USD"), 0);
});

// 2. Currency conversion
test("convertCurrency: USD <-> EUR <-> UAH and account currency passthrough", () => {
  const fx = { USD: 1, EUR: 0.92, UAH: 41.2 };
  assertApprox(convertCurrency(92, "EUR", "USD", fx), 100);
  assertApprox(convertCurrency(100, "USD", "EUR", fx), 92);
  assertApprox(convertCurrency(92, "EUR", "UAH", fx), 4120);
  assertApprox(convertCurrency(55, "EUR", "", fx), 55);
  assertApprox(convertCurrency(55, "EUR", "EUR", fx), 55);
});

// 3. Conversion extraction
test("extractConversions & extractActionValue for chosen event", () => {
  const actions = [
    { action_type: "link_click", value: "120" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "7" },
  ];
  const values = [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "315.5" }];
  assertEqual(extractConversions(actions, "offsite_conversion.fb_pixel_purchase"), 7);
  assertEqual(extractConversions(actions, "lead"), 0);
  assertEqual(extractConversions(actions, ""), 0);
  assertApprox(extractActionValue(values, "offsite_conversion.fb_pixel_purchase"), 315.5);
});

// 4. Payout resolution order: campaign -> account -> category -> default
test("resolvePayout follows campaign -> account -> category -> default", () => {
  const payouts = {
    byCampaign: { cmp_1: 45 },
    byAccount: { act_1: 30, act_2: 0 },
    byCategory: { cat_1: 20 },
  };
  assertEqual(
    resolvePayout({
      campaignId: "cmp_1",
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    45,
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    30,
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      accountId: "act_2",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    0,
    "explicit 0 override should win",
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      accountId: "act_none",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    20,
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      accountId: "act_none",
      categoryId: "cat_none",
      payouts,
      defaultPayout: 10,
    }),
    10,
  );
});

// 5. Revenue in both modes
test("computeRevenue supports payout and value modes", () => {
  assertApprox(computeRevenue({ conversions: 8, payoutUsd: 25, actionValueUsd: 999, revenueMode: "payout" }), 200);
  assertApprox(computeRevenue({ conversions: 8, payoutUsd: 25, actionValueUsd: 340.5, revenueMode: "value" }), 340.5);
});

// 6. ROI / CPA with zero spend & zero conversions
test("computeMetrics handles zero spend and zero conversions safely", () => {
  const normal = computeMetrics({ spend: 100, conversions: 5, revenue: 150 });
  assertApprox(normal.profit, 50);
  assertApprox(normal.roi, 50);
  assertApprox(normal.cpa, 20);

  const zeroSpend = computeMetrics({ spend: 0, conversions: 2, revenue: 40 });
  assertEqual(zeroSpend.roi, null);
  assertApprox(zeroSpend.cpa, 0);

  const zeroConv = computeMetrics({ spend: 50, conversions: 0, revenue: 0 });
  assertApprox(zeroConv.profit, -50);
  assertApprox(zeroConv.roi, -100);
  assertEqual(zeroConv.cpa, null);
});

// 7. Action types discovery ranking
test("collectActionTypes prioritizes pixel events", () => {
  const ranked = collectActionTypes([
    {
      insights: {
        today: {
          actions: [
            { action_type: "link_click", value: "10" },
            { action_type: "purchase", value: "2" },
            { action_type: "offsite_conversion.fb_pixel_lead", value: "3" },
          ],
        },
      },
    },
  ]);
  assertEqual(ranked[0].actionType, "offsite_conversion.fb_pixel_lead");
  assertEqual(ranked[1].actionType, "purchase");
  assertEqual(ranked[2].actionType, "link_click");
});

// 8. Alert diff: status change, limit change, limit pct, dedupe, mute
test("diffAlerts detects status change, limit change, limit pct, and dedupes", () => {
  const now = new Date("2026-12-11T12:00:00Z").getTime();
  const prevSnapshot = {
    at: now - 600000,
    accounts: [
      {
        id: "act_1",
        name: "Buyer Acc 1",
        status: 1,
        disableReason: 0,
        currency: "USD",
        amountSpent: 100,
        spendCap: 500,
        adtrustDsl: 50,
        insights: { today: { spend: 20, actions: [] } },
      },
      {
        id: "act_2",
        name: "Buyer Acc 2",
        status: 1,
        disableReason: 0,
        currency: "USD",
        amountSpent: 450,
        spendCap: 500,
        adtrustDsl: 250,
        insights: { today: { spend: 220, actions: [] } },
      },
    ],
  };

  const nextSnapshot = {
    at: now,
    accounts: [
      {
        id: "act_1",
        name: "Buyer Acc 1",
        status: 2,
        disableReason: 3,
        currency: "USD",
        amountSpent: 100,
        spendCap: 500,
        adtrustDsl: 250,
        insights: { today: { spend: 20, actions: [] } },
      },
      {
        id: "act_2",
        name: "Buyer Acc 2",
        status: 1,
        disableReason: 0,
        currency: "USD",
        amountSpent: 460,
        spendCap: 500,
        adtrustDsl: 250,
        insights: { today: { spend: 225, actions: [] } },
      },
    ],
  };

  const alertsConfig = {
    enabled: true,
    onStatusChange: true,
    onBillingIssue: true,
    onDisapproved: true,
    onLimitChange: true,
    limitPct: 85,
    roiBelow: null,
    minSpend: 20,
    muted: {},
  };

  const first = diffAlerts({
    prevSnapshot,
    nextSnapshot,
    alertsConfig,
    alertState: { dedupe: {}, seenDisapproved: {} },
    now,
  });

  const types = first.events.map((e) => e.type);
  assertTrue(types.includes("status_change"), "should detect status_change");
  assertTrue(types.includes("limit_change"), "should detect limit_change");
  assertTrue(
    first.events.some((e) => e.type === "limit_change" && e.text.includes("Лимит вырос")),
    "should format limit increase",
  );
  assertTrue(
    first.events.filter((e) => e.type === "limit_pct").length === 2,
    "should detect both daily limit pct and spend cap pct",
  );

  // Dedupe: running again with same snapshot and returned alertState should produce 0 events
  const second = diffAlerts({
    prevSnapshot,
    nextSnapshot,
    alertsConfig,
    alertState: first.nextAlertState,
    now: now + 60000,
  });
  assertEqual(second.events.length, 0, "dedupe should prevent duplicate same-day alerts");

  // Muted account should produce 0 events
  const mutedRun = diffAlerts({
    prevSnapshot,
    nextSnapshot,
    alertsConfig: {
      ...alertsConfig,
      muted: { act_1: now + 3600000, act_2: now + 3600000 },
    },
    alertState: { dedupe: {}, seenDisapproved: {} },
    now,
  });
  assertEqual(mutedRun.events.length, 0, "muted accounts should emit no alerts");
});

// 9. ROI below threshold & disapproved ads
test("diffAlerts detects ROI below threshold and new disapproved ads", () => {
  const now = new Date("2026-12-11T15:00:00Z").getTime();
  const nextSnapshot = {
    at: now,
    accounts: [
      {
        id: "act_9",
        name: "Loss Acc",
        status: 1,
        disableReason: 0,
        currency: "USD",
        amountSpent: 100,
        spendCap: null,
        adtrustDsl: 250,
        insights: {
          today: {
            spend: 50,
            actions: [{ action_type: "purchase", value: "1" }],
            action_values: [],
          },
        },
      },
    ],
  };

  const res = diffAlerts({
    prevSnapshot: { at: now - 1000, accounts: nextSnapshot.accounts },
    nextSnapshot,
    settings: {
      conversionEvent: "purchase",
      revenueMode: "payout",
      defaultPayout: 20, // rev = 20, spend = 50 -> ROI = -60%
    },
    alertsConfig: {
      enabled: true,
      onDisapproved: true,
      roiBelow: -10,
      minSpend: 20,
      muted: {},
    },
    fxRates: { USD: 1 },
    alertState: { dedupe: {}, seenDisapproved: {} },
    disapprovedByAccount: {
      act_9: [{ id: "ad_101", name: "Креатив 1" }],
    },
    now,
  });

  const types = res.events.map((e) => e.type);
  assertTrue(types.includes("roi_below"), "should emit roi_below");
  assertTrue(types.includes("disapproved"), "should emit disapproved");

  // Running again with same disapproved ad ID shouldn't re-alert
  const res2 = diffAlerts({
    prevSnapshot: nextSnapshot,
    nextSnapshot,
    settings: { conversionEvent: "purchase", revenueMode: "payout", defaultPayout: 20 },
    alertsConfig: { enabled: true, onDisapproved: true, roiBelow: -10, minSpend: 20, muted: {} },
    fxRates: { USD: 1 },
    alertState: res.nextAlertState,
    disapprovedByAccount: { act_9: [{ id: "ad_101", name: "Креатив 1" }] },
    now: now + 60000,
  });
  assertEqual(res2.events.length, 0);
});

// 10. resolveVertical order + keyword matching
test("resolveVertical follows campaignVertical -> keyword -> accountVertical -> null", () => {
  const verticals = [
    { id: "pwa", name: "PWA", color: "#8B5CF6", keywords: ["pwa"] },
    { id: "nutra", name: "NUTRA", color: "#22C55E", keywords: ["nutra"] },
    { id: "sxemka", name: "SXEMKA", color: "#F59E0B", keywords: ["sxem", "схем"] },
  ];
  const campaignVertical = { cmp_override: "sxemka" };
  const accountVertical = { act_1: "nutra" };

  assertEqual(
    resolveVertical({
      campaignId: "cmp_override",
      campaignName: "PWA Test Campaign",
      accountId: "act_1",
      verticals,
      campaignVertical,
      accountVertical,
    }),
    "sxemka",
    "explicit campaignVertical should win over keyword and accountVertical",
  );

  assertEqual(
    resolveVertical({
      campaignId: "cmp_2",
      campaignName: "GEO_ES_PWA_v3",
      accountId: "act_1",
      verticals,
      campaignVertical,
      accountVertical,
    }),
    "pwa",
    "case-insensitive keyword match should win over accountVertical",
  );

  assertEqual(
    resolveVertical({
      campaignId: "cmp_3",
      campaignName: "Тест Схема 2",
      accountId: "act_1",
      verticals,
      campaignVertical,
      accountVertical,
    }),
    "sxemka",
    "Cyrillic keyword substring should match case-insensitively",
  );

  assertEqual(
    resolveVertical({
      campaignId: "cmp_4",
      campaignName: "Generic Campaign",
      accountId: "act_1",
      verticals,
      campaignVertical,
      accountVertical,
    }),
    "nutra",
    "should fall back to accountVertical when no keyword matches",
  );

  assertEqual(
    resolveVertical({
      campaignId: "cmp_5",
      campaignName: "Generic Campaign",
      accountId: "act_unknown",
      verticals,
      campaignVertical,
      accountVertical,
    }),
    null,
    "should return null when nothing matches",
  );
});

// 11. Payout chain with vertical: campaign -> vertical -> account -> category -> default
test("resolvePayout follows campaign -> vertical -> account -> category -> default", () => {
  const payouts = {
    byCampaign: { cmp_1: 50 },
    byVertical: { pwa: 35, nutra: 0 },
    byAccount: { act_1: 25 },
    byCategory: { cat_1: 15 },
  };
  assertEqual(
    resolvePayout({
      campaignId: "cmp_1",
      verticalId: "pwa",
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    50,
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      verticalId: "pwa",
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    35,
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      verticalId: "nutra",
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    0,
    "explicit 0 vertical payout should override account/category",
  );
  assertEqual(
    resolvePayout({
      campaignId: "cmp_other",
      verticalId: null,
      accountId: "act_1",
      categoryId: "cat_1",
      payouts,
      defaultPayout: 10,
    }),
    25,
  );
});

// 12. Per-type aggregation from campaign rows
test("aggregateCampaignsByVertical groups campaigns and computes share/ROI", () => {
  const verticals = VERTICAL_TEMPLATES;
  const accountsMap = new Map([
    ["act_1", { id: "act_1", currency: "USD" }],
    ["act_2", { id: "act_2", currency: "EUR" }],
  ]);
  const campaigns = [
    {
      accountId: "act_1",
      campaignId: "c1",
      campaignName: "PWA Campaign 1",
      spend: 100,
      impressions: 1000,
      clicks: 50,
      actions: [{ action_type: "purchase", value: "5" }],
      action_values: [{ action_type: "purchase", value: "150" }], // PWA: revenue = Purchase value
    },
    {
      accountId: "act_2",
      campaignId: "c2",
      campaignName: "Nutra Test",
      spend: 92, // 100 USD at EUR=0.92
      impressions: 2000,
      clicks: 40,
      actions: [{ action_type: "lead", value: "2" }], // NUTRA: Lead × payout
      action_values: [],
    },
    {
      accountId: "act_1",
      campaignId: "c3",
      campaignName: "Other Brand",
      spend: 50,
      impressions: 500,
      clicks: 10,
      actions: [],
      action_values: [],
    },
  ];
  const agg = aggregateCampaignsByVertical({
    campaigns,
    accountsMap,
    verticals,
    payouts: { byVertical: { pwa: 30, nutra: 40 } },
    settings: {
      displayCurrency: "USD",
      fxRates: { USD: 1, EUR: 0.92 },
      conversionEvent: "purchase",
      revenueMode: "payout",
      defaultPayout: 10,
    },
  });

  assertApprox(agg.byVertical.pwa.spend, 100);
  assertApprox(agg.byVertical.pwa.revenue, 150);
  assertApprox(agg.byVertical.pwa.profit, 50);
  assertApprox(agg.byVertical.pwa.roi, 50);
  assertApprox(agg.byVertical.pwa.sharePct, 40);

  assertApprox(agg.byVertical.nutra.spend, 100);
  assertApprox(agg.byVertical.nutra.revenue, 80);
  assertApprox(agg.byVertical.nutra.profit, -20);

  assertApprox(agg.byVertical.none.spend, 50);
  assertApprox(agg.total.spend, 250);
  assertApprox(agg.total.revenue, 230);
});

// 13. Spend forecast calculation
test("computeSpendForecast hides before 01:00 and extrapolates local day", () => {
  const beforeOne = new Date(2026, 11, 11, 0, 45, 0).getTime();
  assertEqual(computeSpendForecast(50, beforeOne), null);

  const atNoon = new Date(2026, 11, 11, 12, 0, 0).getTime();
  assertApprox(computeSpendForecast(120, atNoon), 240);

  const atSixAm = new Date(2026, 11, 11, 6, 0, 0).getTime();
  assertApprox(computeSpendForecast(50, atSixAm), 200);
});

// 14. Defaults and migration through schemaVersion 3
test("migrateState upgrades v0.1 data through schemaVersion 3 without losing settings", () => {
  const v1Raw = {
    schemaVersion: 1,
    profiles: [{ id: "p1", name: "Buyer", token: "EAAtest" }],
    activeProfileId: "p1",
    settings: {
      refreshMin: 10,
      displayCurrency: "EUR",
      conversionEvent: "purchase",
      defaultPayout: 25,
    },
    payouts: {
      byCategory: { c1: 15 },
      byAccount: { act_1: 30 },
      byCampaign: {},
    },
    categories: [{ id: "c1", name: "Main", color: "#10B981" }],
    accountCategory: { act_1: "c1" },
  };

  const migrated = migrateState(v1Raw);
  assertEqual(migrated.schemaVersion, SCHEMA_VERSION);
  assertEqual(migrated.profiles.length, 1);
  assertEqual(migrated.settings.displayCurrency, "EUR");
  assertEqual(migrated.settings.defaultPayout, 25);
  assertEqual(migrated.payouts.byAccount.act_1, 30);
  assertEqual(migrated.verticals.length, 0, "no types unless the user adds them");
  assertEqual(JSON.stringify(migrated.settings.kpiCards), JSON.stringify(DEFAULT_KPI_CARDS));
  assertTrue(migrated.snapshot.campaigns === undefined, "v0.1 snapshot should keep campaigns missing");
  assertEqual(JSON.stringify(migrated.pixels), JSON.stringify({ at: 0, profileId: null, businesses: [], items: [] }));
  assertEqual(JSON.stringify(migrated.capiTokens), "{}");
  assertEqual(migrated.writeLog.length, 0);
  assertEqual(migrated.alerts.pixelSilent.on, true);
  assertEqual(migrated.alerts.pixelSilent.hours, 3);
});

// 15. v0.3 state preservation and write-log cap
test("migrateState preserves v0.3 pixel data and caps writeLog at 200 entries", () => {
  const writeLog = Array.from({ length: MAX_WRITE_LOG + 5 }, (_, at) => ({
    at,
    action: "createPixel",
    pixelId: null,
    target: "12345",
    ok: true,
    error: "",
  }));
  const migrated = migrateState({
    schemaVersion: 2,
    alerts: { pixelSilent: { hours: 8 } },
    pixels: {
      at: 123456,
      profileId: "profile-1",
      businesses: [{ id: "12345", name: "Main BM" }],
      items: [{ id: "23456", name: "Main Pixel" }],
    },
    capiTokens: { 23456: "CAPI-secret" },
    writeLog,
  });

  assertEqual(migrated.schemaVersion, SCHEMA_VERSION);
  assertEqual(migrated.pixels.at, 123456);
  assertEqual(migrated.pixels.businesses[0].name, "Main BM");
  assertEqual(migrated.pixels.items[0].id, "23456");
  assertEqual(migrated.capiTokens[23456], "CAPI-secret");
  assertEqual(migrated.alerts.pixelSilent.on, true, "partial alert config should retain defaults");
  assertEqual(migrated.alerts.pixelSilent.hours, 8);
  assertEqual(migrated.writeLog.length, MAX_WRITE_LOG);
  assertEqual(migrated.writeLog[0].at, 5, "writeLog should retain the newest entries");
});

// 16. Secret-aware settings export/import
test("settings export excludes CAPI tokens by default and round-trips them when requested", () => {
  const state = migrateState({
    schemaVersion: 3,
    profiles: [{ id: "profile-1", name: "Buyer", token: "EAA-session-secret" }],
    activeProfileId: "profile-1",
    capiTokens: { 23456: "CAPI-secret" },
    alerts: { pixelSilent: { on: false, hours: 6 } },
  });

  const withoutTokensJson = exportConfigJson(state, false);
  const withoutTokens = JSON.parse(withoutTokensJson);
  assertTrue(!Object.prototype.hasOwnProperty.call(withoutTokens, "profiles"));
  assertTrue(!Object.prototype.hasOwnProperty.call(withoutTokens, "capiTokens"));
  assertTrue(!withoutTokensJson.includes("CAPI-secret"), "default export must not leak CAPI tokens");

  const withTokensJson = exportConfigJson(state, true);
  const withTokens = JSON.parse(withTokensJson);
  assertEqual(withTokens.profiles[0].token, "EAA-session-secret");
  assertEqual(withTokens.capiTokens[23456], "CAPI-secret");

  const imported = mergeImportedConfig(migrateState({ schemaVersion: 3 }), withTokensJson);
  assertEqual(imported.capiTokens[23456], "CAPI-secret");
  assertEqual(imported.profiles[0].token, "EAA-session-secret");
  assertEqual(imported.alerts.pixelSilent.on, false);
  assertEqual(imported.alerts.pixelSilent.hours, 6);

  const localState = migrateState({ schemaVersion: 3, capiTokens: { 34567: "keep-local" } });
  const importedWithoutTokens = mergeImportedConfig(localState, withoutTokensJson);
  assertEqual(importedWithoutTokens.capiTokens[34567], "keep-local");
});

// 17. Pixel event aggregation
test("aggregatePixelStats sums event counts for rolling 24-hour and 7-day windows", () => {
  const now = new Date("2026-12-11T12:00:00.000Z").getTime();
  const hours = 60 * 60 * 1000;
  const days = 24 * hours;
  const buckets = [
    {
      start_time: Math.floor((now - hours) / 1000),
      data: [
        { value: "Purchase", count: "2" },
        { value: "Lead", count: 3 },
      ],
    },
    {
      start_time: new Date(now - 23 * hours).toISOString(),
      data: [{ value: "Purchase", count: 5 }],
    },
    {
      start_time: now - 25 * hours,
      data: [{ value: "Purchase", count: "7" }],
    },
    {
      start_time: Math.floor((now - 6 * days) / 1000),
      data: [
        { value: "Purchase", count: 11 },
        { value: "Lead", count: "4" },
      ],
    },
    {
      start_time: new Date(now - 8 * days).toISOString(),
      data: [{ value: "Purchase", count: 100 }],
    },
  ];

  const result = aggregatePixelStats(buckets, now);
  const purchase = result.events.find((row) => row.event === "Purchase");
  const lead = result.events.find((row) => row.event === "Lead");
  assertTrue(Boolean(purchase), "Purchase aggregate should exist");
  assertTrue(Boolean(lead), "Lead aggregate should exist");
  assertEqual(purchase.count24h, 7);
  assertEqual(purchase.count7d, 25);
  assertEqual(lead.count24h, 3);
  assertEqual(lead.count7d, 7);
  assertEqual(result.total24h, 10);
  assertEqual(result.total7d, 32);

  const empty = aggregatePixelStats([], now);
  assertEqual(empty.events.length, 0);
  assertEqual(empty.total24h, 0);
  assertEqual(empty.total7d, 0);
});

// 18. Pixel health boundaries
test("pixelHealth classifies missing, fresh, quiet, and dead pixels at exact boundaries", () => {
  const now = new Date("2026-12-11T12:00:00.000Z").getTime();
  const hours = 60 * 60 * 1000;
  assertEqual(pixelHealth(null, now), "none");
  assertEqual(pixelHealth("", now), "none");
  assertEqual(pixelHealth("not-a-date", now), "none");
  assertEqual(pixelHealth(new Date(now - 30 * 60 * 1000).toISOString(), now), "ok");
  assertEqual(pixelHealth(new Date(now - hours).toISOString(), now), "warn");
  assertEqual(pixelHealth(Math.floor((now - 23 * hours) / 1000), now), "warn");
  assertEqual(pixelHealth(new Date(now - 24 * hours).toISOString(), now), "dead");
});

// 19. Facebook write allowlist accepts exact friendly params
test("buildWriteRequest accepts all allowlisted actions and builds exact requests", () => {
  const create = buildWriteRequest("createPixel", { businessId: "12345", name: "  New Pixel  " });
  assertEqual(create.method, "POST");
  assertEqual(create.path, "12345/adspixels");
  assertEqual(JSON.stringify(create.body), JSON.stringify({ name: "New Pixel" }));
  assertEqual(create.tokenKind, "session");
  assertEqual(create.pixelId, null);

  const share = buildWriteRequest("sharePixel", {
    pixelId: "23456",
    accountId: "34567",
    businessId: "12345",
  });
  assertEqual(share.method, "POST");
  assertEqual(share.path, "23456/shared_accounts");
  assertEqual(JSON.stringify(share.body), JSON.stringify({ account_id: "34567", business: "12345" }));
  assertEqual(share.target, "act_34567");

  const unshare = buildWriteRequest("unsharePixel", {
    pixelId: "23456",
    accountId: "34567",
    businessId: "12345",
  });
  assertEqual(unshare.method, "DELETE");
  assertEqual(unshare.path, "23456/shared_accounts");

  const aam = buildWriteRequest("enableAutoMatching", {
    pixelId: "23456",
    fields: ["em", "ph", "em"],
  });
  assertEqual(aam.method, "POST");
  assertEqual(aam.path, "23456");
  assertEqual(aam.body.enable_automatic_matching, "true");
  assertEqual(aam.body.automatic_matching_fields, JSON.stringify(["em", "ph"]));

  const eventData = [{ event_name: "PageView" }];
  const capi = buildWriteRequest("capiTestEvent", {
    pixelId: "23456",
    testEventCode: "  TEST_1234  ",
    eventData,
  });
  assertEqual(capi.method, "POST");
  assertEqual(capi.path, "23456/events");
  assertEqual(capi.body.data, JSON.stringify(eventData));
  assertEqual(capi.body.test_event_code, "TEST_1234");
  assertEqual(capi.tokenKind, "capi");
});

// 20. Facebook write validation rejects unallowlisted input
test("buildWriteRequest rejects unknown actions, extra fields, and unsafe ids", () => {
  const unknown = assertThrows(() => buildWriteRequest("deletePixel", { pixelId: "23456" }));
  assertEqual(unknown.code, "refused");

  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12345", name: "Pixel", extra: true }));
  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12 34", name: "Pixel" }));
  assertThrows(() =>
    buildWriteRequest("sharePixel", { pixelId: "23456", accountId: "act_34567", businessId: "12345" }),
  );
  assertThrows(() =>
    buildWriteRequest("sharePixel", { pixelId: "pixel23456", accountId: "34567", businessId: "12345" }),
  );
  assertThrows(() => buildWriteRequest("unsharePixel", { pixelId: "23456", accountId: "34567", businessId: "12x45" }));
  assertThrows(() =>
    buildWriteRequest("sharePixel", { pixelId: "23456", accountId: "34567", businessId: "1".repeat(26) }),
  );
});

// 21. Facebook write validation rejects malformed bodies
test("buildWriteRequest rejects bad names, AAM fields, and CAPI test params", () => {
  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12345", name: "" }));
  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12345", name: "   " }));
  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12345", name: "x".repeat(101) }));
  assertThrows(() => buildWriteRequest("createPixel", { businessId: "12345", name: "bad\nname" }));
  assertThrows(() => buildWriteRequest("enableAutoMatching", { pixelId: "23456", fields: [] }));
  assertThrows(() => buildWriteRequest("enableAutoMatching", { pixelId: "23456", fields: "em" }));
  assertThrows(() => buildWriteRequest("enableAutoMatching", { pixelId: "23456", fields: ["email"] }));
  assertThrows(() => buildWriteRequest("capiTestEvent", { pixelId: "23456", testEventCode: "T!", eventData: [{}] }));
  assertThrows(() =>
    buildWriteRequest("capiTestEvent", { pixelId: "23456", testEventCode: "TEST1234", eventData: [] }),
  );
  assertThrows(() =>
    buildWriteRequest("capiTestEvent", {
      pixelId: "23456",
      testEventCode: "TEST1234",
      eventData: [{}],
      capiToken: "must-not-be-accepted",
    }),
  );
});

test("convertCurrency never passes unknown-rate amounts through as dollars (VND bug)", () => {
  assertApprox(convertCurrency(1305688, "VND", "USD", { USD: 1, EUR: 0.92 }), 1305688 / 26300, 1e-6, "VND uses built-in approx rate");
  assertApprox(convertCurrency(1305688, "VND", "USD", { VND: 25000 }), 52.22752, 1e-4, "user rate wins");
  assertEqual(convertCurrency(500, "XYZ", "USD", {}), 0, "unknown currency is not counted as USD");
  assertEqual(fxStatus("VND", {}).source, "approx");
  assertEqual(fxStatus("VND", { VND: 25000 }).source, "user");
  assertEqual(fxStatus("XYZ", {}).source, "missing");
});

test("periodQuery: 7д/30д include today in the account timezone", async () => {
  const { periodQuery, periodParams } = await import("../src/lib/fb.js");
  const now = new Date("2026-12-11T20:30:00Z"); // already Dec 12 in Asia/Tashkent (+5)
  assertEqual(periodQuery("today", "Asia/Tashkent", now), "date_preset=today");
  assertEqual(decodeURIComponent(periodQuery("last_7d", "Asia/Tashkent", now)), 'time_range={"since":"2026-12-06","until":"2026-12-12"}');
  assertEqual(JSON.parse(periodParams("last_30d", "America/Los_Angeles", now).time_range).since, "2026-11-12");
  assertEqual(JSON.parse(periodParams("last_30d", "America/Los_Angeles", now).time_range).until, "2026-12-11");
  assertEqual(JSON.parse(periodParams("last_7d", "Bad/Zone", now).time_range).until.length, 10, "bad timezone falls back");
});

test("vertical event plans: per-event counts, cost and revenue (PWA / NUTRA / SXEMKA)", () => {
  const plan = (id) => resolveEventPlan({ verticalId: id, verticals: VERTICAL_TEMPLATES, settings: {} });
  const pwaRow = {
    actions: [
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" },
      { action_type: "purchase", value: "3" }, // same purchases again: must not double count
      { action_type: "offsite_conversion.fb_pixel_lead", value: "40" },
      { action_type: "complete_registration", value: "12" },
    ],
    action_values: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "210" }],
  };
  const pwa = evaluateConversions({ insight: pwaRow, plan: plan("pwa"), payoutUsd: 99 });
  assertEqual(pwa.events.purchase.count, 3);
  assertEqual(pwa.events.lead.count, 40);
  assertEqual(pwa.events.complete_registration.count, 12);
  assertEqual(pwa.conv, 3, "PWA conversion = Purchase");
  assertApprox(pwa.revenueUsd, 210, 1e-9, "PWA revenue = Purchase value");

  const nutra = evaluateConversions({ insight: { actions: [{ action_type: "lead", value: "7" }] }, plan: plan("nutra"), payoutUsd: 20 });
  assertEqual(nutra.conv, 7);
  assertApprox(nutra.revenueUsd, 140, 1e-9, "NUTRA revenue = Lead × payout");

  const sx = evaluateConversions({
    insight: {
      actions: [
        { action_type: "subscribe_website", value: "15" },
        { action_type: "subscribe_total", value: "15" },
        { action_type: "offsite_conversion.fb_pixel_purchase", value: "2" },
        { action_type: "contact_total", value: "9" },
      ],
      action_values: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "92" }],
    },
    plan: plan("sxemka"),
    accountCurrency: "EUR",
    fxRates: { EUR: 0.92 },
  });
  assertEqual(sx.conv, 15, "SXEMKA conversion = Subscribe");
  assertEqual(sx.events.purchase.count, 2);
  assertEqual(sx.events.contact.count, 9);
  assertApprox(sx.revenueUsd, 100, 1e-9, "SXEMKA revenue = sales value in USD");

  const g = resolveEventPlan({ verticalId: null, verticals: VERTICAL_TEMPLATES, settings: { conversionEvent: "lead", revenueMode: "payout" } });
  assertEqual(g.source, "global");
  assertEqual(evaluateConversions({ insight: { actions: [{ action_type: "lead", value: "4" }] }, plan: g, payoutUsd: 5 }).revenueUsd, 20);
});

test("report timezone: account UTC−8, report UTC+5 — partial account days go hourly", async () => {
  const tz = await import("../src/lib/tz.js");
  const now = Date.parse("2026-12-11T13:20:00Z"); // 18:20 in Tashkent, 05:20 in Los Angeles
  const today = tz.planTzQueries("today", "Asia/Tashkent", "America/Los_Angeles", now);
  assertEqual(today.hourly.join(), "2026-12-10", "LA Dec 10 from 11:00 is partial");
  assertEqual(JSON.stringify(today.full), '{"since":"2026-12-11","until":"2026-12-11"}');
  assertEqual(new Date(today.start).toISOString(), "2026-12-10T19:00:00.000Z");
  const y = tz.planTzQueries("yesterday", "Asia/Tashkent", "America/Los_Angeles", now);
  assertEqual(y.hourly.join(), "2026-12-09,2026-12-10");
  assertEqual(y.full, null);
  assertEqual(tz.planTzQueries("today", "", "America/Los_Angeles", now), null, "no report tz → normal query");
  assertEqual(tz.planTzQueries("today", "Asia/Tashkent", "Asia/Samarkand", now), null, "same offset → normal query");
  assertEqual(tz.parseHourBucket("13:00:00 - 13:59:59"), 13);
  const acc = {};
  tz.addInsightRow(acc, { spend: "1.5", actions: [{ action_type: "lead", value: "2" }] });
  tz.addInsightRow(acc, { spend: "2", actions: [{ action_type: "lead", value: "3" }] });
  assertApprox(acc.spend, 3.5);
  assertEqual(acc.actions[0].value, "5");
});

test("comments: filters and allowlisted moderation requests", async () => {
  const { matchComment, parseKeywords } = await import("../src/lib/comments.js");
  const { buildWriteRequest } = await import("../src/lib/fbWrite.js");
  const c = (message, extra = {}) => ({ id: "1_2", postId: "200001_3", message, fromId: "500", isHidden: false, ...extra });
  const kw = parseKeywords("Обман, scam\nразвод");
  assertEqual(kw.join("|"), "обман|scam|развод");
  assertEqual(matchComment(c("Это ОБМАН!"), { keywords: kw }), true, "keyword, case-insensitive");
  assertEqual(matchComment(c("Спасибо"), { keywords: kw }), false);
  assertEqual(matchComment(c("пишите t.me/abc"), { links: true }), true, "link");
  assertEqual(matchComment(c("звоните +7 912 345-67-89"), { phones: true }), true, "phone");
  assertEqual(matchComment(c("Спасибо"), {}), true, "no content filter → all");
  assertEqual(matchComment(c("scam", { isHidden: true }), { keywords: kw, state: "visible" }), false, "state filter");
  assertEqual(matchComment(c("scam", { fromId: "200001" }), { keywords: kw }, "200001"), false, "page's own reply skipped");
  assertEqual(matchComment(c("scam", { fromId: "200001" }), { keywords: kw, includePage: true }, "200001"), true);

  const hide = buildWriteRequest("hideComment", { commentId: "3_900001", pageId: "200001" });
  assertEqual(hide.method, "POST");
  assertEqual(hide.body.is_hidden, "true");
  assertEqual(hide.tokenKind, "page");
  assertEqual(buildWriteRequest("unhideComment", { commentId: "3_900001", pageId: "200001" }).body.is_hidden, "false");
  assertEqual(buildWriteRequest("deleteComment", { commentId: "3_900001", pageId: "200001" }).method, "DELETE");
  let refused = 0;
  for (const bad of [{ commentId: "me", pageId: "1" }, { commentId: "1_2/likes", pageId: "1" }, { commentId: "1_2", pageId: "1", message: "x" }]) {
    try { buildWriteRequest("hideComment", bad); } catch { refused += 1; }
  }
  assertEqual(refused, 3, "bad ids / extra fields refused");
});

test("page roles: New Pages Experience PROFILE_PLUS_* tasks are recognised", async () => {
  const { canModeratePage, describeTasks, pageAccessInfo } = await import("../src/lib/comments.js");
  assertEqual(canModeratePage({ token: "t", tasks: ["PROFILE_PLUS_ADVERTISE", "PROFILE_PLUS_MODERATE"] }), true);
  assertEqual(canModeratePage({ token: "t", tasks: ["PROFILE_PLUS_FULL_CONTROL"] }), true);
  assertEqual(canModeratePage({ token: "t", tasks: ["PROFILE_PLUS_FACEBOOK_ACCESS"] }), true);
  assertEqual(canModeratePage({ token: "t", tasks: ["PROFILE_PLUS_ADVERTISE", "PROFILE_PLUS_ANALYZE"] }), false);
  assertEqual(canModeratePage({ token: "t", tasks: ["ADVERTISE", "MODERATE"] }), true, "classic pages");
  assertEqual(canModeratePage({ token: "", tasks: ["MODERATE"] }), false, "no page token");
  assertEqual(describeTasks(["PROFILE_PLUS_ADVERTISE", "PROFILE_PLUS_ANALYZE"]), "Реклама, Статистика");
  assertEqual(pageAccessInfo({ token: "t", tasks: ["PROFILE_PLUS_ADVERTISE"] }).canRead, true);
});

test("instagram comments: allowlisted hide/delete and normalising", async () => {
  const { buildWriteRequest, commentWriteAction } = await import("../src/lib/fbWrite.js");
  const { normalizeIgComment } = await import("../src/lib/comments.js");
  assertEqual(commentWriteAction("hideComment", "ig"), "hideIgComment");
  assertEqual(commentWriteAction("deleteComment", "fb"), "deleteComment");
  assertEqual(commentWriteAction("createPixel", "ig"), "", "only comment actions map");
  const hide = buildWriteRequest("hideIgComment", { commentId: "17873440459141021", pageId: "200002" });
  assertEqual(hide.method, "POST");
  assertEqual(hide.body.hide, "true");
  assertEqual(hide.tokenKind, "page");
  assertEqual(buildWriteRequest("unhideIgComment", { commentId: "17873440459141021", pageId: "200002" }).body.hide, "false");
  assertEqual(buildWriteRequest("deleteIgComment", { commentId: "17873440459141021", pageId: "200002" }).method, "DELETE");
  let threw = false;
  try { buildWriteRequest("hideIgComment", { commentId: "123_456", pageId: "200002" }); } catch { threw = true; }
  assertEqual(threw, true, "FB-style id rejected for IG");
  threw = false;
  try { buildWriteRequest("hideIgComment", { commentId: "17873440459141021", pageId: "200002", extra: "x" }); } catch { threw = true; }
  assertEqual(threw, true, "extra keys rejected");
  const c = normalizeIgComment({ id: "1790700", text: "scam", timestamp: "2026-12-12T10:00:00+0000", username: "ivan", hidden: true }, "1_2", "1790");
  assertEqual(c.source, "ig");
  assertEqual(c.fromName, "ivan");
  assertEqual(c.isHidden, true);
  assertEqual(c.message, "scam");
  assertEqual(c.permalink, "", "no link given");
  assertEqual(normalizeIgComment({ id: "1" }, "1_2", "1790", "https://www.instagram.com/p/Cx1/").permalink, "https://www.instagram.com/p/Cx1/");
  assertEqual(normalizeIgComment({ id: "1" }, "1_2", "1790", "javascript:alert(1)").permalink, "", "only instagram.com links");
});

test("instagram comments: hide/delete only for pages with a connected account", async () => {
  const { canModerateInstagram, linkedInstagramId } = await import("../src/lib/comments.js");
  assertEqual(linkedInstagramId({ instagram_business_account: { id: "178414" } }), "178414");
  assertEqual(linkedInstagramId({ connected_instagram_account: { id: "178415" } }), "178415");
  assertEqual(linkedInstagramId({ id: "1" }), "", "page without Instagram");
  assertEqual(canModerateInstagram({ token: "t", igAccountId: "178414" }), true);
  assertEqual(canModerateInstagram({ token: "t", igAccountId: "" }), false);
  assertEqual(canModerateInstagram({ token: "", igAccountId: "178414" }), false);
  assertEqual(canModerateInstagram(undefined), false);
});

test("creatives: copies merge, types and different names stay apart", async () => {
  const { creativeName, creativeKey, creativeGroups } = await import("../src/lib/creatives.js");
  assertEqual(creativeName("01 - Copy"), "01");
  assertEqual(creativeName("01 - Copy 2 - Copy"), "01");
  assertEqual(creativeName("Видео  5 — копия (3)"), "Видео 5");
  assertEqual(creativeName("Copywriter 1"), "Copywriter 1");
  assertEqual(creativeName("- Copy"), "- Copy", "a name that is only a suffix is kept");
  assertEqual(creativeKey("01 - Copy", "pwa"), creativeKey("01", "pwa"));
  assertTrue(creativeKey("01", "pwa") !== creativeKey("01", "nutra"), "types are separate");
  assertTrue(creativeKey("01", "pwa") !== creativeKey("001", "pwa"), "01 and 001 are separate");
  const g = creativeGroups([
    { raw: { ad_id: "1", ad_name: "01", accountId: "a" }, metrics: { spendUsd: 5 }, verticalId: "pwa" },
    { raw: { ad_id: "2", ad_name: "01 - Copy", accountId: "b" }, metrics: { spendUsd: 9 }, verticalId: "pwa" },
    { raw: { ad_id: "3", ad_name: "01", accountId: "b" }, metrics: { spendUsd: 1 }, verticalId: "nutra" },
  ]).get(creativeKey("01", "pwa"));
  assertEqual(g.ads, 2);
  assertEqual(g.accountIds.length, 2);
  assertEqual(g.topAdIds.join(), "2,1", "biggest spend first");
});

test("burn alert: spend without conversions, repeats only on doubling", async () => {
  const { diffBurnAlerts } = await import("../src/lib/alerts.js");
  const now = Date.UTC(2026, 11, 13, 12);
  const act = (type, value) => ({ action_type: type, value: String(value) });
  const base = {
    accounts: [
      { id: "act_1", name: "A", currency: "USD", timezone: "America/Los_Angeles" },
      { id: "act_2", name: "V", currency: "VND", timezone: "Asia/Ho_Chi_Minh" },
    ],
    state: {
      settings: { fxRates: {} },
      verticals: [{ id: "pwa", name: "PWA", keywords: ["pwa"] }, { id: "nutra", name: "NUTRA", keywords: ["nutra"] }],
      campaignVertical: {}, accountVertical: {}, payouts: {},
    },
    alertsConfig: { enabled: true, burn: { on: true, spend: 20 }, muted: {} },
    now,
  };
  const row = (o) => ({ accountId: "act_1", campaignId: "10", campaignName: "pwa x", spend: 25, actions: [], action_values: [], ...o });
  const run = (rows, extra = {}) => diffBurnAlerts({ ...base, campaigns: rows, ...extra });

  const first = run([row({ actions: [act("lead", 4)] })]);
  assertEqual(first.events.length, 1);
  assertTrue(first.events[0].text.includes("Депозиты: 0"), first.events[0].text);
  assertTrue(first.events[0].text.includes("Инсталлы: 4"), "other events are shown");
  assertEqual(run([row({ spend: 39 })], { alertState: first.nextAlertState }).events.length, 0, "no repeat below x2");
  const second = run([row({ spend: 41 })], { alertState: first.nextAlertState });
  assertEqual(second.events.length, 1, "repeats at x2");
  assertEqual(second.events[0].severity, "danger");
  assertEqual(run([row({})], { alertState: first.nextAlertState, now: now + 864e5 }).events.length, 1, "next day again");

  assertEqual(run([row({ spend: 19.9 })]).events.length, 0, "below threshold");
  assertEqual(run([row({ actions: [act("purchase", 1)] })]).events.length, 0, "has a conversion");
  assertEqual(run([row({ campaignName: "nutra y", actions: [act("lead", 1)] })]).events.length, 0, "lead counts for NUTRA");
  assertEqual(run([row({ campaignName: "untyped" })]).events.length, 0, "no event configured: silent");
  assertEqual(run([row({ accountId: "act_2", spend: 100000 })]).events.length, 0, "100 000 VND is about $4");
  assertEqual(run([row({})], { alertsConfig: { ...base.alertsConfig, muted: { act_1: now + 1000 } } }).events.length, 0, "muted");
  assertEqual(run([row({})], { alertsConfig: { ...base.alertsConfig, burn: { on: false, spend: 20 } } }).events.length, 0, "off");
});

test("same hour yesterday: window, time zones and rollover", async () => {
  const { planSameHour } = await import("../src/lib/tz.js");
  const iso = (ms) => new Date(ms).toISOString().slice(0, 16);
  const now = Date.parse("2026-12-11T13:30:00Z"); // 18:30 Tashkent, 05:30 Los Angeles
  const own = planSameHour("", "America/Los_Angeles", now);
  assertEqual(iso(own.start), "2026-12-10T08:00");
  assertEqual(iso(own.cutoff), "2026-12-10T13:30");
  assertEqual(own.hourly.join(), "2026-12-10");
  assertApprox(own.share, 0.5);
  const rep = planSameHour("Asia/Tashkent", "America/Los_Angeles", now);
  assertEqual(iso(rep.start), "2026-12-09T19:00", "Tashkent midnight");
  assertEqual(iso(rep.cutoff), "2026-12-10T13:30");
  assertEqual(rep.hourly.join(), "2026-12-09,2026-12-10", "covers two account days");
  assertEqual(planSameHour("", "America/Los_Angeles", now + 20 * 60000).key, own.key, "same hour → reuse");
  assertTrue(planSameHour("", "America/Los_Angeles", now + 40 * 60000).key !== own.key, "next hour → reload");
  const india = planSameHour("Asia/Tashkent", "Asia/Kolkata", now);
  assertApprox(india.share, 0, 1e-9, "19:00 in a +5:30 account: bucket has just started");
  // Clocks went back in New York on 2026-11-01: 10:15 is still compared with 10:15.
  const dst = planSameHour("", "America/New_York", Date.parse("2026-11-01T15:15:00Z"));
  assertEqual(iso(dst.cutoff), "2026-10-31T14:15");
});

test("same hour yesterday: sums hours, reuses within the hour, lists failed accounts", async () => {
  const { loadSameHourYesterday, sameHourRows } = await import("../src/lib/fb.js");
  const now = Date.parse("2026-12-11T13:30:00Z");
  const accounts = [
    { id: "act_1", timezone: "America/Los_Angeles" },
    { id: "act_2", timezone: "America/Los_Angeles" },
  ];
  const rows = Array.from({ length: 24 }, (_, h) => ({
    campaign_id: "10", campaign_name: "pwa", spend: "2", impressions: "100", clicks: "4",
    actions: [{ action_type: "lead", value: "2" }],
    hourly_stats_aggregated_by_advertiser_time_zone: `${String(h).padStart(2, "0")}:00:00 - ${String(h).padStart(2, "0")}:59:59`,
  }));
  const realFetch = globalThis.fetch;
  let sent = [];
  globalThis.fetch = async (_url, init) => {
    const batch = JSON.parse(new URLSearchParams(init.body).get("batch"));
    sent.push(...batch.map((b) => b.relative_url));
    const out = batch.map((b) =>
      b.relative_url.startsWith("act_2")
        ? { code: 400, body: JSON.stringify({ error: { code: 100, message: "bad" } }) }
        : { code: 200, body: JSON.stringify({ data: rows }) });
    return new Response(JSON.stringify(out), { status: 200 });
  };
  try {
    const first = await loadSameHourYesterday(accounts, "t", { now });
    assertEqual(first.failed.join(), "act_2");
    const [r] = sameHourRows(first);
    assertApprox(r.spend, 11, 1e-9, "5 full hours + half of the 6th, $2 each");
    assertApprox(Number(r.actions[0].value), 11);
    assertEqual(r.accountId, "act_1");

    sent = [];
    const second = await loadSameHourYesterday(accounts, "t", { now: now + 15 * 60000, prev: first });
    assertTrue(sent.length === 1 && sent[0].startsWith("act_2"), "only the failed account is asked again");
    assertApprox(sameHourRows(second)[0].spend, 11.5, 1e-9, "the share moves with the minutes");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("graphBatch: parallel batches keep order, respect the limit and stop on an error", async () => {
  const { graphBatch } = await import("../src/lib/graph.js");
  const realFetch = globalThis.fetch;
  const requests = Array.from({ length: 420 }, (_, i) => ({ key: `k${i}`, relativeUrl: `r${i}` })); // 9 batches
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  let failWith = null;
  globalThis.fetch = async (_url, init) => {
    const n = calls++;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n % 2 ? 2 : 12)); // later batches answer first
    inFlight -= 1;
    if (failWith && n === 1) return new Response(JSON.stringify({ error: failWith }), { status: 400 });
    const batch = JSON.parse(new URLSearchParams(init.body).get("batch"));
    return new Response(JSON.stringify(batch.map((b) => ({ code: 200, body: JSON.stringify({ url: b.relative_url }) }))));
  };
  try {
    const res = await graphBatch(requests, { token: "t" });
    assertEqual(res.length, 420);
    assertTrue(res.every((r, i) => r.key === `k${i}` && r.data.url === `r${i}`), "order is kept");
    assertEqual(peak, 4, "at most 4 at once");

    calls = 0;
    failWith = { code: 190, message: "expired" };
    let caught = null;
    await graphBatch(requests, { token: "t" }).catch((e) => (caught = e));
    assertTrue(caught?.isTokenExpired, "the error reaches the caller");
    assertTrue(calls < 9, "batches not sent yet are cancelled");
    failWith = null;
    assertEqual((await graphBatch(requests, { token: "t" })).length, 420, "slots are released after an error");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("needsFullRefresh: age, first load and a new day", async () => {
  const { needsFullRefresh } = await import("../src/lib/fb.js");
  const at = Date.parse("2026-12-13T18:50:00Z"); // 23:50 in Tashkent, 10:50 in Los Angeles
  const snap = { fullAt: at, accounts: [{ timezone: "America/Los_Angeles" }] };
  const min = 60000;
  assertEqual(needsFullRefresh({ accounts: [] }, "", at), true, "never loaded");
  assertEqual(needsFullRefresh(snap, "", at + 5 * min), false, "fresh");
  assertEqual(needsFullRefresh(snap, "", at + 21 * min), true, "old");
  assertEqual(needsFullRefresh(snap, "Asia/Tashkent", at + 15 * min), true, "midnight passed in the report zone");
  assertEqual(needsFullRefresh(snap, "", at + 15 * min), false, "but not in the account's zone");
});

test("types appear only when the user sets them up", () => {
  assertEqual(migrateState(null).verticals.length, 0, "new install");
  const copy = () => VERTICAL_TEMPLATES.map((v) => ({ ...v, keywords: [...v.keywords] }));
  const ids = (st) => migrateState(st).verticals.map((v) => v.id).join();

  assertEqual(ids({ schemaVersion: 3, verticals: copy() }), "", "untouched built-in types go away");
  assertEqual(ids({ schemaVersion: 3, verticals: copy(), payouts: { byVertical: { nutra: 12 } } }), "nutra", "a payout keeps it");
  assertEqual(ids({ schemaVersion: 3, verticals: copy(), accountVertical: { act_1: "pwa" } }), "pwa", "an account keeps it");
  assertEqual(ids({ schemaVersion: 3, verticals: copy(), campaignVertical: { 77: "sxemka" } }), "sxemka", "a campaign keeps it");
  const edited = copy();
  edited[0].keywords.push("app");
  edited[1].events = [{ key: "purchase", label: "Продажи" }];
  assertEqual(ids({ schemaVersion: 3, verticals: edited }), "pwa,nutra", "edits keep it");
  assertEqual(ids({ schemaVersion: 3, verticals: [{ id: "gambling", name: "G", color: "#000000", keywords: [] }] }), "gambling");
  assertEqual(ids({ schemaVersion: SCHEMA_VERSION, verticals: copy() }), "pwa,nutra,sxemka", "added by the user from a template");

  const old = JSON.stringify({ app: "LThelper", schemaVersion: 3, verticals: copy(), payouts: { byVertical: { pwa: 30 } } });
  assertEqual(mergeImportedConfig(migrateState({}), old).verticals.map((v) => v.id).join(), "pwa", "old settings file");

  const cleared = [{ id: "pwa", name: "PWA", events: [], primary: null }];
  const plan = resolveEventPlan({ verticalId: "pwa", verticals: cleared, settings: { conversionEvent: "lead" } });
  assertEqual(plan.source, "global", "removed events do not come back by themselves");
});

// Runner
const summaryEl = document.getElementById("summary");
const resultsEl = document.getElementById("results");
let passed = 0;
let failed = 0;

for (const t of tests) {
  const row = document.createElement("div");
  const nameSpan = document.createElement("span");
  const statusSpan = document.createElement("span");
  try {
    await t.fn();
    passed += 1;
    row.className = "case pass";
    nameSpan.textContent = t.name;
    statusSpan.textContent = "PASS";
  } catch (err) {
    failed += 1;
    row.className = "case fail";
    nameSpan.textContent = `${t.name} — ${err.message}`;
    statusSpan.textContent = "FAIL";
  }
  row.append(nameSpan, statusSpan);
  resultsEl.appendChild(row);
}

summaryEl.textContent = `Пройдено: ${passed} / ${tests.length}${failed ? ` (ошибок: ${failed})` : " — все тесты пройдены"}`;
summaryEl.className = `summary ${failed ? "is-fail" : "is-pass"}`;
