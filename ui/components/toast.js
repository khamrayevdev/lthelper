/**
 * Lightweight toast notification stack.
 */

import { h } from "./dom.js";

export function showToast(message, tone = "info", durationMs = 3200) {
  const root = document.getElementById("toast-root");
  if (!root || !message) return;

  const toast = h("div", { className: `toast toast--${tone}`, role: "status" }, String(message));
  root.appendChild(toast);

  const remove = () => {
    toast.classList.add("is-leaving");
    setTimeout(() => toast.remove(), 180);
  };

  setTimeout(remove, durationMs);
}
