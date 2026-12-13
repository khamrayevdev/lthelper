/**
 * Reusable sortable table builder with sticky header, optional expandable rows, and totals footer.
 */

import { h } from "./dom.js";

export function buildSortableTable({
  columns,
  rows,
  sortBy,
  sortDir = "desc",
  onSort,
  rowClassName,
  onRowClick,
  expandedIds,
  renderExpanded,
  footerCells,
  emptyNode,
}) {
  if (!rows || rows.length === 0) {
    return h("div", { className: "table-empty" }, emptyNode || "Нет данных для отображения");
  }

  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      columns.map((col) => {
        const isSorted = sortBy === col.key;
        const sortable = col.sortable !== false && typeof onSort === "function";
        const arrow = isSorted ? (sortDir === "asc" ? " ▲" : " ▼") : "";
        return h(
          "th",
          {
            className: [
              col.align === "right" ? "is-right" : "",
              col.align === "center" ? "is-center" : "",
              sortable ? "is-sortable" : "",
              isSorted ? "is-sorted" : "",
              col.thClass || "",
            ]
              .filter(Boolean)
              .join(" "),
            style: col.width ? { width: col.width } : null,
            onClick: sortable ? () => onSort(col.key) : null,
          },
          col.renderHeader ? col.renderHeader() : `${col.label || ""}${arrow}`
        );
      })
    )
  );

  const tbody = h("tbody");
  for (const row of rows) {
    if (row.isGroupHeader) {
      tbody.appendChild(
        h(
          "tr",
          {
            className: "group-header-row",
            onClick: typeof row.onToggle === "function" ? row.onToggle : null,
          },
          columns.map((col) =>
            h(
              "td",
              {
                className: [
                  col.align === "right" ? "is-right" : "",
                  col.align === "center" ? "is-center" : "",
                ]
                  .filter(Boolean)
                  .join(" "),
              },
              typeof row.renderCell === "function" ? row.renderCell(col.key) : ""
            )
          )
        )
      );
      continue;
    }

    const extraCls = typeof rowClassName === "function" ? rowClassName(row) : "";
    const isExpanded = expandedIds && expandedIds.has(row.id);
    const tr = h(
      "tr",
      {
        className: ["data-row", extraCls, isExpanded ? "is-expanded" : "", onRowClick ? "is-clickable" : ""]
          .filter(Boolean)
          .join(" "),
        onClick: onRowClick
          ? (e) => {
              if (e.target.closest("input, button, select, textarea, a, label")) return;
              onRowClick(row, e);
            }
          : null,
      },
      columns.map((col) =>
        h(
          "td",
          {
            className: [
              col.align === "right" ? "is-right" : "",
              col.align === "center" ? "is-center" : "",
              col.tdClass || "",
            ]
              .filter(Boolean)
              .join(" "),
          },
          col.render(row)
        )
      )
    );
    tbody.appendChild(tr);

    if (isExpanded && typeof renderExpanded === "function") {
      tbody.appendChild(
        h(
          "tr",
          { className: "expanded-row" },
          h("td", { colSpan: String(columns.length) }, renderExpanded(row))
        )
      );
    }
  }

  let tfoot = null;
  if (Array.isArray(footerCells) && footerCells.length > 0) {
    tfoot = h(
      "tfoot",
      null,
      h(
        "tr",
        { className: "totals-row" },
        columns.map((col, idx) =>
          h(
            "td",
            {
              className: [
                col.align === "right" ? "is-right" : "",
                col.align === "center" ? "is-center" : "",
              ]
                .filter(Boolean)
                .join(" "),
            },
            footerCells[idx] ?? ""
          )
        )
      )
    );
  }

  return h(
    "div",
    { className: "table-scroll" },
    h("table", { className: "data-table" }, thead, tbody, tfoot)
  );
}
