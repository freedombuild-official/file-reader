import { api, byId, button, copyText, element, errorMessage, notify, queryURL } from "./shared.js";
import { htmlPreview, markdown, sourceView } from "./reader-render.js";
import { documentMedia } from "./reader-media.js";
import { changeLabels, documentDiff, indexChanges } from "./reader-diff.js";
import { createDiffOverview } from "./reader-diff-overview.js";
import { createReaderHistory, renderPatch } from "./reader-history.js";
import { createReaderEditor, prepareEdit, requestNewFile, unsavedEditor } from "./reader-editor.js";
import { createHtmlRun } from "./reader-run.js";
import { createTreeTooltip } from "./reader-tree-tooltip.js";
import { createReaderDelivery } from "./reader-delivery.js";
import { createReaderSettings } from "./reader-settings.js";
import { createReaderMenu } from "./reader-menu.js";
import { createTreePins } from "./reader-tree-pins.js";

const reader = byId("reader");
const tree = byId("file-tree");
const viewport = byId("reader-viewport");
const tabsBar = byId("file-tabs");
const repoPicker = byId("repo-picker");
const worktreeToggle = byId("worktree-toggle");
const worktreeOptions = byId("worktree-options");
const openFolderButton = byId("open-folder");
const runButton = byId("run-html");
const outline = byId("reader-outline");
const outlineToggle = byId("outline-toggle");
const outlineLayout = matchMedia("(min-width: 901px)");
const fileGitStatus = byId("file-git-status");
const tabs = [];
const tabViews = new WeakMap();
const activeByCheckout = new Map();
const checkoutByFolder = new Map();
const expansions = new Map();
const folderLoads = new WeakMap();
const modes = { rendered: byId("show-rendered"), source: byId("show-source"), editor: byId("show-editor") };
const tabSingleClickDelay = 350;
const unregisteredLink = "リンク先は開いていないフォルダーにあります。「フォルダーを開く…」で選択してください。";

let current = null;
let active = null;
let auxiliary = null;
let rendering = null;
let runningHTML = false;
let settings = { externalPreviews: false, format: "rendered", treeFilter: "all", showIgnored: false, showFrontmatter: false, showOutline: true };
let outlineOverride;
let deliveryBusy = false;
let folders = [];
let worktrees = [];
let navigation = 0;
let linkAbort = null;
let tabRevealTimer;
let treeRefresh = 0;
let rootTreeLoad = Promise.resolve([]);
let choosingFolder = false;

const overview = createDiffOverview(viewport, byId("reader-diff-overview"), () => viewport.focus({ preventScroll: true }));
const runner = createHtmlRun(viewport);
const { content: treeRows, reveal: revealTreeRow } = createTreePins(tree);
const dismissTreeTooltip = createTreeTooltip(tree, reader);
const readerMenu = createReaderMenu(reader, byId("reader-menu"), report);
const history = createReaderHistory(tree, {
  open: () => { beginNavigation(); showAuxiliary(history.detail); },
  close: () => { if (auxiliary === history.detail) { auxiliary = null; render(); } },
});
history.setVisible(true);
const editor = createReaderEditor({ changed: renderTabs, saved: fileSaved, rename: renameDraft });
const preferences = createReaderSettings(applySettings);
const delivery = createReaderDelivery((busy) => { deliveryBusy = busy; updateDeliveryButton(); });

const scopeKey = (scope) => scope.repo + "/" + scope.checkout;
const filename = (path) => path.split("/").at(-1);
const parent = (path) => path.split("/").slice(0, -1).join("/");
const target = (tab) => ({ repo: tab.context.repo, checkout: tab.context.checkout, path: tab.path });

function notice(message) { return element("div", "empty-message", message); }

function icon(name, classes = "icon") {
  const namespace = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(namespace, "svg");
  const use = document.createElementNS(namespace, "use");
  use.setAttribute("href", "#icon-" + name);
  node.setAttribute("class", classes);
  node.setAttribute("aria-hidden", "true");
  node.append(use);
  return node;
}

function scopedTabs() {
  return current ? tabs.filter((tab) => scopeKey(tab.context) === scopeKey(current)) : [];
}

function tabView(tab) {
  const item = element("div", "tab");
  item.dataset.kind = "file";
  const select = button("", "quiet tab-file", (event) => selectTab(tab, event.detail));
  const label = element("span", "tab-label");
  const pin = icon("pin", "icon tab-pin");
  const close = button("", "quiet tab-close", () => void closeTab(tab));
  function toggleFixed() {
    beginNavigation();
    tab.fixed = !tab.fixed;
    renderTabs();
  }
  select.append(icon("file"), label, pin);
  select.setAttribute("aria-haspopup", "menu");
  select.setAttribute("aria-keyshortcuts", "Alt+P");
  select.addEventListener("dblclick", toggleFixed);
  select.addEventListener("keydown", (event) => {
    if (event.altKey && event.key.toLowerCase() === "p") { event.preventDefault(); toggleFixed(); }
  });
  close.append(icon("close"));
  item.append(select, close);
  const view = { item, select, label, pin, close };
  tabViews.set(tab, view);
  return view;
}

function renderTabs() {
  const items = scopedTabs().map((tab) => {
    const { item, select, label, pin, close } = tabViews.get(tab) ?? tabView(tab);
    const name = filename(tab.path);
    item.classList.toggle("active", tab === active);
    item.classList.toggle("fixed", Boolean(tab.fixed));
    item.dataset.path = tab.path;
    item.dataset.unsaved = String(unsavedEditor(tab));
    item.toggleAttribute("data-draft", Boolean(tab.edit?.create));
    item.toggleAttribute("data-missing", Boolean(tab.file.missing));
    select.setAttribute("aria-current", String(tab === active && !auxiliary));
    select.setAttribute("aria-label", name + (tab.fixed ? "（固定）" : ""));
    select.title = tab.path + " · ダブルクリックで固定を切り替え";
    if (label.textContent !== name) label.textContent = name;
    pin.toggleAttribute("hidden", !tab.fixed);
    close.setAttribute("aria-label", name + " を閉じる");
    return item;
  });
  // Keeping the clicked button attached allows the second click to form a double click.
  if (items.length !== tabsBar.children.length || items.some((item, index) => tabsBar.children[index] !== item)) {
    const focused = tabsBar.contains(document.activeElement) ? document.activeElement : null;
    tabsBar.replaceChildren(...items);
    if (focused && tabsBar.contains(focused)) focused.focus({ preventScroll: true });
  }
  for (const row of tree.querySelectorAll("[data-file]")) row.setAttribute("aria-current", String(row.dataset.file === active?.path));
}

function resetViewport() {
  rendering?.abort();
  rendering = null;
  runner.clear();
  runningHTML = false;
  runButton.textContent = "Run";
  overview.clear();
}

function render() {
  resetViewport();
  if (active?.mode !== "editor" || auxiliary) editor.unmount();
  const file = active?.file;
  const documentOpen = Boolean(file && !auxiliary);
  byId("reader-toolbar").hidden = !documentOpen;
  const gitKind = documentOpen && file.gitDiff?.kind;
  fileGitStatus.hidden = !gitKind;
  if (gitKind) {
    fileGitStatus.dataset.gitStatus = gitKind;
    fileGitStatus.textContent = changeLabels[gitKind].label;
    fileGitStatus.title = "このファイルの Git 差分を開く";
    fileGitStatus.setAttribute("aria-label", fileGitStatus.title + " · " + changeLabels[gitKind].label);
  }
  updateOutline();
  updateDeliveryButton();
  byId("reader-run-controls").hidden = !(documentOpen && file.kind === "html" && typeof file.source === "string" && !file.missing
    && active.mode === "rendered" && !active.edit?.create);
  renderTabs();
  if (auxiliary) {
    viewport.replaceChildren(auxiliary);
    return;
  }
  if (!file) {
    const empty = notice(current ? "ファイルを選択してください。" : "フォルダーを開いてファイルを選択してください。");
    if (!current) {
      const open = button("フォルダーを開く…", "secondary open-folder-empty", chooseFolder);
      open.disabled = choosingFolder;
      open.setAttribute("aria-haspopup", "dialog");
      empty.append(open);
    }
    viewport.replaceChildren(empty);
    return;
  }
  const tab = active;
  for (const [mode, control] of Object.entries(modes)) control.setAttribute("aria-pressed", String(tab.mode === mode));
  modes.rendered.disabled = Boolean(tab.edit?.create);
  modes.source.disabled = typeof file.source !== "string" || Boolean(tab.edit?.create);
  modes.editor.hidden = !file.editable && !tab.edit;
  byId("copy-file").disabled = modes.source.disabled;
  let headings = [];
  if (tab.mode === "editor" && tab.edit) {
    editor.show(tab, viewport);
  } else {
    const diff = documentDiff(file);
    if (tab.mode === "source" && typeof file.source === "string") {
      const source = sourceView(file.source, diff, tab.sourceDisplay);
      tab.sourceDisplay = source.display;
      viewport.replaceChildren(source.node);
      overview.showSource(source);
    } else if (file.kind === "markdown" && typeof file.source === "string") {
      rendering = new AbortController();
      const media = documentMedia((relative) => mediaURL(tab, relative), rendering.signal,
        settings.externalPreviews ? (kind, reference, signal) =>
          api("/api/external-preview", { body: { kind, reference }, signal }) : null);
      const document = markdown(file.source, tab.path, followLink,
        { diff, media, showFrontmatter: settings.showFrontmatter, signal: rendering.signal, openLocalLink: followAbsoluteLink });
      viewport.replaceChildren(document.node);
      overview.showRendered(document.node);
      headings = document.outline;
    } else if (file.kind === "html" && typeof file.source === "string") {
      viewport.replaceChildren(htmlPreview(file.source, file.name));
    } else if (file.mediaType && !file.missing && !file.tooLarge) {
      viewport.replaceChildren(renderMedia(tab));
    } else if (typeof file.source === "string") {
      viewport.replaceChildren(sourceView(file.source, diff).node);
    } else viewport.replaceChildren(notice(file.tooLarge ? "ファイルが表示上限を超えています。" : "この形式のプレビューは利用できません。"));
  }
  renderOutline(file, headings);
  viewport.scrollTop = tab.scroll ?? 0;
}

function mediaURL(tab, relative) { return queryURL("/api/media", { ...target(tab), path: relative }); }

function updateDeliveryButton() {
  const control = byId("file-http");
  const file = active?.file;
  const willRun = file?.kind === "html" && active.mode !== "source";
  const label = willRun ? "保存済み HTML を HTTP Delivery で実行" : "このファイルを HTTP Delivery で開く";
  control.title = label;
  control.setAttribute("aria-label", label);
  control.disabled = deliveryBusy || !file || file.missing || file.byteLength === null || active.edit?.create
    || file.byteLength > 64 * 1024 * 1024 || (willRun && typeof file.source !== "string");
}

function renderMedia(tab) {
  const { file } = tab;
  const node = element(file.kind === "image" ? "img" : file.kind === "pdf" ? "iframe" : file.kind, file.kind === "pdf" ? "pdf-preview" : "");
  node.src = mediaURL(tab, tab.path);
  node.title = file.name;
  if (file.kind === "pdf") return node;
  if (file.kind === "image") node.alt = file.name;
  else { node.controls = true; node.preload = "metadata"; }
  const box = element("div", "media-preview");
  node.addEventListener("error", () => box.replaceChildren(notice("メディアを開けませんでした。形式とサイズを確認してください。")), { once: true });
  box.append(node);
  return box;
}

function renderOutline(file, headings) {
  const body = byId("outline-body");
  const information = element("dl");
  const values = [
    ["パス", file.path], ["形式", file.mediaType || file.kind],
    ["サイズ", file.byteLength === null ? "—" : file.byteLength.toLocaleString() + " bytes"],
    ["行数", typeof file.source === "string" ? file.lineCount : "—"],
    ["更新", file.modifiedAt ? new Date(file.modifiedAt).toLocaleString() : "—"],
  ];
  if (file.gitDiff) values.push(["Git", changeLabels[file.gitDiff.kind].label]);
  for (const [label, value] of values) information.append(element("dt", "", label), element("dd", "", value));
  const navigation = element("nav");
  navigation.setAttribute("aria-label", "目次");
  for (const heading of headings) {
    const item = button(heading.title, "quiet outline-link", () => byId(heading.id)?.scrollIntoView({ block: "start" }));
    navigation.append(item);
  }
  body.replaceChildren(information, navigation);
}

function updateOutline() {
  const visible = Boolean(active && !auxiliary && (outlineOverride ?? (outlineLayout.matches && settings.showOutline)));
  outline.hidden = !visible;
  outlineToggle.setAttribute("aria-expanded", String(visible));
}

function applySettings(next) {
  const previous = settings;
  settings = next;
  document.documentElement.dataset.textSize = next.textSize;
  if (previous.showOutline !== next.showOutline) outlineOverride = undefined;
  updateOutline();
  if ((previous.showFrontmatter !== next.showFrontmatter || previous.externalPreviews !== next.externalPreviews)
      && active?.file?.kind === "markdown" && active.mode === "rendered" && !auxiliary) {
    rememberScroll();
    render();
  }
  if (previous.showIgnored !== next.showIgnored || previous.treeFilter !== next.treeFilter) void refreshTree().catch(report);
}

function beginNavigation() {
  clearTimeout(tabRevealTimer);
  linkAbort?.abort();
  linkAbort = null;
  return ++navigation;
}

function rememberScroll() {
  if (active && !auxiliary) active.scroll = viewport.scrollTop;
}

function activate(tab) {
  readerMenu.close();
  rememberScroll();
  active = tab;
  auxiliary = null;
  if (tab) activeByCheckout.set(scopeKey(tab.context), tab);
  else if (current) activeByCheckout.delete(scopeKey(current));
  render();
}

function selectTab(tab, clicks) {
  if (clicks > 1) return;
  const request = beginNavigation();
  if (tab !== active || auxiliary) activate(tab);
  if (tab.edit?.create || tab.file.missing) return;
  const reveal = () => revealDocument(tab, request, true);
  if (clicks === 0) reveal();
  else tabRevealTimer = setTimeout(reveal, tabSingleClickDelay);
}

async function closeTab(tab) {
  if (!await editor.close(tab)) return;
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  tabs.splice(index, 1);
  if (active === tab) {
    beginNavigation();
    activate(scopedTabs().at(-1) ?? null);
  } else renderTabs();
}

function addFileTab(context, relative, file, { newTab = false, keepTab = null } = {}) {
  const source = file.kind === "text" || (settings.format === "source" && typeof file.source === "string");
  const tab = { context, path: relative, file, mode: source ? "source" : "rendered", fixed: newTab };
  const reusable = newTab ? -1 : tabs.findIndex((entry) => scopeKey(entry.context) === scopeKey(context)
    && entry !== keepTab && !entry.fixed && !entry.preparing && !unsavedEditor(entry));
  if (reusable < 0) tabs.push(tab);
  else tabs.splice(reusable, 1, tab);
  return tab;
}

async function openFile(relative, fragment, { newTab = false, reveal = false } = {}) {
  if (!current) return;
  const context = current;
  const request = beginNavigation();
  let tab = !newTab && scopedTabs().find((entry) => entry.path === relative);
  if (!tab) {
    const file = await api("/api/file", { query: { repo: context.repo, checkout: context.checkout, path: relative } }).catch((error) => {
      if (request === navigation) throw error;
    });
    if (request !== navigation) return;
    tab = addFileTab(context, relative, file, { newTab });
  }
  if (fragment && tab.file.kind === "markdown" && typeof tab.file.source === "string") tab.mode = "rendered";
  activate(tab);
  scrollToHeading(fragment);
  if (matchMedia("(max-width: 640px)").matches) toggleSidebar(false);
  if (reveal) revealDocument(tab, request);
}

function scrollToHeading(fragment) {
  if (!fragment) return;
  const heading = [...viewport.querySelectorAll("h1,h2,h3,h4,h5,h6")].find((item) => item.dataset.slug === fragment
    || item.id === fragment || item.textContent.trim().replace(/\s+/g, "-").toLowerCase() === fragment.toLowerCase());
  heading?.scrollIntoView({ block: "start" });
}

function revealDocument(tab, request, focus = false) {
  void revealTreePath(tab.path, request, { focus }).catch((error) => {
    if (request === navigation) report(error);
  });
}

async function followLink(relative, _pin, fragment, { directory = false, absoluteFallback = false } = {}) {
  try {
    if (directory) {
      const request = beginNavigation();
      const found = await revealTreePath(relative, request, { directory: true, focus: true });
      if (!found && request === navigation) notify(absoluteFallback ? unregisteredLink : "リンク先のフォルダーを表示できません。");
    } else await openFile(relative, fragment, { reveal: true });
  } catch (error) {
    if (absoluteFallback && error.code === "reader_not_found") notify(unregisteredLink);
    else report(error);
  }
}

async function followAbsoluteLink(path, fragment, openRelative) {
  const source = active;
  if (!source || !current || auxiliary) return;
  if (current.pathSeparator === "\\" && path.startsWith("/")) return openRelative?.();

  const request = beginNavigation();
  const controller = new AbortController();
  linkAbort = controller;
  const { signal } = controller;
  try {
    const { target: destination } = await api("/api/reader-link", { body: { ...target(source), path }, signal });
    if (request !== navigation) return;
    if (!destination) {
      if (openRelative) return openRelative({ absoluteFallback: true });
      notify(unregisteredLink);
      return;
    }

    const sameCheckout = scopeKey(current) === scopeKey(destination);
    let context = current;
    let available = worktrees;
    if (!sameCheckout) {
      const { repo, checkout } = destination;
      const [listed, selected] = await Promise.all([
        api("/api/worktrees", { query: { repo }, signal }),
        api("/api/checkout", { body: { repo, checkout }, signal }),
      ]);
      if (request !== navigation) return;
      if (selected.id !== checkout || !listed.worktrees.some((entry) => entry.id === checkout && entry.location === selected.location)) {
        throw new Error("リンク先の作業版が変わりました。");
      }
      available = listed.worktrees;
      context = checkoutContext(repo, selected);
    }

    const file = await api("/api/file", { query: destination, signal });
    if (request !== navigation) return;
    if (file.missing || file.path !== destination.path) throw new Error("リンク先のファイルが変わりました。");

    let tab = tabs.find((entry) => scopeKey(entry.context) === scopeKey(context)
      && entry.path === file.path && !entry.edit?.create);
    if (tab) tab.file = file;
    else tab = addFileTab(context, file.path, file, { keepTab: source });
    if (fragment && file.kind === "markdown" && typeof file.source === "string") tab.mode = "rendered";
    if (sameCheckout) activate(tab);
    else openCheckout(context, available, tab);
    scrollToHeading(fragment);
    if (matchMedia("(max-width: 640px)").matches) toggleSidebar(false);
    revealDocument(tab, request);
  } catch (error) {
    if (request === navigation && error.name !== "AbortError") notify("リンク先を開けません。 " + errorMessage(error));
  } finally {
    if (linkAbort === controller) linkAbort = null;
  }
}

function expandedPaths(context) {
  const key = scopeKey(context);
  if (!expansions.has(key)) expansions.set(key, new Set());
  return expansions.get(key);
}

async function revealTreePath(relative, request, { directory = false, focus = false } = {}) {
  const context = current;
  const revision = treeRefresh;
  const valid = () => request === navigation && context === current && revision === treeRefresh;
  if (!context || !valid()) return false;
  history.showFiles();
  if (focus) toggleSidebar(true);
  await rootTreeLoad;
  if (!valid()) return false;

  const parts = relative.split("/");
  if (!directory) parts.pop();
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? prefix + "/" + part : part;
    const folder = treeRows.querySelector('details[data-directory="' + CSS.escape(prefix) + '"]');
    if (!folder) return false;
    folder.open = true;
    await folderLoads.get(folder)();
    if (!valid()) return false;
  }
  const attribute = directory ? "data-path" : "data-file";
  const row = treeRows.querySelector('.tree-entry[' + attribute + '="' + CSS.escape(relative) + '"]');
  if (row) revealTreeRow(row, focus);
  return Boolean(row);
}

function mark(kind) {
  const badge = element("span", "git-marker", changeLabels[kind].badge);
  badge.setAttribute("aria-hidden", "true");
  badge.title = changeLabels[kind].label;
  return badge;
}

function treeRow(row, entry, kind) {
  row.dataset.path = entry.path;
  row.dataset.kind = entry.kind;
  row.dataset.ignored = String(entry.ignored);
  if (entry.missing) row.dataset.missing = "";
  row.style.setProperty("--depth", entry.path.split("/").length - 1);
  row.setAttribute("aria-haspopup", "menu");
  const description = [entry.path];
  row.append(icon(entry.kind === "directory" ? "folder" : "file", "icon tree-item-icon"),
    element("span", "entry-label", entry.name));
  if (kind) {
    row.dataset.gitStatus = kind;
    row.prepend(mark(kind));
    const label = changeLabels[kind].label;
    description.push(entry.kind === "directory" ? "配下に Git の" + label + "あり" : "Git の" + label);
  }
  row.setAttribute("aria-description", description.join(" · "));
}

async function fillTree(container, relative, context, request) {
  const data = await api("/api/tree", { query: { repo: context.repo, checkout: context.checkout,
    path: relative, ignored: settings.showIgnored ? 1 : undefined } });
  if (current !== context || request !== treeRefresh) return [];
  const markers = indexChanges(data.changes);
  const fragment = document.createDocumentFragment();
  const expanded = expandedPaths(context);
  const changesOnly = context.git && settings.treeFilter === "changed";
  const entries = changesOnly ? data.entries.filter((entry) =>
    (entry.kind === "directory" ? markers.folders : markers.files).has(entry.path)) : data.entries;
  for (const entry of entries) {
    if (entry.kind === "directory") {
      const details = element("details");
      details.dataset.directory = entry.path;
      const summary = element("summary", "tree-entry tree-folder");
      summary.append(icon("chevron", "icon tree-chevron"));
      treeRow(summary, entry, markers.folders.get(entry.path));
      const children = element("div", "tree-children");
      let loading;
      let loaded = false;
      details.append(summary, children);
      details.open = expanded.has(entry.path);
      async function loadChildren() {
        if (loaded) return;
        if (!loading) {
          loading = fillTree(children, entry.path, context, request)
            .then(() => { loaded = true; })
            .catch((error) => {
              if (details.isConnected && request === treeRefresh) children.replaceChildren(notice(errorMessage(error)));
              throw error;
            })
            .finally(() => { loading = null; });
        }
        return loading;
      }
      folderLoads.set(details, loadChildren);
      details.addEventListener("toggle", () => {
        if (!details.isConnected || request !== treeRefresh) return;
        if (details.open) {
          expanded.add(entry.path);
          void loadChildren().catch(() => {});
        } else expanded.delete(entry.path);
      });
      fragment.append(details);
    } else {
      const row = button("", "quiet tree-entry tree-file", () => void openFile(entry.path).catch(report));
      row.dataset.file = entry.path;
      treeRow(row, entry, markers.files.get(entry.path));
      fragment.append(row);
    }
  }
  if (data.truncated) fragment.append(notice("表示できる項目は先頭5,000件です。"));
  if (!entries.length) fragment.append(notice(changesOnly ? "Git の変更はありません。" : "表示できるファイルがありません。"));
  container.replaceChildren(fragment);
  for (const row of container.querySelectorAll("[data-file]")) row.setAttribute("aria-current", String(row.dataset.file === active?.path));
  return data.entries;
}

function refreshTree() {
  if (!current) return Promise.resolve([]);
  readerMenu.close();
  rootTreeLoad = fillTree(treeRows, "", current, ++treeRefresh);
  return rootTreeLoad;
}

function showWorktrees(open) {
  worktreeOptions.hidden = !open;
  worktreeToggle.setAttribute("aria-expanded", String(open));
  if (open) repoPicker.open = false;
}

function updateRepositoryControls() {
  const selected = folders.find((folder) => folder.id === current?.repo);
  byId("repo-label").textContent = selected?.label || "リポジトリを選択";
  repoPicker.querySelector("summary").title = selected?.location ?? "";
  byId("repo-options").replaceChildren(...folders.map((folder) => {
    const item = button(folder.label, "quiet repo-option", () => {
      repoPicker.open = false;
      repoPicker.querySelector("summary").focus();
      void selectFolder(folder).catch(report);
    });
    item.title = folder.location;
    item.setAttribute("aria-pressed", String(folder.id === current?.repo));
    return item;
  }));
  worktreeToggle.disabled = !worktrees.some((checkout) => checkout.git);
  worktreeToggle.title = current?.git ? "worktree を切り替え · " + current.label : "worktree を切り替え";
  worktreeOptions.replaceChildren(...worktrees.map((checkout) => {
    const item = button(checkout.label, "quiet repo-option", () => {
      showWorktrees(false);
      worktreeToggle.focus();
      if (selected && current.checkout !== checkout.id) void switchCheckout(selected, checkout.id, beginNavigation()).catch(report);
    });
    item.title = checkout.location;
    item.setAttribute("aria-pressed", String(checkout.id === current?.checkout));
    return item;
  }));
}

function checkoutContext(repo, state) {
  return { repo, checkout: state.id, location: state.location, pathSeparator: state.pathSeparator, label: state.label, git: state.git };
}

function openCheckout(context, available, tab) {
  current = context;
  checkoutByFolder.set(context.repo, context.checkout);
  worktrees = available;
  const checkoutTabs = scopedTabs();
  for (const entry of checkoutTabs) entry.context = context;
  activate(tab ?? activeByCheckout.get(scopeKey(context)) ?? checkoutTabs.at(-1) ?? null);
  updateRepositoryControls();
  history.setTarget(context.git ? { repo: context.repo, checkout: context.checkout } : null);
  byId("git-controls").hidden = !context.git;
  byId("reload-repo").disabled = false;
  byId("reset-tree").disabled = false;
  byId("reader-new-file").disabled = false;
  treeRows.replaceChildren(notice("フォルダーを読み込んでいます。"));
  tree.scrollTop = tree.scrollLeft = 0;
  return refreshTree();
}

async function switchCheckout(folder, id, request, available = worktrees) {
  const state = await api("/api/checkout", { body: { repo: folder.id, checkout: id } });
  if (request !== navigation) return;
  const files = await openCheckout(checkoutContext(folder.id, state), available);
  if (request !== navigation || active) return;
  const readme = files.find((entry) => entry.kind === "file" && !entry.missing && /^readme(?:\.md|\.txt)?$/i.test(entry.name));
  if (readme) await openFile(readme.path);
}

async function selectFolder(folder, request = beginNavigation()) {
  const { worktrees } = await api("/api/worktrees", { query: { repo: folder.id } });
  if (request !== navigation) return;
  const previous = checkoutByFolder.get(folder.id);
  const checkout = worktrees.find((item) => item.id === previous)
    ?? worktrees.find((item) => item.id === folder.initial) ?? worktrees[0];
  if (!checkout) throw new Error("利用できる作業版がありません。");
  await switchCheckout(folder, checkout.id, request, worktrees);
}

function showAuxiliary(node) {
  rememberScroll();
  auxiliary = node;
  render();
}

async function showChanges() {
  if (!current?.git) return;
  const request = beginNavigation();
  const context = current;
  const { changes } = await api("/api/changes", { query: { repo: context.repo, checkout: context.checkout } });
  if (request !== navigation) return;
  const view = auxiliaryHeading("Git の変更");
  const list = element("div", "diff-changes");
  for (const item of changes) {
    const select = button(changeLabels[item.kind].badge + "　" + item.path, "quiet diff-change", () => void openFile(item.path).catch(report));
    list.append(select);
  }
  view.append(changes.length ? list : notice("作業版に変更はありません。"));
  showAuxiliary(view);
}

async function showFileDiff() {
  const tab = active;
  if (!tab?.file.gitDiff || auxiliary) return;
  const request = beginNavigation();
  const { patch } = await api("/api/file", { query: { ...target(tab), patch: 1 } });
  if (request !== navigation) return;
  const view = auxiliaryHeading("ファイルの Git 差分");
  view.append(element("p", "git-scope", tab.context.label + " / " + tab.path));
  view.append(...renderPatch(patch ?? { status: "empty" }, "作業版のファイル差分"));
  showAuxiliary(view);
}

function auxiliaryHeading(title) {
  const view = element("section", "git-view");
  const heading = element("div", "reader-commit-heading");
  heading.append(element("h1", "", title), button("文書に戻る", "quiet", () => { auxiliary = null; render(); }));
  view.append(heading);
  return view;
}

async function setMode(mode) {
  const tab = active;
  if (!tab || modes[mode].disabled || modes[mode].hidden) return;
  if (mode === "editor" && tab.preparing) return;
  const request = beginNavigation();
  if (mode === "editor" && !tab.edit) {
    tab.preparing = true;
    try {
      const receipt = await prepareEdit(target(tab), false);
      if (request !== navigation) return;
      await editor.attach(tab, target(tab), receipt, tab.context.label, false);
    } finally { tab.preparing = false; }
  }
  if (request !== navigation) return;
  rememberScroll();
  tab.mode = mode;
  auxiliary = null;
  render();
  if (mode === "editor") editor.focus();
}

function nameDialog(context, folder, initial) {
  const query = { repo: context.repo, checkout: context.checkout };
  return requestNewFile({
    title: initial ? "新しい保存先" : "新規ファイル",
    location: context.label,
    folder,
    initial,
    listDestinations: (path, signal) => api("/api/tree", { query: { ...query, path, destinations: 1 }, signal }),
    prepare: async (path, version) => ({ path, receipt: await prepareEdit({ ...query, path }, true, version) }),
  });
}

async function newFile(folder = active ? parent(active.path) : "") {
  const context = current;
  if (!context) return;
  const request = beginNavigation();
  const result = await nameDialog(context, folder);
  if (!result || request !== navigation) return;
  const file = { name: filename(result.path), path: result.path, kind: "text", source: "", editable: true, lineCount: 0, byteLength: 0 };
  const tab = { context, path: result.path, mode: "editor", file, fixed: true };
  await editor.attach(tab, target(tab), result.receipt, context.label, true);
  tabs.push(tab);
  if (request !== navigation) return;
  activate(tab);
  editor.focus();
}

async function renameDraft(tab) {
  const result = await nameDialog(tab.context, parent(tab.path), filename(tab.path));
  if (!result || tab !== active) return;
  const draft = tab.edit.state.doc.toString();
  tab.path = result.path;
  tab.file.path = result.path;
  tab.file.name = filename(result.path);
  await editor.attach(tab, target(tab), result.receipt, tab.context.label, true, draft);
  render();
  editor.focus();
}

async function fileSaved(tab, address) {
  try {
    tab.file = await api("/api/file", { query: address });
    if (tab.context === current) await refreshTree();
    if (tab === active) render();
  } catch (error) { report(error); }
}

async function refreshVisible() {
  const context = current;
  if (!context) return;
  const request = beginNavigation();
  const tab = active;
  const [refresh] = await Promise.allSettled([
    api("/api/worktrees", { query: { repo: context.repo } }),
    refreshTree().catch(report),
  ]);
  if (request !== navigation) return;
  if (refresh.status === "fulfilled") {
    worktrees = refresh.value.worktrees;
    updateRepositoryControls();
  } else report(refresh.reason);
  if (tab && active === tab && !tab.edit?.create) {
    tab.file = await api("/api/file", { query: target(tab) });
    if (request === navigation) { rememberScroll(); render(); }
  }
  history.setVisible(true);
}

function toggleSidebar(visible) {
  reader.dataset.files = String(visible);
  byId("mobile-files").setAttribute("aria-expanded", String(visible));
}

function report(error) {
  if (error?.name !== "AbortError") notify(errorMessage(error));
}

function showPathMenu(event) {
  const row = event.target.closest(".tree-entry[data-path], .tab[data-path]");
  const context = current;
  if (!row || !context) return;
  event.preventDefault();
  dismissTreeTooltip();
  repoPicker.open = false;
  showWorktrees(false);
  const { path, kind } = row.dataset;
  const { location, pathSeparator } = context;
  const absolute = (location.endsWith(pathSeparator) ? location : location + pathSeparator)
    + path.split("/").join(pathSeparator);
  const missing = row.hasAttribute("data-missing") || row.hasAttribute("data-draft");
  const address = { repo: context.repo, checkout: context.checkout, path, kind };
  const items = [
    { label: "絶対パスをコピー", run: () => copyText(absolute, "絶対パス") },
    { label: "相対パスをコピー", run: () => copyText(path, "相対パス") },
    kind === "directory"
      ? { label: "新規ファイルを作成", disabled: missing, run: () => newFile(path) }
      : { label: "新しいタブで開く", disabled: row.hasAttribute("data-draft"), run: () => openFile(path, "", { newTab: true }) },
    { label: "保存場所を表示", disabled: missing, run: () => api("/api/reveal", { body: address }) },
  ];
  const point = event.type === "contextmenu" && (event.clientX || event.clientY)
    ? { x: event.clientX, y: event.clientY } : undefined;
  readerMenu.show(row.querySelector(".tab-file") ?? row, path + " の操作", items, point);
}

async function loadFolders() {
  ({ folders } = await api("/api/folders"));
  updateRepositoryControls();
}

function setFolderPickerBusy(busy) {
  choosingFolder = busy;
  openFolderButton.disabled = busy;
  repoPicker.querySelector("summary").setAttribute("aria-busy", String(busy));
  const shortcut = viewport.querySelector(".open-folder-empty");
  if (shortcut) shortcut.disabled = busy;
}

async function chooseFolder() {
  if (choosingFolder) return;
  const request = beginNavigation();
  if (repoPicker.open) {
    repoPicker.open = false;
    repoPicker.querySelector("summary").focus();
  }
  setFolderPickerBusy(true);
  try {
    const { folder } = await api("/api/folders", { body: {} });
    if (folder) {
      await loadFolders();
      if (request === navigation) await selectFolder(folder, request);
    }
  } catch (error) { report(error); }
  finally { setFolderPickerBusy(false); }
}

openFolderButton.addEventListener("click", chooseFolder);

repoPicker.addEventListener("toggle", () => { if (repoPicker.open) showWorktrees(false); });
worktreeToggle.addEventListener("click", () => showWorktrees(worktreeOptions.hidden));
document.addEventListener("pointerdown", (event) => {
  if (!repoPicker.contains(event.target)) repoPicker.open = false;
  if (!worktreeOptions.contains(event.target) && !worktreeToggle.contains(event.target)) showWorktrees(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
  if (repoPicker.open) {
    repoPicker.open = false;
    repoPicker.querySelector("summary").focus();
  } else if (!worktreeOptions.hidden) {
    showWorktrees(false);
    worktreeToggle.focus();
  }
});
reader.addEventListener("contextmenu", showPathMenu);
reader.addEventListener("keydown", (event) => {
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) showPathMenu(event);
});
byId("reload-repo").addEventListener("click", () => void refreshVisible().catch(report));
byId("reset-tree").addEventListener("click", () => {
  if (!current) return;
  beginNavigation();
  expandedPaths(current).clear();
  history.showFiles();
  for (const folder of treeRows.querySelectorAll("details[open]")) folder.open = false;
  tree.scrollTop = tree.scrollLeft = 0;
});
byId("reader-new-file").addEventListener("click", () => void newFile().catch(report));
byId("changes-toggle").addEventListener("click", () => void showChanges().catch(report));
fileGitStatus.addEventListener("click", () => void showFileDiff().catch(report));
outlineToggle.addEventListener("click", () => { outlineOverride = outline.hidden; updateOutline(); });
byId("outline-close").addEventListener("click", () => { outlineOverride = false; updateOutline(); outlineToggle.focus(); });
outlineLayout.addEventListener("change", () => { outlineOverride = undefined; updateOutline(); });
byId("mobile-files").addEventListener("click", () => toggleSidebar(reader.dataset.files !== "true"));
const copyIcon = byId("copy-file").querySelector("use");
let restoreCopyIcon;
byId("copy-file").addEventListener("click", async () => {
  if (!await copyText(active?.file.source ?? "")) return;
  clearTimeout(restoreCopyIcon);
  copyIcon.setAttribute("href", "#icon-check");
  restoreCopyIcon = setTimeout(() => copyIcon.setAttribute("href", "#icon-copy"), 1600);
});
byId("file-http").addEventListener("click", () => {
  if (active) void delivery.start({ ...target(active), format: active.mode === "source" ? "source" : "rendered" });
});
for (const [mode, control] of Object.entries(modes)) control.addEventListener("click", () => void setMode(mode).catch(report));
runButton.addEventListener("click", () => {
  if (runningHTML) { render(); return; }
  if (!active || active.file.kind !== "html" || active.mode !== "rendered") return;
  runner.show(active, target(active));
  runningHTML = true;
  runButton.textContent = "停止";
});

window.addEventListener("keydown", (event) => {
  if (!byId("settings").hidden) return;
  if (event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey) || event.shiftKey || auxiliary
      || active?.mode !== "editor" || event.isComposing || editor.composing()) return;
  event.preventDefault();
  void editor.save(active).catch(report);
});
window.addEventListener("beforeunload", (event) => {
  if (tabs.some(unsavedEditor)) { event.preventDefault(); event.returnValue = true; }
});
window.addEventListener("pagehide", () => { rendering?.abort(); runner.clear(true); });
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void preferences.load().then(render).catch(report);
});
render();
void delivery.refresh();
Promise.all([preferences.load().catch(report), loadFolders()])
  .then(() => { if (!current && folders.length) return selectFolder(folders[0]); }).catch(report);
