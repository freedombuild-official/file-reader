import { markdown } from "./reader-render.js";
import { documentMedia } from "./reader-media.js";

const container = document.getElementById("delivery-document");
const controller = new AbortController();
window.addEventListener("pagehide", () => controller.abort(), { once: true });

function resource(path) {
  return "/_reader/resource?" + new URLSearchParams({ path });
}

try {
  const response = await fetch("/_reader/source", { signal: controller.signal });
  if (!response.ok) throw new Error("Delivery closed");
  const { path, source, showFrontmatter } = await response.json();
  document.title = path.split("/").at(-1) + " · HTTP Delivery";
  const view = markdown(source, path, (link, _pin, _fragment, options) => {
    if (!options?.directory) window.open(resource(link), "_blank", "noopener,noreferrer");
  }, { showFrontmatter, media: documentMedia(resource, controller.signal), sourceHint: false });
  container.replaceWith(view.node);
} catch {
  if (!controller.signal.aborted) container.textContent = "配信を読み込めませんでした。File Reader から開き直してください。";
}
