import { button } from "./shared.js";

export function createReaderMenu(reader, menu, report) {
  let invoker;

  function close(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    if (restoreFocus && invoker?.isConnected) invoker.focus({ preventScroll: true });
    invoker = null;
  }

  function show(anchor, label, items, point) {
    close();
    invoker = anchor;
    const controls = items.map(({ label, run, disabled }) => {
      const control = button(label, "quiet", async () => {
        close(true);
        try { await run(); }
        catch (error) { report(error); }
      });
      control.setAttribute("role", "menuitem");
      control.tabIndex = -1;
      control.disabled = Boolean(disabled);
      return control;
    });
    menu.replaceChildren(...controls);
    menu.setAttribute("aria-label", label);
    menu.hidden = false;
    const bounds = anchor.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    menu.style.left = Math.max(6, Math.min(point?.x ?? bounds.left, clientWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(6, Math.min(point?.y ?? bounds.bottom, clientHeight - menu.offsetHeight - 6)) + "px";
    controls.find((control) => !control.disabled)?.focus({ preventScroll: true });
  }

  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      close(true);
      return;
    }
    const controls = [...menu.querySelectorAll("button:enabled")];
    const index = controls.indexOf(document.activeElement);
    if (!controls.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === "Home" ? 0 : event.key === "End" ? controls.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length;
    controls[target].focus();
  });
  document.addEventListener("pointerdown", (event) => { if (!menu.contains(event.target)) close(); });
  reader.addEventListener("wheel", (event) => { if (!menu.contains(event.target)) close(); }, { passive: true });
  window.addEventListener("resize", () => close());
  return { show, close };
}
