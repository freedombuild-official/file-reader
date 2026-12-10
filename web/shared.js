export const byId = (id) => document.getElementById(id);

export function element(tag, className = "", content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined && content !== null) node.textContent = String(content);
  return node;
}

export function button(label, className = "", action) {
  const control = element("button", className, label);
  control.type = "button";
  if (action) control.addEventListener("click", action);
  return control;
}

export function errorMessage(error) {
  if (error?.name === "AbortError") return "処理を取り消しました。";
  return error?.message || "処理を完了できませんでした。";
}

let dismissFeedback;
export function notify(message) {
  const target = byId("feedback");
  clearTimeout(dismissFeedback);
  target.textContent = message;
  target.hidden = false;
  dismissFeedback = setTimeout(() => { target.hidden = true; }, 6000);
}

export function queryURL(resource, values = {}) {
  const url = new URL(resource, location.origin);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url.pathname + url.search;
}

export async function api(resource, { query, body, signal, keepalive } = {}) {
  let response;
  try {
    response = await fetch(queryURL(resource, query), {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : {
        "Content-Type": "application/json", "X-File-Reader-Request": "1",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin", signal, keepalive,
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw Object.assign(new Error("接続が切れました。File Reader の起動を確認してください。"), { code: "connection_failed" });
  }
  let data;
  try { data = await response.json(); }
  catch { throw Object.assign(new Error("File Reader からの応答を確認できません。"), { code: "invalid_response" }); }
  if (!response.ok) {
    throw Object.assign(new Error(data?.error?.message || "操作を完了できませんでした。"), {
      status: response.status, code: data?.error?.code,
    });
  }
  return data;
}

export async function copyText(text, label = "ファイル全文") {
  try {
    await navigator.clipboard.writeText(text);
    notify(label + "をコピーしました。");
    return true;
  } catch {
    const area = byId("copy-value");
    area.value = text;
    area.setAttribute("aria-label", "コピーする" + label);
    byId("copy-dialog-title").textContent = label + "をコピー";
    byId("copy-dialog").showModal();
    area.select();
    return false;
  }
}
