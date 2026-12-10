import { api, button, element, errorMessage } from "./shared.js";

export function createHtmlRun(viewport) {
  let active = null;
  let requests = Promise.resolve();

  function stop(id, keepalive) {
    return api("/api/html-preview-stop", { body: { id }, reportConnection: false, keepalive }).catch(() => {});
  }

  function clear(keepalive = false) {
    const previous = active;
    active = null;
    previous?.node.remove();
    if (previous?.id) {
      if (keepalive) void stop(previous.id, true);
      else requests = requests.then(() => stop(previous.id, true));
    }
  }

  function show(tab, target) {
    const file = tab.file;
    if (active?.tab === tab && active?.file === file) return;
    clear();
    const node = element("div", "html-preview-wrap");
    const status = element("div", "empty-message");
    status.setAttribute("role", "status");
    status.append(element("p", "", "HTML プレビューを起動しています。"));
    node.append(status);
    viewport.replaceChildren(node);
    const current = { tab, file, node, id: null };
    active = current;

    // Let a superseded start finish before starting the next document, and
    // revoke its returned preview even if the user's selection changed.
    requests = requests.then(async () => {
      if (active !== current) return;
      try {
        const { id, url } = await api("/api/html-preview", { body: target, reportConnection: false });
        if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new Error("HTML プレビューの応答を確認できませんでした。");
        if (active !== current) { await stop(id, true); return; }
        current.id = id;
        const preview = new URL(url);
        if (preview.protocol !== "http:" || preview.hostname !== "127.0.0.1" || preview.origin === location.origin
            || !preview.pathname.startsWith("/_file-reader-activate/")) throw new Error("プレビューの起動先を確認できません。");
        const frame = element("iframe", "html-preview");
        frame.title = "HTML プレビュー";
        frame.referrerPolicy = "no-referrer";
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
        frame.src = preview.href;
        node.replaceChildren(frame);
      } catch (error) {
        if (active !== current) return;
        status.replaceChildren(element("p", "", errorMessage(error)), button("再試行", "secondary", () => {
          clear();
          show(tab, target);
        }));
      }
    });
  }

  return { show, clear };
}
