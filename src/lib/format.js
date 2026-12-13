/**
 * Formatting helpers, status mappings, CSV builder, and HTML escaping.
 */

export const ACCOUNT_STATUS_MAP = {
  1: { code: 1, key: "ACTIVE", label: "Активен", tone: "success", group: "active" },
  2: { code: 2, key: "DISABLED", label: "Забанен", tone: "danger", group: "banned" },
  3: { code: 3, key: "UNSETTLED", label: "Проблема с биллингом", tone: "warn", group: "issue" },
  7: { code: 7, key: "PENDING_RISK_REVIEW", label: "Проверка риска", tone: "warn", group: "issue" },
  8: { code: 8, key: "PENDING_SETTLEMENT", label: "Ожидает оплаты", tone: "warn", group: "issue" },
  9: { code: 9, key: "IN_GRACE_PERIOD", label: "Грейс-период", tone: "warn", group: "issue" },
  100: { code: 100, key: "PENDING_CLOSURE", label: "Закрывается", tone: "muted", group: "banned" },
  101: { code: 101, key: "CLOSED", label: "Закрыт", tone: "muted", group: "banned" },
};

export const DISABLE_REASON_MAP = {
  0: "Причина не указана",
  1: "Нарушение правил рекламы (Policy)",
  2: "Нарушение интеллектуальной собственности",
  3: "Подозрительная платёжная активность (Risk Payment)",
  4: "Неактивный / серый аккаунт",
  5: "Блокировка бизнес-менеджера (AFC)",
  6: "Внутренний системный блок",
  7: "Связанный заблокированный аккаунт",
  8: "Задолженность или сбой списания",
  9: "Закрыт владельцем",
};

export const CURRENCY_SYMBOLS = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  UAH: "₴",
  RUB: "₽",
  KZT: "₸",
  UZS: "сум",
  TRY: "₺",
  PLN: "zł",
  BRL: "R$",
  JPY: "¥",
  KRW: "₩",
  VND: "₫",
  CAD: "C$",
  AUD: "A$",
};

export const ZERO_DECIMAL_CURRENCIES = new Set([
  "JPY",
  "KRW",
  "VND",
  "CLP",
  "ISK",
  "HUF",
  "PYG",
  "RWF",
  "UGX",
]);

export const PERIOD_LABELS = {
  today: "Сегодня",
  yesterday: "Вчера",
  last_7d: "7 дней",
  last_30d: "30 дней",
};

export function getStatusInfo(statusCode) {
  const code = Number(statusCode);
  return (
    ACCOUNT_STATUS_MAP[code] || {
      code,
      key: "UNKNOWN",
      label: Number.isFinite(code) ? `Статус ${code}` : "Неизвестно",
      tone: "muted",
      group: "issue",
    }
  );
}

export function getDisableReasonLabel(reasonCode) {
  const code = Number(reasonCode);
  if (!Number.isFinite(code) || code === 0) return "";
  return DISABLE_REASON_MAP[code] || `Код причины ${code}`;
}

export function getCurrencySymbol(currency) {
  if (!currency) return "$";
  return CURRENCY_SYMBOLS[currency] || `${currency} `;
}

const numberFormats = new Map();
/** Building an Intl formatter is slow and tables need hundreds of numbers, so each one is made once. */
function numberFormat(frac) {
  if (!numberFormats.has(frac)) {
    numberFormats.set(
      frac,
      new Intl.NumberFormat("ru-RU", { minimumFractionDigits: frac, maximumFractionDigits: frac }),
    );
  }
  return numberFormats.get(frac);
}

/**
 * Format monetary amount with currency symbol.
 */
export function formatMoney(value, currency = "USD", opts = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  const num = Number(value);
  const { signed = false, decimals } = opts;
  const isZeroDec = ZERO_DECIMAL_CURRENCIES.has(currency);
  const frac = decimals !== undefined ? decimals : isZeroDec ? 0 : 2;
  const abs = Math.abs(num);
  const formatted = numberFormat(frac).format(abs);
  const sym = getCurrencySymbol(currency);
  const sign = num < 0 ? "−" : signed && num > 0 ? "+" : "";
  if (currency === "UZS" || currency === "PLN") {
    return `${sign}${formatted} ${sym}`;
  }
  const spacer = sym.length > 1 ? " " : "";
  return `${sign}${sym}${spacer}${formatted}`;
}

/**
 * Compact money string for extension badge (e.g. $842, $1.2k, $12k).
 */
export function formatBadgeMoney(value, currency = "USD") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "";
  }
  const sym = currency === "USD" ? "$" : CURRENCY_SYMBOLS[currency] || "";
  const abs = Math.abs(Number(value));
  if (abs === 0) return `${sym}0`;
  if (abs >= 1000000) return `${sym}${Math.round(abs / 100000) / 10}m`;
  if (abs >= 10000) return `${sym}${Math.round(abs / 1000)}k`;
  if (abs >= 1000) return `${sym}${(abs / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${sym}${Math.round(abs)}`;
}

export function formatNumber(value, decimals = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return numberFormat(decimals).format(Number(value));
}

export function formatPct(value, { signed = true, decimals = 1 } = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  const num = Number(value);
  const sign = num < 0 ? "−" : signed && num > 0 ? "+" : "";
  return `${sign}${Math.abs(num).toFixed(decimals)}%`;
}

export function formatDateShort(isoOrTs) {
  if (!isoOrTs) return "—";
  const d = new Date(isoOrTs);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function formatDateTime(isoOrTs) {
  if (!isoOrTs) return "—";
  const d = new Date(isoOrTs);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDayMonth(yyyyMmDd) {
  if (!yyyyMmDd || typeof yyyyMmDd !== "string") return "—";
  const parts = yyyyMmDd.split("-");
  if (parts.length !== 3) return yyyyMmDd;
  return `${parts[2]}.${parts[1]}`;
}

export function formatRelativeMinutes(ts, now = Date.now()) {
  if (!ts) return "данные не загружены";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return "обновлено только что";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `обновлено ${min} мин назад`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `обновлено ${hrs} ч назад`;
  const days = Math.floor(hrs / 24);
  return `обновлено ${days} дн назад`;
}

export function maskToken(token) {
  if (!token || typeof token !== "string") return "";
  if (token.length <= 10) return "•••";
  return `${token.slice(0, 3)}…${token.slice(-6)}`;
}

export function getLocalDateKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function toCsv(headers, rows) {
  const esc = (cell) => {
    const s = String(cell ?? "");
    if (/[",\n\r;]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))];
  return `\uFEFF${lines.join("\r\n")}`;
}
