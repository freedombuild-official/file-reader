import { markdown } from "./reader-render.js";
import { documentMedia } from "./reader-media.js";

const container = document.getElementById("delivery-document");
const controller = new AbortController();
let rendering;
let updates;
window.addEventListener("pagehide", () => {
  controller.abort();
  rendering?.abort();
  updates?.close();
}, { once: true });
window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

function resource(path) {
  return "/_reader/resource?" + new URLSearchParams({ path });
}

async function external(kind, reference, signal) {
  const response = await fetch("/_reader/external-preview?" + new URLSearchParams({ kind, reference }),
    { signal, headers: { "X-File-Reader-Request": "1" } });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(), { code: body.error?.code });
  return body;
}

try {
  const response = await fetch("/_reader/source", { signal: controller.signal });
  if (!response.ok) throw new Error("Delivery closed");
  const { path, source, showFrontmatter } = await response.json();
  document.title = path.split("/").at(-1) + " · HTTP Delivery";
  let current = container;
  let enabled;
  function render(next) {
    if (controller.signal.aborted || enabled === next) return;
    enabled = next;
    rendering?.abort();
    rendering = new AbortController();
    const media = documentMedia(resource, rendering.signal, enabled ? external : null);
    const view = markdown(source, path, (link, _pin, _fragment, options) => {
      if (!options?.directory) window.open(resource(link), "_blank", "noopener,noreferrer");
    }, { showFrontmatter, media, sourceHint: false, signal: rendering.signal });
    current.replaceWith(view.node);
    current = view.node;
  }
  render(false);
  updates = new EventSource("/_reader/preview-status");
  updates.onmessage = ({ data }) => render(data === "true");
  updates.onerror = () => { updates.close(); render(false); };
} catch {
  if (!controller.signal.aborted) container.textContent = "配信を読み込めませんでした。File Reader から開き直してください。";
}
