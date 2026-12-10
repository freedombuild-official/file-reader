import { element } from "./shared.js";

const HOVER_DELAY_MS = 1000;
const VIEWPORT_INSET = 8;
const ROW_SELECTOR = ".tree-entry";

export function createTreeTooltip(tree, reader) {
  const tooltip = element("div", "tree-path-tooltip");
  tooltip.hidden = true;
  // The same text is always available as the button's accessible description.
  tooltip.setAttribute("aria-hidden", "true");
  reader.append(tooltip);
  let row = null;
  let hoverRow = null;
  let keyboard = false;
  let timer;

  function dismiss() {
    const wasVisible = !tooltip.hidden;
    clearTimeout(timer);
    row = null;
    tooltip.hidden = true;
    return wasVisible;
  }

  function show() {
    if (!row?.isConnected || !row.matches(keyboard ? ":focus-visible" : ":hover")) {
      dismiss();
      return;
    }
    const treeBox = tree.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    if (rowBox.bottom <= treeBox.top || rowBox.top >= treeBox.top + tree.clientHeight) {
      tooltip.hidden = true;
      return;
    }
    tooltip.textContent = row.getAttribute("aria-description");
    tooltip.hidden = false;

    const { clientWidth, clientHeight } = document.documentElement;
    const rightmost = clientWidth - tooltip.offsetWidth - VIEWPORT_INSET;
    const bottommost = clientHeight - tooltip.offsetHeight - VIEWPORT_INSET;
    const beside = treeBox.right + VIEWPORT_INSET;
    let left = beside;
    let top = Math.max(rowBox.top, treeBox.top);
    if (beside > rightmost) {
      left = treeBox.left;
      const belowTree = treeBox.bottom + VIEWPORT_INSET;
      const aboveTree = treeBox.top - tooltip.offsetHeight - VIEWPORT_INSET;
      if (belowTree <= bottommost) top = belowTree;
      else if (aboveTree >= VIEWPORT_INSET) top = aboveTree;
      else top = rowBox.bottom + VIEWPORT_INSET;
    }
    tooltip.style.left = Math.max(VIEWPORT_INSET, Math.min(left, rightmost)) + "px";
    tooltip.style.top = Math.max(VIEWPORT_INSET, Math.min(top, bottommost)) + "px";
  }

  tree.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse") return;
    const next = event.target.closest(ROW_SELECTOR);
    if (!next || next === hoverRow) return;
    hoverRow = next;
    if (next === row) return;
    dismiss();
    row = next;
    keyboard = false;
    timer = setTimeout(show, HOVER_DELAY_MS);
  });
  tree.addEventListener("pointerout", (event) => {
    if (event.pointerType !== "mouse" || !hoverRow?.contains(event.target) || hoverRow.contains(event.relatedTarget)) return;
    if (row === hoverRow && !keyboard) dismiss();
    hoverRow = null;
  });
  tree.addEventListener("focusin", (event) => {
    const next = event.target.closest(ROW_SELECTOR);
    if (!next?.matches(":focus-visible")) return;
    dismiss();
    row = next;
    keyboard = true;
    show();
  });
  tree.addEventListener("focusout", (event) => {
    if (keyboard && event.target === row) dismiss();
  });
  tree.addEventListener("pointerdown", dismiss);
  function viewportChanged() {
    hoverRow = null;
    // Moving focus with the keyboard can scroll the tree to the focused row.
    if (row && keyboard) show();
    else dismiss();
  }
  tree.parentElement.addEventListener("scroll", viewportChanged, { capture: true, passive: true });
  window.addEventListener("resize", viewportChanged);
  new MutationObserver(() => {
    if (hoverRow && !tree.contains(hoverRow)) hoverRow = null;
    if (row && !tree.contains(row)) dismiss();
  }).observe(tree, { childList: true, subtree: true });
  return dismiss;
}
