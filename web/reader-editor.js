import { api, byId, button, element, errorMessage, notify } from "./shared.js";

const LIMIT = 4 * 1024 * 1024;
const extensions = [
  [".md", "Markdown"], [".txt", "テキスト"], [".html", "HTML"], [".css", "CSS"],
  [".js", "JavaScript"], [".json", "JSON"], [".yaml", "YAML"],
];
const normalize = (source) => source.replaceAll("\r\n", "\n");
const nonce = () => byId("reader-editor-csp").nonce;

export const unsavedEditor = (tab) => Boolean(tab.edit && (tab.edit.saving || tab.edit.create || !tab.edit.state.doc.eq(tab.edit.base)));

const editRequest = (operation, target, create, fields = {}) => api("/api/reader-edit", {
  body: { operation, ...target, create, ...fields },
  reportConnection: false,
});
export const prepareEdit = (target, create, destinationVersion) => editRequest("prepare", target, create, { destinationVersion });

function encode(doc, receipt) {
  let source = doc.toString();
  if (/[\uD800-\uDFFF]/u.test(source)) throw new Error("本文に UTF-8 で保存できない文字があります。");
  if (receipt.crlf) source = source.replaceAll("\n", "\r\n");
  if (receipt.bom) source = "\ufeff" + source;
  const bytes = new TextEncoder().encode(source);
  if (bytes.length > LIMIT) throw new Error("保存できる本文は 4 MiB までです。");
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
  }
  return btoa(chunks.join(""));
}

function dialog(title, className = "") {
  const modal = element("dialog", "dialog " + className);
  modal.setAttribute("aria-label", title);
  modal.append(element("h2", "", title));
  document.body.append(modal);
  modal.addEventListener("close", () => modal.remove(), { once: true });
  return modal;
}

function inFolder(folder, name) { return folder ? folder + "/" + name : name; }

function validName(name) {
  return name.trim().length > 0 && name !== "." && name !== ".." && !/[/\\:\x00-\x1f\x7f]/.test(name)
    && new TextEncoder().encode(name).length <= 255;
}

function addOption(select, value, label) {
  const option = element("option", "", label);
  option.value = value;
  select.append(option);
}

function isComposing(event) { return event.isComposing || event.keyCode === 229; }

export function requestNewFile({ title, location, folder, initial = "", listDestinations, prepare }) {
  const modal = dialog(title, "reader-name-dialog");
  const form = element("form");
  const destinationLabel = element("label", "", "保存先");
  const destination = element("select");
  destination.name = "destination";
  destinationLabel.append(destination);
  const folderTools = element("div", "reader-folder-actions");
  const newFolder = button("新しいフォルダー…", "secondary reader-add-folder", () => {
    folderName.value = "";
    folderForm.hidden = false;
    status.textContent = "";
    update();
    folderName.focus();
  });
  const retry = button("保存先を再読み込み", "secondary", () => { void choose(folderPath); });
  retry.hidden = true;
  folderTools.append(newFolder, retry);
  const folderForm = element("div", "reader-new-folder");
  folderForm.hidden = true;
  const folderLabel = element("label", "", "フォルダー名");
  const folderName = element("input");
  folderName.name = "folderName";
  folderName.autocomplete = "off";
  folderName.spellcheck = false;
  folderLabel.append(folderName);
  const folderActions = element("div", "reader-folder-actions");
  folderActions.append(button("追加を取り消す", "quiet", closeFolderForm), button("追加", "secondary reader-confirm-folder", addFolder));
  folderForm.append(folderLabel, folderActions);
  const pendingFolders = element("p", "editor-location", "新しいフォルダーは初回保存時に作成されます。");

  const label = element("label", "", "ファイル名");
  const name = element("input");
  name.name = "filename";
  name.value = initial;
  name.required = true;
  name.placeholder = "README.md";
  name.autocomplete = "off";
  name.spellcheck = false;
  const extensionLabel = element("label", "", "拡張子");
  const select = element("select");
  select.name = "extension";
  addOption(select, "", "拡張子を選ぶ");
  for (const [extension, caption] of extensions) addOption(select, extension, caption + " (" + extension + ")");
  const preview = element("p", "reader-save-path");
  preview.setAttribute("aria-label", "保存予定のパス");
  const status = element("p", "editor-message");
  status.setAttribute("role", "alert");
  const actions = element("div", "dialog-actions");
  const accept = button("編集を開始", "primary");
  accept.type = "submit";
  actions.append(button("キャンセル", "secondary", () => modal.close()), accept);
  label.append(name);
  extensionLabel.append(select);
  form.append(destinationLabel, folderTools, folderForm, pendingFolders, label, extensionLabel, preview, status, actions);
  modal.append(form);

  const controller = new AbortController();
  const versions = new Map();
  let folderPath = folder;
  let listing;
  let checkoutLocation;
  let newPaths = [];
  let loading = false;
  let submitting = false;
  let result;
  const selectedPath = () => newPaths.at(-1) ?? folderPath;

  function renderFolders() {
    destination.replaceChildren();
    addOption(destination, "", "ルート");
    let path = "";
    for (const step of selectedPath().split("/").filter(Boolean)) {
      path = inFolder(path, step);
      addOption(destination, path, newPaths.includes(path) ? path + "（新規）" : path);
    }
    if (!newPaths.length && listing) {
      for (const child of listing.entries) addOption(destination, child.path, child.path);
    }
    destination.value = selectedPath();
    update();
  }

  function update() {
    const busy = loading || submitting;
    const adding = !folderForm.hidden;
    const writable = listing?.destination.writable === true;
    destination.disabled = busy || adding;
    newFolder.disabled = busy || adding || !writable;
    name.disabled = submitting;
    const validFilename = validName(name.value);
    select.disabled = submitting || !validFilename;
    accept.disabled = busy || adding || !writable || !name.value.trim();
    pendingFolders.hidden = !newPaths.length;
    preview.textContent = location + " / " + (inFolder(selectedPath(), validFilename ? name.value : "") || "ルート");
  }

  async function choose(path, expectedVersion) {
    folderPath = path;
    newPaths = [];
    listing = null;
    retry.hidden = true;
    status.textContent = "";
    loading = true;
    renderFolders();
    try {
      const next = await listDestinations(path, controller.signal);
      if (next.destination.path !== path || (checkoutLocation && checkoutLocation !== next.checkoutLocation)) {
        throw new Error("作業場所が変わりました。新規ファイルを開き直してください。");
      }
      if (expectedVersion && expectedVersion !== next.destination.version) {
        throw new Error("選んだフォルダーが変わりました。保存先を選び直してください。");
      }
      checkoutLocation = next.checkoutLocation;
      versions.set(path, next.destination.version);
      for (const child of next.entries) versions.set(child.path, child.version);
      listing = next;
      if (!listing.destination.writable) status.textContent = "このフォルダーにファイルを作成できません。";
    } catch (error) {
      retry.hidden = false;
      status.textContent = errorMessage(error);
    } finally {
      loading = false;
      renderFolders();
    }
  }

  function closeFolderForm() {
    folderForm.hidden = true;
    status.textContent = "";
    update();
    destination.focus();
  }

  function addFolder() {
    if (!validName(folderName.value)) {
      status.textContent = "フォルダー名を1つ入力してください。";
      return;
    }
    const path = inFolder(selectedPath(), folderName.value);
    if (!newPaths.length && listing.entries.some((entry) => entry.path === path)) {
      status.textContent = "同じ名前のフォルダーが保存先にあります。";
      return;
    }
    newPaths.push(path);
    closeFolderForm();
    renderFolders();
  }

  destination.addEventListener("change", () => {
    const path = destination.value;
    const plannedIndex = newPaths.indexOf(path);
    if (listing && newPaths.length && (path === folderPath || plannedIndex >= 0)) {
      newPaths = newPaths.slice(0, plannedIndex + 1);
      status.textContent = "";
      renderFolders();
    } else void choose(path, versions.get(path));
  });
  folderName.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!isComposing(event)) addFolder();
  });
  name.addEventListener("input", update);
  select.addEventListener("change", () => {
    if (!select.value) return;
    const dot = name.value.lastIndexOf(".");
    const stem = dot > 0 ? name.value.slice(0, dot) : name.value;
    name.value = stem + select.value;
    select.value = "";
    name.focus();
    name.setSelectionRange(stem.length, stem.length);
    update();
  });
  name.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && isComposing(event)) event.preventDefault();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (accept.disabled) return;
    status.textContent = "";
    if (!validName(name.value)) {
      status.textContent = "ファイル名を1つ入力してください。フォルダーは保存先から選びます。";
      return;
    }
    submitting = true;
    update();
    try {
      const value = await prepare(inFolder(selectedPath(), name.value), listing.destination.version);
      if (modal.open) { result = { ...value, folder: folderPath }; modal.close(); }
    } catch (error) {
      status.textContent = errorMessage(error);
      if (error.code === "reader_edit_changed") {
        listing = null;
        retry.hidden = false;
        renderFolders();
      }
    } finally {
      submitting = false;
      update();
    }
  });
  return new Promise((resolve) => {
    modal.addEventListener("close", () => { controller.abort(); resolve(result); }, { once: true });
    modal.showModal();
    void choose(folderPath);
    name.focus();
    if (initial) name.select();
  });
}

export function createReaderEditor({ changed, saved, rename }) {
  const area = element("section", "reader-editor");
  const controls = element("div", "reader-editor-controls");
  const location = element("span", "editor-location");
  const status = element("span", "editor-message");
  status.setAttribute("role", "status");
  const host = element("div", "reader-editor-host");
  const search = button("検索・置換", "quiet editor-search", () => {
    if (mounted) mounted.library.openSearchPanel(view);
  });
  const saveButton = button("保存", "primary", () => { if (mounted) void save(mounted.tab); });
  saveButton.setAttribute("aria-keyshortcuts", "Meta+S Control+S");
  const resolution = button("", "secondary", () => {
    if (!mounted) return;
    if (mounted.create) void rename(mounted.tab);
    else void compare(mounted.tab);
  });
  const actions = element("div", "reader-editor-actions");
  actions.append(search, saveButton);
  controls.append(location, actions, status, resolution);
  area.append(controls, host);

  let mounted, view;
  function refresh() {
    if (!mounted) return;
    const edit = mounted;
    location.textContent = edit.location + " / " + edit.target.path;
    location.title = location.textContent;
    status.textContent = edit.saving ? "保存中…" : edit.message || (unsavedEditor(edit.tab) ? "未保存" : "");
    status.dataset.error = String(Boolean(edit.issue));
    saveButton.disabled = !unsavedEditor(edit.tab) || edit.saving || Boolean(edit.issue);
    resolution.hidden = !edit.issue;
    resolution.textContent = edit.create ? (edit.issue === "name" ? "名前を変更" : "作成先を確認") : "最新版と比較";
  }

  function unmount() {
    if (!mounted) return;
    mounted.scroll = view.scrollDOM.scrollTop;
    mounted.horizontal = view.scrollDOM.scrollLeft;
    view.destroy();
    mounted = view = null;
  }

  async function attach(tab, target, receipt, location, create, source, base) {
    const library = await import("./reader-codemirror.js");
    const edit = { tab, target, receipt, location, create, library, message: "", issue: null, saving: false };
    edit.state = library.editorState(target.path, source ?? normalize(receipt.source), nonce(), (update) => {
      const wasDirty = unsavedEditor(tab);
      edit.state = update.state;
      if (update.docChanged) {
        if (!edit.issue && !edit.saving) edit.message = "";
        if (mounted === edit) refresh();
      }
      if (wasDirty !== unsavedEditor(tab)) changed(tab);
    });
    edit.base = base ?? edit.state.doc;
    tab.edit = edit;
    changed(tab);
  }

  function show(tab, viewport) {
    if (mounted !== tab.edit) {
      unmount();
      mounted = tab.edit;
      view = new mounted.library.EditorView({ state: mounted.state, parent: host });
      view.scrollDOM.scrollTop = mounted.scroll || 0;
      view.scrollDOM.scrollLeft = mounted.horizontal || 0;
    }
    if (area.parentNode !== viewport) viewport.replaceChildren(area);
    refresh();
  }

  async function save(tab) {
    const edit = tab.edit;
    if (!edit || edit.saving || edit.issue || !unsavedEditor(tab) || (edit === mounted && view.composing)) return false;
    edit.saving = true;
    changed(tab);
    const doc = edit.state.doc;
    let receipt;
    try {
      const dataBase64 = encode(doc, edit.receipt);
      receipt = await editRequest("save", edit.target, edit.create, { token: edit.receipt.token, dataBase64 });
    } catch (error) {
      edit.message = errorMessage(error);
      const uncertain = ["timeout", "core_timeout", "connection_failed", "invalid_response", "reader_edit_unconfirmed", "effect_unknown"].includes(error.code);
      if (uncertain) {
        // A response can be lost after publication. Verify the actual target
        // before allowing another request to change it.
        try {
          const file = await prepareEdit(edit.target, false);
          const sameLocation = edit.create ? file.checkoutLocation === edit.receipt.checkoutLocation
            : file.location === edit.receipt.location;
          if (sameLocation && file.bom === edit.receipt.bom
              && (doc.lines === 1 || file.crlf === edit.receipt.crlf)
              && normalize(file.source) === doc.toString()) receipt = file;
        } catch { /* Keep the draft and the failure message. */ }
      }
      if (!receipt) {
        if (error.code === "reader_edit_name_taken" && edit.create) edit.issue = "name";
        else if (error.status === 409 || uncertain) edit.issue = "changed";
        edit.saving = false;
        changed(tab);
        refresh();
        return false;
      }
    }
    edit.base = doc;
    edit.receipt = receipt;
    edit.create = false;
    edit.saving = false;
    edit.message = unsavedEditor(tab) ? "" : "保存済み";
    changed(tab);
    refresh();
    await saved(tab, edit.target, receipt);
    return !unsavedEditor(tab);
  }

  async function compare(tab) {
    const edit = tab.edit;
    resolution.disabled = true;
    try {
      const latest = await prepareEdit(edit.target, false);
      if (mounted !== edit || tab.edit !== edit) return;
      if (latest.location !== edit.receipt.location) throw new Error("作業場所が変わりました。下書きをコピーして、対象を開き直してください。");
      const draft = edit.state.doc;
      const modal = dialog("最新版と下書きの差分", "reader-merge-dialog");
      const labels = element("div", "reader-merge-labels");
      labels.append(element("strong", "", "最新版に取り込む内容"), element("strong", "", "保存前の下書き"));
      const host = element("div");
      const actions = element("div", "dialog-actions");
      let text;
      const accept = button("取り込んだ内容で編集を続ける", "primary", () => {
        text = merged.a.state.doc.toString();
        modal.close();
      });
      actions.append(button("編集に戻る", "secondary", () => modal.close()), accept);
      modal.append(labels, host, actions);
      const merged = edit.library.comparisonView(tab.path, normalize(latest.source), draft.toString(), nonce(), host);
      await new Promise((resolve) => {
        modal.addEventListener("close", resolve, { once: true });
        modal.showModal();
        merged.a.focus();
      });
      merged.destroy();
      if (text === undefined || tab.edit !== edit || edit.state.doc !== draft) return;
      const latestDoc = edit.library.Text.of(normalize(latest.source).split("\n"));
      await attach(tab, edit.target, latest, edit.location, false, text, latestDoc);
      if (mounted === edit && area.parentNode) { show(tab, area.parentNode); view.focus(); }
      await saved(tab, edit.target, latest);
    } catch (error) {
      edit.message = errorMessage(error);
      refresh();
    } finally {
      resolution.disabled = false;
    }
  }

  async function close(tab) {
    if (!unsavedEditor(tab)) return true;
    if (tab.edit.saving) { notify("保存が終わってから閉じてください。"); return false; }
    const modal = dialog("未保存の変更");
    modal.append(element("p", "editor-location", tab.path));
    const actions = element("div", "dialog-actions");
    const stay = button("編集に戻る", "secondary", () => modal.close());
    actions.append(stay, button("破棄", "quiet", () => modal.close("discard")),
      button("保存", "primary", () => modal.close("save")));
    modal.append(actions);
    const choice = await new Promise((resolve) => {
      modal.addEventListener("close", () => resolve(modal.returnValue), { once: true });
      modal.showModal();
      stay.focus();
    });
    return choice === "discard" || (choice === "save" && await save(tab));
  }

  return { attach, show, unmount, save, close, focus: () => view?.focus(),
    composing: () => Boolean(view?.composing), refresh };
}
