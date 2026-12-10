import { api, byId, button, element, errorMessage, notify } from "./shared.js";

function deliveryURL(raw) {
  const url = new URL(raw);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.origin === location.origin
      || url.username || url.password || !/^\/_file-reader-delivery\/[A-Za-z0-9_-]{32}$/.test(url.pathname)) {
    throw new Error("配信先を確認できませんでした。");
  }
  return url.href;
}

export function createReaderDelivery(onBusy) {
  const dialog = byId("delivery-dialog");
  const manage = byId("reader-http");
  const status = byId("delivery-status");
  const list = byId("delivery-list");
  const count = byId("delivery-count");
  const stopAll = byId("delivery-stop-all");
  const time = new Intl.DateTimeFormat("ja-JP", { timeStyle: "medium" });
  let starting = false;
  let listRequest = 0;
  let stamp = "";
  let refreshTimer;
  let expiryTimer;

  async function stop(control, body) {
    control.disabled = true;
    try {
      await api("/api/delivery-stop", { body });
      await refresh();
    } catch (error) { status.textContent = errorMessage(error); }
    finally { control.disabled = false; }
  }

  function row(item) {
    const node = element("li", "delivery-row");
    const details = element("div", "delivery-description");
    details.append(element("strong", "", item.path), element("span", "", item.label),
      element("span", "", time.format(item.expiresAt) + " まで"));
    const actions = element("div", "delivery-actions");
    const reopen = element("a", "secondary delivery-open", "開く");
    reopen.href = deliveryURL(item.url);
    reopen.target = "_blank";
    reopen.rel = "noopener noreferrer";
    reopen.setAttribute("aria-label", item.path + " の配信を開く");
    const end = button("停止", "secondary", () => void stop(end, { id: item.id }));
    end.setAttribute("aria-label", item.path + " の配信を停止");
    actions.append(reopen, end);
    node.append(details, actions);
    return node;
  }

  async function refresh() {
    const request = ++listRequest;
    try {
      const { deliveries } = await api("/api/delivery");
      if (request !== listRequest) return;
      const key = deliveries.map((item) => item.id).join(",");
      if (key !== stamp) {
        const focused = list.contains(document.activeElement);
        list.replaceChildren(...deliveries.map(row));
        if (focused && dialog.open) byId("delivery-close").focus();
        stamp = key;
      }
      list.hidden = stopAll.hidden = count.hidden = !deliveries.length;
      count.textContent = String(deliveries.length);
      status.textContent = deliveries.length ? "" : "配信中のファイルはありません。";
      clearTimeout(expiryTimer);
      if (deliveries.length) {
        const next = Math.min(...deliveries.map((item) => item.expiresAt));
        expiryTimer = setTimeout(refresh, Math.max(250, next - Date.now() + 100));
      }
    } catch (error) {
      if (request === listRequest && dialog.open) status.textContent = errorMessage(error);
    }
  }

  function show() {
    if (dialog.open) return;
    status.textContent = "配信状況を読み込んでいます。";
    dialog.showModal();
    manage.setAttribute("aria-expanded", "true");
    void refresh();
    refreshTimer = setInterval(refresh, 4000);
  }

  async function start(target) {
    if (starting) return;
    starting = true;
    onBusy(starting);
    const opened = window.open("about:blank", "_blank");
    if (opened) opened.opener = null;
    try {
      const item = await api("/api/delivery", { body: target });
      const url = deliveryURL(item.url);
      if (opened && !opened.closed) opened.location.replace(url);
      else show();
    } catch (error) {
      opened?.close();
      notify(errorMessage(error));
    } finally {
      starting = false;
      onBusy(starting);
      void refresh();
    }
  }

  manage.addEventListener("click", show);
  stopAll.addEventListener("click", () => void stop(stopAll, { all: true }));
  dialog.addEventListener("close", () => {
    clearInterval(refreshTimer);
    manage.setAttribute("aria-expanded", "false");
  });
  return { start, refresh };
}
