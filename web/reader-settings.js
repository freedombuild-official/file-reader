import { api, byId, errorMessage } from "./shared.js";

export function createReaderSettings(onApply) {
  const form = byId("settings-form");
  const page = byId("settings");
  const toggle = byId("settings-toggle");
  const submit = byId("settings-apply");
  const status = byId("settings-status");
  const fields = [...form.querySelectorAll("select, input")];
  let current;
  const updates = new BroadcastChannel("reader-settings");
  updates.onmessage = () => { void load().catch(() => status.textContent = "設定を再読み込みしてください。"); };

  function fill() {
    for (const field of fields) {
      if (field.type === "checkbox") field.checked = current[field.name];
      else field.value = current[field.name];
    }
  }

  function show(visible) {
    page.hidden = !visible;
    byId("reader").hidden = visible;
    toggle.setAttribute("aria-expanded", String(visible));
    if (visible) {
      if (current) fill();
      status.textContent = "";
      byId("settings-title").focus();
    } else toggle.focus();
  }

  async function load() {
    current = await api("/api/settings");
    fill();
    onApply(current);
  }

  toggle.addEventListener("click", () => show(page.hidden));
  byId("settings-back").addEventListener("click", () => show(false));
  form.addEventListener("input", () => { status.textContent = ""; });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const body = Object.fromEntries(fields.map((field) => [field.name, field.type === "checkbox" ? field.checked : field.value]));
    try {
      current = await api("/api/settings", { body });
      onApply(current);
      updates.postMessage("applied");
      status.textContent = "適用済み";
    } catch (error) {
      status.textContent = errorMessage(error);
    } finally { submit.disabled = false; }
  });

  return { load };
}
