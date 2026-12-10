import { api, byId, button, element, errorMessage } from "./shared.js";
import { changeLabels } from "./reader-diff.js";
import { logicalLines } from "./reader-render.js";

const dateFormat = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const compareLabels = {
  root: "初回コミット。空の状態と比較",
  parent: "親コミットと比較",
  merge: "マージ。最初の親コミットと比較",
  shallow: "このクローンには比較元の履歴がありません。"
};
const patchMessages = {
  empty: "本文の差分がありません。",
  binary: "バイナリファイルの変更です。",
  encoding: "この差分は UTF-8 のテキストとして表示できません。",
  limit: "差分が表示上限に達しました。"
};
const patchLineLimit = 5_000;

function timeLabel(value) {
  const date = new Date(value);
  const time = element("time", "", Number.isNaN(date.valueOf()) ? "日時不明" : dateFormat.format(date));
  if (!Number.isNaN(date.valueOf())) {
    time.dateTime = value;
    time.title = value;
  }
  return time;
}

function status(message, retry, label = "再試行") {
  const area = element("div", "empty-message");
  const text = element("p", "", message);
  text.setAttribute("role", "status");
  area.append(text);
  if (retry) area.append(button(label, "secondary", retry));
  return area;
}

export function createReaderHistory(fileTree, callbacks) {
  const switcher = byId("reader-sidebar-mode");
  const filesButton = byId("reader-show-files");
  const historyButton = byId("reader-show-history");
  const panel = byId("reader-history");
  const scope = byId("reader-history-scope");
  const rows = byId("reader-history-rows");
  const detail = element("section", "git-view reader-commit");
  detail.setAttribute("aria-label", "コミットの詳細");
  let target = null;
  let visible = false;
  let showHistory = false;
  let history = null;
  let listError = null;
  let listRequest = null;
  let detailRequest = null;
  let selected = null;

  const stale = () => listError?.code === "git_history_changed";

  function syncSidebar() {
    const active = Boolean(target && showHistory);
    switcher.hidden = !target;
    fileTree.hidden = active;
    panel.hidden = !active;
    filesButton.setAttribute("aria-pressed", String(!active));
    historyButton.setAttribute("aria-pressed", String(active));
  }

  function clearDetail() {
    detailRequest?.abort();
    detailRequest = null;
    selected = null;
    detail.replaceChildren();
    callbacks.close();
  }

  function reset() {
    listRequest?.abort();
    listRequest = null;
    listError = null;
    history = null;
    clearDetail();
    renderList(false);
  }

  function renderRow(commit) {
    const row = button("", "quiet reader-history-item", () => void openCommit(commit));
    row.dataset.historyFocus = commit.id;
    row.setAttribute("aria-pressed", String(selected?.row.id === commit.id));
    row.disabled = stale();
    const meta = element("span", "reader-history-meta");
    meta.append(timeLabel(commit.date), element("code", "", commit.shortId));
    const subject = element("span", "reader-history-subject", commit.subject || "件名なし");
    row.append(meta, subject);
    const references = element("span", "reader-history-refs");
    for (const [include, label] of [[commit.id === history.head, "HEAD"], [commit.merge, "マージ"], [commit.boundary, "履歴の境界"]]) {
      if (include) references.append(element("span", "reader-history-ref", label));
    }
    for (const ref of commit.references) {
      const name = element("span", "reader-history-ref", ref.name);
      name.title = (ref.kind === "tag" ? "タグ " : ref.kind === "remote" ? "リモート追跡 " : "ブランチ ") + ref.name;
      references.append(name);
    }
    if (references.childElementCount) row.append(references);
    const item = element("li");
    item.append(row);
    return item;
  }

  function renderList(keepScroll = true) {
    const scroll = keepScroll ? rows.scrollTop : 0;
    const oldFocus = rows.contains(document.activeElement) ? document.activeElement.dataset.historyFocus : null;
    const content = document.createDocumentFragment();
    rows.setAttribute("aria-busy", String(Boolean(listRequest)));
    if (history?.shallow) content.append(element("p", "reader-history-summary", "このクローンには履歴の一部が保存されています。"));
    if (listError) content.append(status(errorMessage(listError), () => void load(false, true), stale() ? "先頭から読み直す" : "再試行"));
    if (!history && listRequest) content.append(status("Git 履歴を読み込んでいます。"));
    if (history) {
      if (!history.commits.length) content.append(status("表示できるコミットがありません。"));
      const list = element("ul", "reader-history-list");
      for (const commit of history.commits) list.append(renderRow(commit));
      content.append(list);
      if (history.nextCursor && !stale()) {
        const more = button(listRequest ? "読み込み中…" : "さらに表示", "quiet reader-history-more", () => void load(true));
        more.dataset.historyFocus = "more";
        more.setAttribute("aria-disabled", String(Boolean(listRequest)));
        content.append(more);
      }
    }
    rows.replaceChildren(content);
    rows.scrollTop = scroll;
    if (oldFocus) {
      const replacement = [...rows.querySelectorAll("[data-history-focus]")]
        .find((node) => node.dataset.historyFocus === oldFocus && !node.disabled);
      (replacement ?? rows).focus({ preventScroll: true });
    }
  }

  async function load(more = false, replace = false) {
    if (!target || listRequest || (more && (!history?.nextCursor || stale()))) return;
    const request = new AbortController();
    listRequest = request;
    listError = null;
    renderList();
    try {
      const result = await api("/api/git-history", {
        query: { ...target, scope: scope.value, cursor: more ? history.nextCursor : undefined },
        signal: request.signal, reportConnection: false
      });
      if (listRequest !== request) return;
      if (more) history = { ...result, commits: [...history.commits, ...result.commits] };
      else if (replace || history?.revision !== result.revision) {
        clearDetail();
        history = result;
        rows.scrollTop = 0;
      }
    } catch (error) {
      if (listRequest === request) listError = error;
    } finally {
      if (listRequest === request) {
        listRequest = null;
        renderList();
      }
    }
  }

  function refreshVisible() {
    if (visible && showHistory && document.visibilityState !== "hidden") void load();
  }

  function setMode(active) {
    showHistory = active;
    syncSidebar();
    refreshVisible();
  }

  function renderPatch(patch) {
    if (patch.status !== "text") return [status(patchMessages[patch.status] || "差分を表示できません。")];
    const code = element("pre", "diff-file");
    code.setAttribute("aria-label", "コミットのファイル差分");
    const raw = logicalLines(patch.text);
    const firstHunk = raw.findIndex((line) => line.startsWith("@@ "));
    const lines = firstHunk === -1 ? raw.filter((line) => !line.startsWith("diff --git ") && !line.startsWith("index ")) :
      raw.slice(firstHunk);
    for (const line of lines.slice(0, patchLineLimit)) {
      const style = line.startsWith("+") ? " added" : line.startsWith("-") ? " removed" : "";
      code.append(element("span", "diff-line" + style, line));
    }
    if (lines.length <= patchLineLimit) return [code];
    return [code, element("p", "preview-notice", "行数が多いため、先頭の5,000行を表示しています。")];
  }

  function renderDetail(state) {
    const { row, result, path, patch, error } = state;
    const heading = element("div", "reader-commit-heading");
    heading.append(element("h1", "", row.subject || "件名なし"), button("文書に戻る", "quiet", callbacks.close));
    const metadata = element("div", "reader-history-summary");
    metadata.append(timeLabel(row.date), element("code", "reader-commit-id", row.id));
    detail.replaceChildren(heading, metadata);
    if (result) {
      const comparison = compareLabels[result.comparison];
      detail.append(element("p", "git-scope", comparison + (result.parent ? " " + result.parent.slice(0, 12) : "")));
      if (result.comparison !== "shallow" && !result.changes.length) {
        detail.append(status("閲覧できる変更ファイルはありません。"));
      }
      const files = element("div", "diff-changes");
      for (const change of result.changes) {
        const label = changeLabels[change.kind]?.label || change.status;
        const file = button(label + "　" + change.path, "quiet diff-change reader-commit-file",
          () => void openFile(state, change.path));
        file.setAttribute("aria-pressed", String(change.path === path));
        file.disabled = stale();
        files.append(file);
      }
      detail.append(files);
      if (result.truncated) detail.append(element("p", "preview-notice", "変更ファイルは表示上限まで表示しています。"));
    }
    if (path) detail.append(element("h2", "git-path reader-commit-path", path));
    if (error?.code === "git_history_changed") {
      detail.append(status(errorMessage(error), () => void load(false, true), "先頭から読み直す"));
    } else if (error) {
      detail.append(status(errorMessage(error), () => void (path ? openFile(state, path) : openCommit(row))));
    } else if (patch) detail.append(...renderPatch(patch));
    else if (detailRequest) detail.append(status(path ? "ファイル差分を読み込んでいます。" : "コミットを読み込んでいます。"));
  }

  async function readDetail(state, path) {
    detailRequest?.abort();
    const request = new AbortController();
    detailRequest = request;
    state.error = null;
    state.patch = null;
    state.path = path;
    renderDetail(state);
    try {
      const result = await api("/api/git-commit", {
        query: { ...target, entry: state.row.entry, path },
        signal: request.signal, reportConnection: false
      });
      if (detailRequest !== request) return;
      if (path) state.patch = result.patch;
      else state.result = result;
    } catch (error) {
      if (detailRequest !== request) return;
      state.error = error;
      if (error.code === "git_history_changed") {
        listError = error;
        renderList();
      }
    } finally {
      if (detailRequest === request) {
        detailRequest = null;
        renderDetail(state);
      }
    }
  }

  async function openCommit(row) {
    if (!target || stale()) return;
    selected = { row, result: null, path: null, patch: null, error: null };
    renderList();
    callbacks.open();
    await readDetail(selected);
  }

  async function openFile(state, path) {
    if (selected !== state || stale()) return;
    await readDetail(state, path);
  }

  filesButton.addEventListener("click", () => setMode(false));
  historyButton.addEventListener("click", () => setMode(true));
  scope.addEventListener("change", () => { reset(); refreshVisible(); });
  window.addEventListener("focus", refreshVisible);
  document.addEventListener("visibilitychange", refreshVisible);

  return {
    detail,
    setTarget(next) {
      if (target?.repo !== next?.repo || target?.checkout !== next?.checkout) {
        target = next;
        reset();
        syncSidebar();
      }
      refreshVisible();
    },
    setVisible(next) {
      visible = next;
      refreshVisible();
    },
    showFiles: () => setMode(false)
  };
}
