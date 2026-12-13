/**
 * Hand-written inline SVG stacked bar chart for spend per day + profit overlay line.
 */

import { h, svgEl, clear } from "./dom.js";
import { formatMoney, formatDayMonth, formatPct, formatNumber } from "../../src/lib/format.js";

/**
 * Render stacked bar chart (spend) + profit line with interactive hover tooltip.
 * @param {Object} opts
 * @param {Array<{ date: string, totalSpend: number, totalRevenue: number, totalProfit: number, totalConv: number, segments: Array<{ key: string, label: string, color: string, value: number }> }>} opts.days
 * @param {string} opts.currency
 */
export function renderHistoryChart({ days = [], currency = "USD" }) {
  const wrap = h("div", { className: "chart-wrap" });

  if (!days || days.length === 0) {
    wrap.appendChild(
      h("div", { className: "chart-empty" }, "Недостаточно данных по дням для построения графика.")
    );
    return wrap;
  }

  const width = 740;
  const height = 240;
  const pad = { top: 18, right: 16, bottom: 28, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  let maxSpend = 0;
  let minProfit = 0;
  let maxProfit = 0;

  for (const d of days) {
    if (d.totalSpend > maxSpend) maxSpend = d.totalSpend;
    if (d.totalProfit < minProfit) minProfit = d.totalProfit;
    if (d.totalProfit > maxProfit) maxProfit = d.totalProfit;
  }

  const yMax = Math.max(maxSpend, maxProfit, 10) * 1.12;
  const yMin = Math.min(minProfit, 0) * 1.12;
  const ySpan = Math.max(yMax - yMin, 1);

  const yToPx = (val) => pad.top + ((yMax - val) / ySpan) * plotH;
  const zeroY = yToPx(0);

  const svg = svgEl("svg", {
    class: "history-svg",
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: "none",
    role: "img",
    "aria-label": "График спенда и профита по дням",
  });

  // Horizontal grid lines (4 ticks)
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const val = yMin + (ySpan * i) / ticks;
    const y = yToPx(val);
    svg.appendChild(
      svgEl("line", {
        x1: pad.left,
        x2: width - pad.right,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: Math.abs(val) < 1e-6 ? "chart-zero-line" : "chart-grid-line",
      })
    );
    const label = svgEl(
      "text",
      {
        x: pad.left - 6,
        y: (y + 3).toFixed(1),
        "text-anchor": "end",
        class: "chart-axis-text",
      },
      formatMoney(val, currency, { decimals: 0 })
    );
    svg.appendChild(label);
  }

  // Emphasize 0 baseline if negative profits exist
  if (yMin < 0) {
    svg.appendChild(
      svgEl("line", {
        x1: pad.left,
        x2: width - pad.right,
        y1: zeroY.toFixed(1),
        y2: zeroY.toFixed(1),
        class: "chart-zero-line",
      })
    );
  }

  const step = plotW / days.length;
  const barW = Math.max(3, Math.min(26, step * 0.68));
  const profitPoints = [];

  const tooltip = h("div", { className: "chart-tooltip", hidden: true });
  const hoverLine = svgEl("line", {
    x1: 0,
    x2: 0,
    y1: pad.top,
    y2: height - pad.bottom,
    class: "chart-hover-line",
    visibility: "hidden",
  });

  const barsGroup = svgEl("g");
  const overlayGroup = svgEl("g");

  const labelInterval = Math.max(1, Math.ceil(days.length / 10));

  days.forEach((day, idx) => {
    const cx = pad.left + idx * step + step / 2;
    const x = cx - barW / 2;

    let stackBaseVal = 0;
    for (const seg of day.segments) {
      if (seg.value <= 0) continue;
      const yTop = yToPx(stackBaseVal + seg.value);
      const yBot = yToPx(stackBaseVal);
      const hPx = Math.max(1, yBot - yTop);
      barsGroup.appendChild(
        svgEl("rect", {
          x: x.toFixed(1),
          y: yTop.toFixed(1),
          width: barW.toFixed(1),
          height: hPx.toFixed(1),
          rx: 1.5,
          fill: seg.color || "#06B6D4",
          opacity: "0.86",
        })
      );
      stackBaseVal += seg.value;
    }

    const py = yToPx(day.totalProfit);
    profitPoints.push({ cx, py, profit: day.totalProfit });

    if (idx % labelInterval === 0 || idx === days.length - 1) {
      svg.appendChild(
        svgEl(
          "text",
          {
            x: cx.toFixed(1),
            y: height - 8,
            "text-anchor": "middle",
            class: "chart-axis-text",
          },
          formatDayMonth(day.date)
        )
      );
    }

    const hit = svgEl("rect", {
      x: (pad.left + idx * step).toFixed(1),
      y: pad.top,
      width: step.toFixed(1),
      height: plotH,
      fill: "transparent",
      class: "chart-hit",
    });

    const showDayTooltip = () => {
      hoverLine.setAttribute("x1", cx.toFixed(1));
      hoverLine.setAttribute("x2", cx.toFixed(1));
      hoverLine.setAttribute("visibility", "visible");

      const roi = day.totalSpend > 0 ? (day.totalProfit / day.totalSpend) * 100 : null;
      clear(tooltip);
      tooltip.appendChild(h("div", { className: "chart-tooltip-date" }, formatDayMonth(day.date)));
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "Спенд:"),
          h("strong", null, formatMoney(day.totalSpend, currency))
        )
      );
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "Конверсии:"),
          h("strong", null, formatNumber(day.totalConv))
        )
      );
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "Профит:"),
          h(
            "strong",
            { className: day.totalProfit >= 0 ? "tone-profit" : "tone-loss" },
            `${formatMoney(day.totalProfit, currency, { signed: true })} (${formatPct(roi)})`
          )
        )
      );

      for (const seg of day.segments.slice(0, 4)) {
        if (seg.value <= 0) continue;
        tooltip.appendChild(
          h(
            "div",
            { className: "chart-tooltip-seg" },
            h("span", { className: "dot", style: { backgroundColor: seg.color } }),
            h("span", { className: "seg-name" }, seg.label),
            h("span", null, formatMoney(seg.value, currency))
          )
        );
      }

      tooltip.hidden = false;
      const pctX = (cx / width) * 100;
      tooltip.style.left = pctX > 65 ? "auto" : `${Math.min(72, pctX + 2)}%`;
      tooltip.style.right = pctX > 65 ? `${Math.min(72, 100 - pctX + 2)}%` : "auto";
    };

    hit.addEventListener("mouseenter", showDayTooltip);
    overlayGroup.appendChild(hit);
  });

  svg.appendChild(barsGroup);
  svg.appendChild(hoverLine);

  // Profit line
  if (profitPoints.length > 1) {
    const pathD = profitPoints
      .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.cx.toFixed(1)} ${pt.py.toFixed(1)}`)
      .join(" ");
    svg.appendChild(
      svgEl("path", {
        d: pathD,
        fill: "none",
        stroke: "#22C55E",
        "stroke-width": "2",
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
      })
    );
  }

  for (const pt of profitPoints) {
    svg.appendChild(
      svgEl("circle", {
        cx: pt.cx.toFixed(1),
        cy: pt.py.toFixed(1),
        r: days.length > 45 ? "2" : "3",
        fill: pt.profit >= 0 ? "#22C55E" : "#EF4444",
        stroke: "var(--surface)",
        "stroke-width": "1",
      })
    );
  }

  svg.appendChild(overlayGroup);

  wrap.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
  });

  wrap.appendChild(svg);
  wrap.appendChild(tooltip);
  return wrap;
}

/**
 * Render 24-hour spend bar chart with ROI line on a second axis.
 * @param {Object} opts
 * @param {Array<{ hour: number, label: string, spend: number, conv: number, cpa: number|null, roi: number|null, rankTone?: string }>} opts.hours
 * @param {string} opts.currency
 * @param {boolean} opts.hasConvEvent
 */
export function renderHourlyChart({ hours = [], currency = "USD", hasConvEvent = false }) {
  const wrap = h("div", { className: "chart-wrap" });
  const hasSpend = hours.some((item) => item.spend > 0);

  if (!hours.length || !hasSpend) {
    wrap.appendChild(h("div", { className: "chart-empty" }, "Нет данных по часам для отображения."));
    return wrap;
  }

  const width = 740;
  const height = 210;
  const pad = { top: 18, right: 48, bottom: 26, left: 54 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  let maxSpend = 0;
  let minRoi = 0;
  let maxRoi = 50;
  const roiVals = [];
  for (const item of hours) {
    if (item.spend > maxSpend) maxSpend = item.spend;
    if (hasConvEvent && item.roi !== null && Number.isFinite(item.roi)) {
      roiVals.push(item.roi);
    }
  }
  if (roiVals.length > 0) {
    minRoi = Math.min(0, ...roiVals);
    maxRoi = Math.max(0, ...roiVals);
    if (maxRoi === minRoi) maxRoi = minRoi + 50;
  }

  const spendMax = Math.max(maxSpend, 1) * 1.15;
  const roiRange = Math.max(maxRoi - minRoi, 10);
  const roiMin = minRoi - roiRange * 0.1;
  const roiMax = maxRoi + roiRange * 0.1;

  const spendToY = (v) => pad.top + ((spendMax - v) / spendMax) * plotH;
  const roiToY = (v) => pad.top + ((roiMax - v) / (roiMax - roiMin)) * plotH;

  const svg = svgEl("svg", {
    class: "analytics-svg",
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: "none",
    role: "img",
    "aria-label": "График спенда и ROI по часам",
  });

  // Grid & axes (4 ticks)
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const frac = i / ticks;
    const y = pad.top + (1 - frac) * plotH;
    const spVal = spendMax * frac;
    const rVal = roiMin + (roiMax - roiMin) * frac;
    svg.appendChild(
      svgEl("line", {
        x1: pad.left,
        x2: width - pad.right,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: "chart-grid-line",
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        { x: pad.left - 6, y: (y + 3).toFixed(1), "text-anchor": "end", class: "chart-axis-text" },
        formatMoney(spVal, currency, { decimals: 0 })
      )
    );
    if (hasConvEvent && roiVals.length > 0) {
      svg.appendChild(
        svgEl(
          "text",
          {
            x: width - pad.right + 6,
            y: (y + 3).toFixed(1),
            "text-anchor": "start",
            class: "chart-axis-text",
          },
          formatPct(rVal, { signed: true, decimals: 0 })
        )
      );
    }
  }

  const step = plotW / 24;
  const barW = Math.max(6, step * 0.64);
  const barsGroup = svgEl("g");
  const overlayGroup = svgEl("g");
  const tooltip = h("div", { className: "chart-tooltip", hidden: true });
  const hoverLine = svgEl("line", {
    x1: 0,
    x2: 0,
    y1: pad.top,
    y2: height - pad.bottom,
    class: "chart-hover-line",
    visibility: "hidden",
  });

  const roiPoints = [];

  hours.forEach((item, idx) => {
    const cx = pad.left + idx * step + step / 2;
    const x = cx - barW / 2;
    if (item.spend > 0) {
      const yTop = spendToY(item.spend);
      const yBot = spendToY(0);
      const hPx = Math.max(1.5, yBot - yTop);
      const fill =
        item.rankTone === "best"
          ? "#22C55E"
          : item.rankTone === "worst"
          ? "#EF4444"
          : "#06B6D4";
      barsGroup.appendChild(
        svgEl("rect", {
          x: x.toFixed(1),
          y: yTop.toFixed(1),
          width: barW.toFixed(1),
          height: hPx.toFixed(1),
          rx: 2,
          fill,
          opacity: "0.85",
        })
      );
    }

    if (hasConvEvent && item.roi !== null && Number.isFinite(item.roi)) {
      roiPoints.push({ cx, cy: roiToY(item.roi), roi: item.roi });
    }

    if (idx % 3 === 0 || idx === 23) {
      svg.appendChild(
        svgEl(
          "text",
          { x: cx.toFixed(1), y: height - 7, "text-anchor": "middle", class: "chart-axis-text" },
          String(item.hour).padStart(2, "0")
        )
      );
    }

    const hit = svgEl("rect", {
      x: (pad.left + idx * step).toFixed(1),
      y: pad.top,
      width: step.toFixed(1),
      height: plotH,
      fill: "transparent",
    });

    hit.addEventListener("mouseenter", () => {
      hoverLine.setAttribute("x1", cx.toFixed(1));
      hoverLine.setAttribute("x2", cx.toFixed(1));
      hoverLine.setAttribute("visibility", "visible");

      clear(tooltip);
      tooltip.appendChild(h("div", { className: "chart-tooltip-date" }, item.label));
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "Спенд:"),
          h("strong", null, formatMoney(item.spend, currency))
        )
      );
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "Конверсии:"),
          h("strong", null, hasConvEvent ? formatNumber(item.conv) : "—")
        )
      );
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "CPA:"),
          h("strong", null, hasConvEvent ? formatMoney(item.cpa, currency) : "—")
        )
      );
      tooltip.appendChild(
        h(
          "div",
          { className: "chart-tooltip-row" },
          h("span", null, "ROI:"),
          h(
            "strong",
            {
              className:
                hasConvEvent && item.roi !== null
                  ? item.roi >= 0
                    ? "tone-profit"
                    : "tone-loss"
                  : "tone-muted",
            },
            hasConvEvent ? formatPct(item.roi) : "—"
          )
        )
      );

      tooltip.hidden = false;
      const pctX = (cx / width) * 100;
      tooltip.style.left = pctX > 65 ? "auto" : `${Math.min(72, pctX + 2)}%`;
      tooltip.style.right = pctX > 65 ? `${Math.min(72, 100 - pctX + 2)}%` : "auto";
    });

    overlayGroup.appendChild(hit);
  });

  svg.appendChild(barsGroup);
  svg.appendChild(hoverLine);

  if (hasConvEvent && roiPoints.length > 1) {
    const pathD = roiPoints
      .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.cx.toFixed(1)} ${pt.cy.toFixed(1)}`)
      .join(" ");
    svg.appendChild(
      svgEl("path", {
        d: pathD,
        fill: "none",
        stroke: "#F59E0B",
        "stroke-width": "2",
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
      })
    );
  }

  for (const pt of roiPoints) {
    svg.appendChild(
      svgEl("circle", {
        cx: pt.cx.toFixed(1),
        cy: pt.cy.toFixed(1),
        r: "2.8",
        fill: pt.roi >= 0 ? "#22C55E" : "#EF4444",
        stroke: "var(--surface)",
        "stroke-width": "1",
      })
    );
  }

  svg.appendChild(overlayGroup);

  wrap.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
  });

  wrap.appendChild(svg);
  wrap.appendChild(tooltip);
  return wrap;
}
