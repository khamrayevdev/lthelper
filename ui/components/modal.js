/**
 * Accessible modal dialog helper.
 */

import { h, mount } from "./dom.js";

let keyHandler = null;

export function closeModal() {
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.hidden = true;
  mount(root);
  if (keyHandler) {
    document.removeEventListener("keydown", keyHandler);
    keyHandler = null;
  }
}

export function openModal({ title, body, actions = [], onClose }) {
  const root = document.getElementById("modal-root");
  if (!root) return;

  const close = () => {
    closeModal();
    if (typeof onClose === "function") onClose();
  };

  keyHandler = (e) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", keyHandler);

  const backdrop = h("div", {
    className: "modal-backdrop",
    onClick: (e) => {
      if (e.target === backdrop) close();
    },
  });

  const dialog = h(
    "div",
    { className: "modal-dialog", role: "dialog", "aria-modal": "true", "aria-label": title },
    h(
      "div",
      { className: "modal-header" },
      h("h3", { className: "modal-title" }, title),
      h("button", { type: "button", className: "icon-button", "aria-label": "Закрыть", onClick: close }, "✕")
    ),
    h("div", { className: "modal-body" }, body),
    actions.length > 0
      ? h("div", { className: "modal-footer" }, ...actions)
      : null
  );

  backdrop.appendChild(dialog);
  mount(root, backdrop);
  root.hidden = false;
}
