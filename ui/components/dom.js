/**
 * Safe DOM construction helpers (never sets innerHTML from external/FB data).
 */

export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);

  if (attrs && typeof attrs === "object") {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;

      if (key === "class" || key === "className") {
        el.className = String(val);
      } else if (key === "style" && typeof val === "object") {
        for (const [prop, v] of Object.entries(val)) {
          if (prop.startsWith("--")) el.style.setProperty(prop, v);
          else el.style[prop] = v;
        }
      } else if (key === "dataset" && typeof val === "object") {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
        }
      } else if (key.startsWith("on") && typeof val === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === "value" && ("value" in el)) {
        el.value = String(val);
      } else if (key === "checked" && ("checked" in el)) {
        el.checked = Boolean(val);
      } else if (val === true) {
        el.setAttribute(key, "");
      } else {
        el.setAttribute(key, String(val));
      }
    }
  }

  appendChildren(el, children);
  return el;
}

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

export function clear(el) {
  if (!el) return;
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function mount(el, ...nodes) {
  if (el?.id !== "view-root") {
    clear(el);
    appendChildren(el, nodes);
    return;
  }
  // The main view is rebuilt on every click and refresh: keep the reader's place in it.
  const oldTable = el.querySelector(".table-scroll");
  const place = { view: el.scrollTop, left: oldTable?.scrollLeft || 0, top: oldTable?.scrollTop || 0 };
  const focused = el.contains(document.activeElement) ? document.activeElement : null;
  const focusId = focused?.id || "";
  const caret = focusId && typeof focused.selectionStart === "number" ? [focused.selectionStart, focused.selectionEnd] : null;

  const fresh = document.createDocumentFragment();
  appendChildren(fresh, nodes);
  el.replaceChildren(fresh);

  if (place.view) el.scrollTop = place.view;
  if (place.left || place.top) {
    const table = el.querySelector(".table-scroll");
    if (table) table.scrollTo(place.left, place.top);
  }
  if (focusId) {
    const again = document.getElementById(focusId);
    again?.focus({ preventScroll: true });
    if (caret && again?.setSelectionRange) again.setSelectionRange(...caret);
  }
}

export function svgEl(tag, attrs = null, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  if (attrs && typeof attrs === "object") {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      el.setAttribute(k, String(v));
    }
  }
  appendChildren(el, children);
  return el;
}

export async function copyToClipboard(text, onSuccess) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(String(text));
    if (typeof onSuccess === "function") onSuccess();
    return true;
  } catch {
    return false;
  }
}

export function downloadTextFile(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: filename, style: { display: "none" } });
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    link.remove();
  }, 500);
}
