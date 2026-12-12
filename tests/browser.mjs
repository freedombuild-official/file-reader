import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Readable } from "node:stream";
import path from "node:path";
import os from "node:os";
import { startFileReader } from "../dist/server/app.js";

async function browserExecutable() {
  const given = process.env.FILE_READER_BROWSER;
  if (given) {
    assert(path.isAbsolute(given), "FILE_READER_BROWSER must be an absolute path");
    await access(given);
    return given;
  }
  const windows = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = process.platform === "win32" ? windows.flatMap((root) => [
    path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
  ]) : process.platform === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ] : ["/usr/bin/chromium", "/usr/bin/google-chrome"];
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; }
    catch { /* Try the next installed browser. */ }
  }
  throw new Error("Install Chrome or Edge, or set FILE_READER_BROWSER to the executable path.");
}

async function until(operation, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try {
      const result = await operation();
      if (result) return result;
    } catch (error) { last = error; }
    await sleep(45);
  } while (Date.now() < deadline);
  throw new Error("Browser did not reach: " + description, { cause: last });
}

class DevTools {
  constructor(endpoint) {
    this.socket = new WebSocket(endpoint);
    this.pending = new Map();
    this.exceptions = [];
    this.next = 1;
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("close", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("Chrome DevTools connection closed"));
      }
      this.pending.clear();
    });
    this.socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === "Runtime.exceptionThrown") {
        const details = message.params.exceptionDetails;
        this.exceptions.push(details.exception?.description ?? details.text);
      }
      const reply = this.pending.get(message.id);
      if (!reply) return;
      clearTimeout(reply.timer);
      this.pending.delete(message.id);
      if (message.error) reply.reject(new Error(message.error.message));
      else reply.resolve(message.result);
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Chrome DevTools timeout for " + method));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, contextId) {
    const result = await this.send("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
}

async function browserTargets(profile) {
  const contents = await until(() => readFile(path.join(profile, "DevToolsActivePort"), "utf8"), "DevTools port");
  const port = Number(contents.split(/\r?\n/)[0]);
  assert(Number.isInteger(port) && port > 0 && port < 65536);
  return (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
}

async function connect(profile, match = () => true) {
  return new DevTools(await until(async () => {
    const pages = await browserTargets(profile);
    return pages.find((page) => page.type === "page" && match(page))?.webSocketDebuggerUrl;
  }, "browser page"));
}

function waveFixture() {
  const sampleRate = 8000;
  const bytes = Buffer.alloc(44 + 2 * (sampleRate / 4));
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

function pdfFixture() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>",
    "<< /Length 0 >>\nstream\nendstream",
  ];
  let document = "%PDF-1.4\n";
  const offsets = [];
  for (const [index, value] of objects.entries()) {
    offsets.push(document.length);
    document += (index + 1) + " 0 obj\n" + value + "\nendobj\n";
  }
  const crossReference = document.length;
  document += "xref\n0 5\n0000000000 65535 f \n";
  for (const offset of offsets) document += String(offset).padStart(10, "0") + " 00000 n \n";
  return document + "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n" + crossReference + "\n%%EOF\n";
}

// Two synthetic 16×16 green frames encoded as VP8.
const video = Buffer.from([
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZU",
  "rmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrXsYMPQkBNgIRM",
  "YXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QO5rKA4JCwgRC6",
  "gRCagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweB9DtnXY54EAo7yBAACA",
  "8AIAnQEqEAAQAABHCIWFiIWEiAICAnWqA/gD+gINTRgA/v1u8//itYdZxf+K3//TZPFXjP/piwCjlYEA+gCxAQAFEKwAGAAYWC/0",
  "AAgAAA==",
].join(""), "base64");

const executable = await browserExecutable();
const nativePicker = process.env.FILE_READER_NATIVE_PICKER === "1";
const pickerTimeout = nativePicker ? 180_000 : 15_000;
const temp = await mkdtemp(path.join(os.tmpdir(), "file-reader-browser-"));
const repo = path.join(temp, "Documents");
const linked = path.join(temp, "Linked");
const otherRepo = path.join(temp, "Reference Repository");
const otherFile = "notes/Team #2.md";
const linkIndex = "links.md";
let app, browser, cdp, exited;
try {
  await mkdir(repo);
  function gitAt(root, ...args) {
    return execFileSync("git", ["-C", root, "-c", "user.name=Browser Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        env: { ...process.env, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_GLOBAL: os.devNull } }).trim();
  }
  const git = (...args) => gitAt(repo, ...args);

  const original = "---\nreview: fixture\n---\n# 設計メモ\n\n## 確認事項\n\nファイルと Git の変更を同じ画面で確認する。\n\n![図](figure.svg)\n";
  const readme = path.join(repo, "README.md");
  await writeFile(readme, original);
  const example = [
    "# External media", "[Card](https://sample.example.org/article#section)",
    "[No metadata](https://sample.example.org/plain)", "![preview](https://sample.example.org/photo.png)",
    "Text [inline](https://sample.example.org/inline) stays here.",
    "`https://sample.example.org/code`", "~~~\nhttps://sample.example.org/fenced\n~~~",
    '<iframe src="https://www.youtube.com/embed/M7lc1UVf-VE?start=42&autoplay=1" onload="window.injection=true"></iframe>',
    "> Quote [X](https://x.com/test/status/45) [same](https://twitter.com/test/status/45)",
    "https://bsky.app/profile/test.example.org/post/3jzn6g7ixgq2y",
    '<iframe src="https://unrelated.example.org/"></iframe>',
    ...Array.from({ length: 95 }, (_, i) => "Long document " + i), "https://sample.example.org/lazy",
  ].join("\n\n");
  await writeFile(path.join(repo, "media.md"), example);
  const requests = [];
  await writeFile(path.join(repo, "preview.html"), '<p id="preview-result">待機中</p><script src="/preview.js"></script>');
  await writeFile(path.join(repo, "preview.js"), 'document.querySelector("#preview-result").textContent = "ローカル資材を読み込みました";');
  await writeFile(path.join(repo, "figure.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
  await writeFile(path.join(repo, "sample.pdf"), pdfFixture());
  await writeFile(path.join(repo, "sample.wav"), waveFixture());
  await writeFile(path.join(repo, "sample.webm"), video);
  await mkdir(path.join(repo, "docs", "archive"), { recursive: true });
  await writeFile(path.join(repo, "docs", "notes.md"), "# 深い場所のファイル\n");
  const longName = "00-" + "architecture-review-documentation-".repeat(3) + "notes.md";
  await writeFile(path.join(repo, "docs", "archive", longName), "# 横スクロールの資料\n");
  await Promise.all(Array.from({ length: 44 }, (_, index) =>
    writeFile(path.join(repo, "docs", "archive", "guide-" + String(index + 1).padStart(2, "0") + ".md"), "# 資料\n")));
  await writeFile(path.join(repo, ".gitignore"), "hidden.txt\n");
  await writeFile(path.join(repo, "hidden.txt"), "ignored fixture\n");
  git("init", "--initial-branch=main");
  git("add", "--all");
  git("commit", "-m", "ブラウザー受入用の資料");
  git("worktree", "add", "-b", "browser-check", linked);
  await writeFile(path.join(linked, "linked.txt"), "linked worktree source\n");
  await writeFile(path.join(repo, "docs", "notes.md"), "# 深い場所の変更\n");
  await writeFile(path.join(repo, "added.txt"), "new working file\n");

  const revealed = [];
  const repoRoot = await realpath(repo);
  if (!nativePicker) {
    await mkdir(path.join(otherRepo, "notes"), { recursive: true });
    await writeFile(path.join(otherRepo, otherFile), ["# 参照資料", ...Array(32).fill("あらかじめ記載した情報。"),
      "## 移動先", ...Array(24).fill("見出し以降の本文。")].join("\n\n"));
    gitAt(otherRepo, "init", "--initial-branch=main");
    gitAt(otherRepo, "add", "--all");
    gitAt(otherRepo, "commit", "-m", "別のリポジトリの資料");
    const otherRoot = await realpath(otherRepo);
    const destination = path.join(otherRoot, otherFile);
    const link = (absolute) => absolute.split(path.sep).map(encodeURIComponent).join("/");
    if (process.platform !== "win32") {
      const decoy = path.join(repo, destination.slice(path.parse(destination).root.length));
      await mkdir(path.dirname(decoy), { recursive: true });
      await writeFile(decoy, "# ルート相対の同名ファイル\n");
    }
    await writeFile(path.join(repo, linkIndex), [
      "# 資料リンク",
      "[別リポジトリへ](" + link(destination) + "#移動先)",
      "[未登録の場所へ](" + link(path.join(await realpath(temp), "Unopened", "outside.md")) + ")",
      "[消失したファイルへ](" + link(path.join(otherRoot, "missing.md")) + ")",
      "[ルート相対の資料へ](/docs/notes.md)",
      "[関連する作業版へ](" + link(path.join(await realpath(linked), "linked.txt")) + ")",
    ].join("\n\n"));
  }
  const selections = [repo, null, path.join(temp, "Unavailable folder")];
  app = await startFileReader(0, {
    settingsFile: path.join(temp, "settings", "settings.json"),
    transport: {
      addresses: async () => ["93.184.216.34"],
      connect: async (url) => {
        requests.push(url.pathname);
        const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+pGVMAAAAASUVORK5CYII=", "base64");
        const [data, type] = url.pathname === "/photo.png" ? [png, "image/png"]
          : url.hostname === "public.api.bsky.app" ? ['{"did":"did:plc:vjug55kidv6sye7ykr5faxxn"}', "application/json"]
          : [url.pathname === "/plain" ? "<title>Plain</title>" :
            '<meta property="og:title" content="&lt;b&gt;Test&lt;/b&gt;"><meta property="og:site_name" content="Example">'
            + '<meta property="og:image" content="/photo.png">', "text/html"];
        return Object.assign(Readable.from([Buffer.from(data)]), { statusCode: 200, headers: { "content-type": type } });
      },
    },
    showLocation: async (location) => { revealed.push(location); },
    pickFolder: nativePicker ? undefined : async () => {
      assert(selections.length, "Unexpected folder picker request");
      return selections.shift();
    },
  });
  const profile = path.join(temp, "chrome");
  browser = spawn(executable, ["--headless=new", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--no-proxy-server", "--disable-search-engine-choice-screen", "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0", "--window-size=1280,820", "--user-data-dir=" + profile, "about:blank"],
  { stdio: "ignore", windowsHide: true });
  exited = new Promise((resolve) => {
    browser.once("exit", resolve);
    browser.once("error", resolve);
  });
  cdp = await connect(profile);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: app.origin });
  const j = JSON.stringify;
  const dom = (selector) => "document.querySelector(" + j(selector) + ")";
  const waitFor = (expression, message, timeout) => until(() => cdp.eval(expression), message, timeout);
  const click = async (selector) => {
    await waitFor("(() => { const node = " + dom(selector) + "; return node?.getClientRects().length > 0 && !node.disabled; })()", selector);
    await cdp.eval(dom(selector) + ".click()");
  };
  const shown = (text) => dom("#reader-viewport") + "?.innerText.includes(" + j(text) + ")";
  const content = (text) => dom(".cm-content") + "?.innerText.includes(" + j(text) + ")";
  const treeFile = (name) => '[data-file="' + name + '"]';
  const folderRow = '[data-directory="docs"] > summary';
  const archiveRow = '[data-directory="docs/archive"] > summary';
  const readmeTab = '.tab[data-path="README.md"]';
  const screenshot = async (name) => {
    if (!name) return;
    await cdp.eval("document.fonts.ready.then(() => true)");
    const image = await cdp.send("Page.captureScreenshot", { format: "png" });
    await writeFile(name, Buffer.from(image.data, "base64"));
  };
  const userClick = async (selector, mouseButton = "left", clicks = 1) => {
    const { x, y } = await cdp.eval("(() => { const node = " + dom(selector) + "; const b = node.getBoundingClientRect(); "
      + "const clip = node.closest('#file-tree')?.getBoundingClientRect(); "
      + "return {x:(Math.max(b.left,clip?.left??0)+Math.min(b.right,clip?.right??innerWidth))/2,y:b.y+b.height/2}; })()");
    for (let count = 1; count <= clicks; count++) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: mouseButton, clickCount: count });
      }
    }
  };
  async function contextMenu(selector, thirdItem) {
    await userClick(selector, "right");
    await waitFor(dom("#reader-menu") + "?.hidden === false", "context menu for " + selector);
    const items = await cdp.eval("[...document.querySelectorAll('#reader-menu button')].map(b=>b.textContent)");
    assert.deepEqual(items, ["絶対パスをコピー", "相対パスをコピー", thirdItem, "保存場所を表示"]);
  }
  const menuAction = (label) => cdp.eval("[...document.querySelectorAll('#reader-menu button')].find(b=>b.textContent===" + j(label) + ").click()");
  const menuThird = { file: "新しいタブで開く", directory: "新規ファイルを作成" };
  async function openDelivery() {
    const known = new Set((await browserTargets(profile)).map(({ id }) => id));
    await cdp.send("Page.bringToFront");
    await userClick("#file-http");
    const tab = await connect(profile, (page) => !known.has(page.id) && page.url.startsWith("http://127.0.0.1:")
      && new URL(page.url).origin !== app.origin);
    await tab.send("Page.enable");
    return tab;
  }
  async function assertHtmlRuns(tab, label) {
    await until(async () => {
      const { frameTree } = await tab.send("Page.getFrameTree");
      const preview = frameTree.childFrames?.find(({ frame }) => frame.url.endsWith("/preview.html"));
      if (!preview || new URL(preview.frame.url).origin === new URL(frameTree.frame.url).origin) return false;
      const { executionContextId } = await tab.send("Page.createIsolatedWorld", {
        frameId: preview.frame.id, worldName: "file-reader-acceptance",
      });
      return (await tab.eval(dom("#preview-result") + "?.textContent", executionContextId)) === "ローカル資材を読み込みました";
    }, label);
  }

  await waitFor(dom(".open-folder-empty") + " !== null", "initialized Reader");
  assert(await cdp.eval("!document.querySelector('#folder-form, #folder-path')"));
  await click("#repo-picker > summary");
  if (nativePicker) console.log("NATIVE PICKER: choose the synthetic Git folder " + repoRoot);
  await click("#open-folder");
  const opened = await waitFor(dom(".document h1") + "?.textContent === '設計メモ' || "
    + dom("#feedback:not([hidden])") + "?.textContent", "Markdown from the selected folder", pickerTimeout);
  assert.equal(opened, true, typeof opened === "string" ? opened : "");
  await waitFor(dom(treeFile("README.md")) + " !== null", "selected folder is visible in the tree");
  if (nativePicker) console.log("PASS: native folder selection and Git tree");
  await waitFor(dom('nav[aria-label="目次"]') + "?.textContent.includes('確認事項')", "Markdown outline");
  await waitFor("(() => { const ids = ['worktree-toggle','reload-repo','reader-http','reader-new-file','reset-tree']; "
    + "const controls = ids.map(id => document.getElementById(id).getBoundingClientRect()); "
    + "return controls.every((r,i) => r.top === controls[0].top && (!i || r.left > controls[i-1].left)) "
    + "&& document.querySelector('.reader-shortcuts > button:last-of-type').id === 'reset-tree' "
    + "&& controls[0].top >= document.querySelector('#repo-picker').getBoundingClientRect().bottom; })()", "sidebar toolbar order and alignment");
  await waitFor("(() => { const ids=['show-editor','copy-file','file-http','outline-toggle']; "
    + "const b=ids.map(id=>document.getElementById(id).getBoundingClientRect()); "
    + "return b.every((r,i)=>Math.abs(r.top-b[0].top)<4&&(!i||r.x>b[i-1].x)) && "
    + "b[3].right > document.querySelector('.reader-toolbar').getBoundingClientRect().right-20 "
    + "&& !document.getElementById('reader-outline').hidden && document.getElementById('file-git-status').hidden; })()", "document toolbar and visible file information");
  await click(folderRow);
  await waitFor("(() => { const selectors=['[data-directory=docs] > summary .git-marker','[data-file=\"docs/notes.md\"] .git-marker','[data-file=\"added.txt\"] .git-marker']; "
    + "const marks=selectors.map(s=>document.querySelector(s)?.getBoundingClientRect()); const tree=document.querySelector('#file-tree').getBoundingClientRect(); "
    + "return marks.every(r=>r&&r.left===marks[0].left&&r.left>=tree.left&&r.right<tree.left+30); })()", "Git marks in a single left column");
  await userClick(readmeTab + " .tab-file", "left", 2);
  await waitFor(dom(readmeTab + ".fixed .tab-pin:not([hidden])") + " !== null", "double click pins the tab");
  await screenshot(process.env.FILE_READER_READER_SCREENSHOT);

  await click(archiveRow);
  await waitFor(dom(treeFile("docs/archive/" + longName)) + " !== null", "nested folder contents");
  await waitFor(dom("#file-tree") + ".scrollWidth > " + dom("#file-tree") + ".clientWidth + 80", "whole long label is horizontally scrollable");
  await cdp.eval("(() => {const t=" + dom("#file-tree") + ";t.scrollLeft=90;t.scrollTop=" + dom(treeFile("docs/archive/guide-10.md")) + ".offsetTop+2;})()");
  await waitFor("(() => {const tree=" + dom("#file-tree") + ";const layer=" + dom(".tree-pins") + "; "
    + "const paths=[...layer.querySelectorAll('.tree-entry')].map(n=>n.dataset.path); "
    + "return tree.scrollLeft>=80 && !layer.hidden && paths.join('/')==='docs/docs/archive' "
    + "&& Math.abs(layer.getBoundingClientRect().top-tree.getBoundingClientRect().top)<6;})()", "both ancestor directories follow the vertical scroll");
  if (process.env.FILE_READER_TREE_SCREENSHOT) {
    await cdp.eval(dom("#file-tree") + ".scrollLeft=0");
    await waitFor(dom(".tree-pins-track") + "?.style.getPropertyValue('--tree-scroll-left') === '0px'", "show the full pinned folder names");
  }
  await screenshot(process.env.FILE_READER_TREE_SCREENSHOT);
  await userClick('.tree-pins-track [data-path="docs/archive"]');
  await waitFor("Math.abs(" + dom("#file-tree") + ".scrollTop - " + dom(archiveRow) + ".offsetTop) <= 1", "pinned folder jumps to its tree row");
  await cdp.eval(`window.savedFetch = window.fetch.bind(window);
    window.treeRequests = 0;
    window.fetch = (url, options) => {
      if (new URL(url, location.origin).pathname === "/api/tree") window.treeRequests++;
      return window.savedFetch(url, options);
    };`);
  await click("#reset-tree");
  await waitFor("!document.querySelector('#file-tree details[open]')", "collapse the entire file tree");
  await waitFor(dom(".tree-pins") + "?.hidden && " + dom("#file-tree") + ".scrollLeft === 0", "collapse clears directory pins and horizontal scroll");
  assert.equal(await cdp.eval("window.treeRequests"), 0, "collapse leaves the folder listings in the browser");
  await cdp.eval("window.fetch = window.savedFetch");

  await click(folderRow);
  await click(archiveRow);
  const deepFile = "docs/archive/guide-44.md";
  const deepTab = '.tab[data-path="' + deepFile + '"]';
  await click(treeFile(deepFile));
  await waitFor(dom(deepTab + ".active") + " !== null", "open a nested document");
  await click("#reset-tree");
  await userClick(deepTab + " .tab-file", "left", 2);
  await waitFor(dom(deepTab + ".fixed") + " !== null", "double-click pins the nested document");
  await sleep(420);
  assert(await cdp.eval("!document.querySelector('#file-tree details[open]')"), "pinning leaves the tree folded");
  await userClick(deepTab + " .tab-file");
  await waitFor("(() => { const row = " + dom(treeFile(deepFile)) + "; const tree = " + dom("#file-tree") + "; "
    + "return document.activeElement === row && tree.scrollTop > 0 && row.getBoundingClientRect().bottom <= tree.getBoundingClientRect().bottom; })()",
  "selecting a tab expands its ancestors and reveals its row");
  await click(deepTab + " .tab-close");
  await click("#reset-tree");
  await writeFile(path.join(repo, "reloaded.txt"), "repo reload fixture\n");
  await click("#reload-repo");
  await waitFor(dom(treeFile("reloaded.txt")) + " !== null && " + shown("設計メモ"), "repo reload and current document");
  await click("#outline-toggle");
  await waitFor(dom("#reader-outline") + "?.hidden", "close file information");
  await click("#outline-toggle");
  await waitFor(dom("#reader-outline") + "?.hidden === false", "open file information");

  await cdp.eval("Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:async text=>{window.capturedCopy=text}}})");
  await contextMenu(folderRow, menuThird.directory);
  await menuAction("絶対パスをコピー");
  await waitFor("window.capturedCopy === " + j(path.join(repoRoot, "docs")), "copy the directory's native absolute path");
  await contextMenu(folderRow, menuThird.directory);
  await menuAction("保存場所を表示");
  await until(() => revealed.at(-1) === path.join(repoRoot, "docs"), "reveal the selected directory");
  await contextMenu(treeFile("added.txt"), menuThird.file);
  if (process.env.FILE_READER_MENU_SCREENSHOT) await waitFor(dom("#feedback") + "?.hidden", "clear earlier clipboard feedback");
  await screenshot(process.env.FILE_READER_MENU_SCREENSHOT);
  await menuAction("相対パスをコピー");
  await waitFor("window.capturedCopy === 'added.txt'", "copy the file's relative path");
  await click(treeFile("added.txt"));
  await waitFor(dom('.tab.active[data-path="added.txt"]') + " !== null", "open a preview tab");
  await click(treeFile("figure.svg"));
  await waitFor(dom('.tab.active[data-path="figure.svg"]') + " && !" + dom('.tab[data-path="added.txt"]')
    + " && " + dom(readmeTab + ".fixed"), "following a file reuses the preview and retains the pinned tab");
  await userClick(readmeTab + " .tab-file", "left", 2);
  await waitFor(dom(readmeTab + ".active:not(.fixed)") + " !== null", "double click an inactive tab activates it and releases its pin");
  await userClick(readmeTab + " .tab-file", "left", 2);
  await waitFor(dom(readmeTab + ".fixed") + " !== null", "pin the tab again");
  await contextMenu(readmeTab + " .tab-file", menuThird.file);
  await menuAction("保存場所を表示");
  await until(() => revealed.at(-1) === path.join(repoRoot, "README.md"), "reveal the saved file from its tab");
  await contextMenu(readmeTab + " .tab-file", menuThird.file);
  await menuAction("新しいタブで開く");
  await waitFor("document.querySelectorAll(" + j(readmeTab + ".fixed") + ").length === 2", "open a separate fixed tab from its menu");
  await click(readmeTab + ".active .tab-close");
  await click(treeFile("README.md"));
  await click("#copy-file");
  await waitFor("window.capturedCopy === " + j(original), "copy the entire file");
  await waitFor(dom("#copy-file use") + "?.getAttribute('href') === '#icon-check'", "copy completion icon");
  await cdp.eval("delete navigator.clipboard; delete window.capturedCopy;");

  const markdownDelivery = await openDelivery();
  try {
    await until(() => markdownDelivery.eval("document.querySelector('.document h1')?.textContent === '設計メモ' "
      + "&& document.querySelector('.document-image img')?.naturalWidth === 16 && window.opener === null"), "Markdown and its image in the delivery tab");
  } finally {
    markdownDelivery.socket.close();
    await cdp.send("Page.bringToFront");
  }
  await click("#reader-http");
  await waitFor(dom("#delivery-dialog") + "?.open && " + dom(".delivery-row") + "?.textContent.includes('README.md')", "manage the live delivery");
  await waitFor(dom(".delivery-open") + "?.target === '_blank'", "reopen link in the delivery manager");
  await click(".delivery-actions button");
  await waitFor(dom("#delivery-list") + "?.hidden", "stop the delivery");
  await click("#delivery-close");

  await click(treeFile("media.md"));
  await waitFor(shown("External media"), "external media fixture");
  const suppressed = "!document.querySelector('.document-embed,.document-link-preview,.document iframe,.document-image img')";
  assert(await cdp.eval(suppressed));
  assert.deepEqual(requests, []);
  const previews = async (on) => {
    await click("#settings-toggle");
    await waitFor("!document.querySelector('#settings').hidden", "preview settings");
    assert.equal(await cdp.eval(dom("#settings-external") + ".checked"), !on);
    await click("#settings-external");
    await click("#settings-apply");
    await waitFor(dom("#settings-status") + "?.textContent === '適用済み'", "apply external previews");
    await click("#settings-back");
  };
  await previews(true);
  const cardsReady = "document.querySelector('.document-link-preview img')?.naturalWidth === 1"
    + " && document.querySelector('.document-image img')?.naturalWidth === 1";
  await waitFor(cardsReady, "preview card, thumbnail and external image");
  assert.equal(await cdp.eval(dom(".document-link-title") + ".textContent"), "<b>Test</b>");
  assert.equal(await cdp.eval(dom(".document-link-site") + ".textContent"), "Example · sample.example.org");
  assert(await cdp.eval(dom('a[href$="/plain"]') + ".textContent === 'No metadata'"));
  assert.equal(await cdp.eval("document.querySelectorAll('.document-post').length"), 2);
  assert.equal(requests.filter((p) => ["/inline", "/code", "/fenced", "/lazy"].includes(p)).length, 0);
  const player = ".document-video iframe";
  await cdp.eval(dom(".document-video") + ".scrollIntoView({block:'center'})");
  await waitFor(dom(player) + "?.src.includes('start=42')", "safe YouTube embed");
  assert(await cdp.eval(dom(player) + ".allowFullscreen && !" + dom(player) + ".hasAttribute('onload') && !window.injection"
    + " && !" + dom(player) + ".src.includes('autoplay') && " + dom(player) + ".referrerPolicy==='strict-origin-when-cross-origin'"));
  await cdp.eval("document.querySelectorAll('.document-post')[1].scrollIntoView({block:'center'})");
  await waitFor(dom('iframe[src^="https://embed.bsky.app/embed/did:plc:"]') + " !== null", "Bluesky post frame");
  await waitFor(dom('iframe[src^="https://platform.twitter.com/embed/"]') + "?.src.includes('dnt=true')", "quoted X frame");
  assert.equal(await cdp.eval("document.querySelectorAll('.document iframe').length"), 3);
  assert(!requests.includes("/lazy"));
  await cdp.eval(dom('a[href$="/lazy"]') + ".scrollIntoView()");
  await until(() => requests.includes("/lazy"), "offscreen links wait until visible");
  await click("#show-source");
  await waitFor(shown("autoplay=1") + " && " + suppressed, "source did not alter the iframe");
  await click("#show-editor");
  await waitFor(content("External media") + " && " + suppressed, "editor is plain Markdown");
  await click("#show-rendered");
  await waitFor(cardsReady, "return to rendered");
  const externalTab = await openDelivery();
  try {
    await until(() => externalTab.eval(cardsReady), "same cards in HTTP Delivery");
    await externalTab.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 780, deviceScaleFactor: 1, mobile: false });
    await externalTab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    assert(await externalTab.eval("matchMedia('(prefers-color-scheme: dark)').matches"
      + " && getComputedStyle(document.documentElement).backgroundColor === 'rgb(25, 27, 35)'"
      + " && document.documentElement.scrollWidth <= innerWidth"
      + " && [...document.querySelectorAll('.document-embed')].every(node => node.scrollWidth <= node.clientWidth)"));
    await externalTab.send("Emulation.clearDeviceMetricsOverride");
    await externalTab.send("Emulation.setEmulatedMedia", { features: [] });
    await externalTab.eval(dom(".document-video") + ".scrollIntoView({block:'center'})");
    await until(() => externalTab.eval(dom(player) + "?.allowFullscreen"), "YouTube in HTTP Delivery");
    await cdp.send("Page.bringToFront");
    await previews(false);
    await waitFor(suppressed, "disabling returns to links");
    await until(() => externalTab.eval(suppressed), "disable in the existing Delivery tab");
    await previews(true);
    await externalTab.send("Page.bringToFront");
    await until(() => externalTab.eval(dom(".document-video") + " !== null"), "reenable preview in existing Delivery");
    await externalTab.eval(dom(".document-video") + ".scrollIntoView({block:'center'})");
    await until(() => externalTab.eval(dom(player) + "?.allowFullscreen"), "reenable with a visible player");
    await cdp.send("Page.bringToFront");
    await click("#reader-http");
    await click(".delivery-actions button");
    await until(() => externalTab.eval(suppressed), "Delivery stop removes embeds");
    await click("#delivery-close");
    await previews(false);
  } finally { externalTab.socket.close(); }
  assert.equal(await readFile(path.join(repo, "media.md"), "utf8"), example);
  await click(treeFile("README.md"));
  await waitFor(shown("設計メモ"), "return to local document");
  console.log("PASS: external previews, lazy loading, sanitized embeds, original text and live revocation (simulated, offline Chrome)");

  await click("#settings-toggle");
  await waitFor(dom("#settings") + "?.hidden === false", "the settings page");
  await cdp.eval(dom("#settings-text-size") + ".value='larger'; " + dom("#settings-tree-filter") + ".value='changed'; "
    + dom("#settings-frontmatter") + ".checked=true; " + dom("#settings-outline") + ".checked=false;");
  await click("#settings-apply");
  await waitFor(dom("#settings-status") + "?.textContent === '適用済み'", "persist settings");
  if (process.env.FILE_READER_SETTINGS_SCREENSHOT) await waitFor(dom("#feedback") + "?.hidden", "dismiss copy feedback for the screenshot");
  await screenshot(process.env.FILE_READER_SETTINGS_SCREENSHOT);
  await click("#settings-back");
  await waitFor("document.documentElement.dataset.textSize === 'larger' && getComputedStyle(document.documentElement).fontSize === '20px'"
    + " && document.querySelector('#reader-outline').hidden && !!document.querySelector('.document-frontmatter') "
    + "&& !document.querySelector('[data-file=\"sample.pdf\"]')", "apply settings to tree, font, metadata and outline");

  await click("#settings-toggle");
  await waitFor(dom("#settings-tree-filter") + "?.value === 'changed'", "previously applied settings");
  await cdp.eval(dom("#settings-text-size") + ".value='standard'; " + dom("#settings-tree-filter") + ".value='all'; "
    + dom("#settings-format") + ".value='source'; " + dom("#settings-show-ignored") + ".checked=true; " + dom("#settings-outline") + ".checked=true;");
  await click("#settings-apply");
  await waitFor(dom("#settings-status") + "?.textContent === '適用済み'", "apply the new defaults");
  await click("#settings-back");
  await waitFor(dom(treeFile("hidden.txt")) + "?.dataset.ignored === 'true'", "Git ignored setting in the tree");
  await click(folderRow);
  await click(treeFile("docs/notes.md"));
  await waitFor(shown("# 深い場所の変更") + " && " + dom("#show-source") + "?.getAttribute('aria-pressed') === 'true'", "configured default Source");
  await click("#settings-toggle");
  await cdp.eval(dom("#settings-format") + ".value='rendered';");
  await click("#settings-apply");
  await waitFor(dom("#settings-status") + "?.textContent === '適用済み'", "restore default Rendered");
  await click("#settings-back");
  await click(treeFile("README.md"));

  await click("#show-source");
  await waitFor(shown("## 確認事項"), "Markdown source");
  await click("#show-editor");
  await waitFor(content("設計メモ"), "CodeMirror editor");
  await screenshot(process.env.FILE_READER_SCREENSHOT);
  await cdp.eval(dom(".cm-content") + ".focus(); document.execCommand('selectAll')");
  await cdp.send("Input.insertText", { text: "# 更新した設計メモ\n\n直接保存した本文。\n" });
  await waitFor(content("直接保存した本文。"), "the draft");
  await click("#repo-picker > summary");
  if (nativePicker) console.log("NATIVE PICKER: cancel the next dialog to test the unsaved draft");
  await click("#open-folder");
  await waitFor("!" + dom("#open-folder") + ".disabled", "folder picker cancellation", pickerTimeout);
  await waitFor(content("直接保存した本文。") + " && " + dom('.tab.active[data-path="README.md"][data-unsaved="true"]')
    + " && " + dom(treeFile("README.md")), "cancellation keeps the folder, Editor and unsaved draft");
  if (nativePicker) console.log("PASS: native cancellation retained the unsaved Editor draft");
  else {
    await click("#repo-picker > summary");
    await click("#open-folder");
    await waitFor(dom("#feedback:not([hidden])") + "?.textContent.includes('見つかりません')", "show the reason when the selected folder cannot be registered");
    await waitFor(content("直接保存した本文。"), "registration failure keeps the draft");
  }
  await click("#settings-toggle");
  await click("#settings-back");
  await waitFor(content("直接保存した本文。"), "keep the draft through the settings page");
  await click("#reset-tree");
  await waitFor("!document.querySelector('#file-tree details[open]') && " + content("直接保存した本文。"), "collapse while preserving the draft");
  const modifier = process.platform === "darwin" ? 4 : 2;
  for (const type of ["keyDown", "keyUp"]) {
    await cdp.send("Input.dispatchKeyEvent", { type, key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: modifier });
  }
  await until(async () => (await readFile(readme, "utf8")).includes("直接保存した本文。"), "keyboard save");
  await waitFor("!document.querySelector('.tab.active[data-unsaved=true]')", "saved indicator");
  await click("#show-source");
  await waitFor(dom(".source-diff-marker") + " !== null", "working diff markers");

  await click("#show-editor");
  await cdp.eval(dom(".cm-content") + ".focus(); document.execCommand('selectAll')");
  await cdp.send("Input.insertText", { text: "# 残す下書き\n" });
  await writeFile(readme, "# 外部で更新した内容\n");
  await click(".reader-editor-actions .primary");
  await waitFor(dom(".editor-message") + "?.innerText.includes('変わりました')", "external change rejection");
  assert.match(await readFile(readme, "utf8"), /外部で更新/);
  await cdp.eval("[...document.querySelectorAll('button')].find(b => b.textContent === '最新版と比較').click()");
  await waitFor(dom(".reader-merge-dialog[open]") + "?.textContent.includes('外部で更新')", "compare view");
  await waitFor(dom(".reader-merge-dialog[open]") + "?.textContent.includes('残す下書き')", "the preserved draft");
  await cdp.eval("[...document.querySelectorAll('.reader-merge-dialog button')].find(b => b.textContent === '編集に戻る').click()");
  await click("#file-git-status");
  await waitFor(shown("ファイルの Git 差分") + " && " + shown("+# 外部で更新した内容"), "file toolbar shows the saved change against HEAD");
  await click(".git-view .reader-commit-heading button");
  await waitFor(content("残す下書き"), "returning from file diff restores the Editor draft");

  await contextMenu(folderRow, menuThird.directory);
  await menuAction("新規ファイルを作成");
  await waitFor("document.querySelector('.reader-name-dialog button[type=submit]')?.disabled === false || !!document.querySelector('.reader-name-dialog input[name=filename]')", "new file dialog");
  await waitFor(dom('.reader-name-dialog select[name="destination"]') + "?.value === 'docs'", "contextual creation chooses the directory");
  await cdp.eval("const nameField = document.querySelector('input[name=filename]'); nameField.value = 'new.md'; nameField.dispatchEvent(new Event('input', {bubbles:true}))");
  await waitFor("document.querySelector('.reader-name-dialog button[type=submit]')?.disabled === false", "a destination for the new file");
  await click(".reader-name-dialog button[type=submit]");
  await waitFor("!document.querySelector('.reader-name-dialog[open]')", "accepted destination");
  await waitFor(dom(".reader-editor-controls .editor-location") + "?.innerText.endsWith('/ docs/new.md')", "the new draft");
  await cdp.send("Input.insertText", { text: "# 新しいファイル\n" });
  await waitFor(content("新しいファイル"), "new file text");
  await click(".reader-editor-actions .primary");
  await until(async () => (await readFile(path.join(repo, "docs", "new.md"), "utf8")).includes("新しいファイル"), "new file in the selected directory");

  await click(treeFile("preview.html"));
  await waitFor(dom("#reader-run-controls") + "?.hidden === false", "HTML Run");
  const htmlDelivery = await openDelivery();
  try { await assertHtmlRuns(htmlDelivery, "saved HTML running in a sandbox in its delivery tab"); }
  finally {
    htmlDelivery.socket.close();
    await cdp.send("Page.bringToFront");
  }
  await click("#reader-http");
  await waitFor(dom("#delivery-dialog") + "?.open && " + dom(".delivery-row") + "?.textContent.includes('preview.html')", "manage the HTML delivery");
  await click("#delivery-stop-all");
  await waitFor(dom("#delivery-list") + "?.hidden", "stop all deliveries");
  await click("#delivery-close");
  await click("#run-html");
  await assertHtmlRuns(cdp, "saved HTML running from its isolated origin");
  await click("#show-source");
  await waitFor("!document.querySelector('iframe[title=\"HTML プレビュー\"]')", "stop HTML when leaving Rendered");

  await click(treeFile("figure.svg"));
  await waitFor(dom(".media-preview img") + "?.naturalWidth === 16", "image preview");
  await click(treeFile("sample.pdf"));
  await waitFor(dom("iframe.pdf-preview") + "?.src.includes('/api/media?')", "PDF viewer");
  await click(treeFile("sample.wav"));
  await waitFor(dom(".media-preview audio") + "?.duration === 0.25", "audio metadata and player");
  await click(treeFile("sample.webm"));
  await waitFor(dom(".media-preview video") + "?.videoWidth === 16", "video metadata and player");

  await click("#reader-show-history");
  await waitFor(dom(".reader-history-item") + "?.textContent.includes('ブラウザー受入用の資料')", "Git history");
  await click(".reader-history-item");
  await waitFor(dom(".reader-commit-file") + " !== null", "commit file list");
  await cdp.eval("[...document.querySelectorAll('.reader-commit-file')].find(b => b.textContent.includes('README.md')).click()");
  await waitFor(shown("+ #") + " || " + shown("設計メモ"), "commit patch");

  await click("#worktree-toggle");
  await waitFor(dom("#worktree-options") + "?.hidden === false", "worktree menu");
  await cdp.eval("[...document.querySelectorAll('#worktree-options button')].find(b => b.textContent === 'browser-check').click()");
  await click("#reader-show-files");
  await waitFor(dom(treeFile("linked.txt")) + " !== null", "linked worktree");
  await click(treeFile("linked.txt"));
  await waitFor(shown("linked worktree source"), "linked worktree file");
  await click("#show-editor");
  await waitFor(content("linked worktree source"), "open the worktree file in Editor");
  await cdp.eval(dom(".cm-content") + ".focus(); document.execCommand('selectAll')");
  await cdp.send("Input.insertText", { text: "worktree save fixture\n" });
  await waitFor(content("worktree save fixture"), "worktree draft");
  await cdp.eval("window.worktreeRowBeforeSave = " + dom(treeFile("linked.txt")));
  await click(".reader-editor-actions .primary");
  await until(async () => (await readFile(path.join(linked, "linked.txt"), "utf8")).includes("worktree save fixture"), "save in the selected worktree");
  await waitFor(dom(treeFile("linked.txt")) + " !== window.worktreeRowBeforeSave", "tree refreshed after saving the worktree file");
  await assert.rejects(access(path.join(repo, "linked.txt")), { code: "ENOENT" });
  if (nativePicker) console.log("PASS: worktree switch, Editor and save after native folder selection");

  if (!nativePicker) {
    const selectFolder = async (label) => {
      await click("#repo-picker > summary");
      await cdp.eval("[...document.querySelectorAll('#repo-options button')].find(b => b.textContent === " + j(label) + ").click()");
      await waitFor(dom("#repo-label") + "?.textContent === " + j(label), "select " + label);
    };
    const followLink = async (label) => {
      const control = "[...document.querySelectorAll('.document .inline-file-link')].find(b => b.textContent === " + j(label) + ")";
      await waitFor("Boolean(" + control + ")", "link " + label);
      await cdp.eval(control + ".click()");
    };
    const writeDraft = async (text) => {
      await click("#show-editor");
      await waitFor(dom(".cm-content") + " !== null", "open Editor");
      await cdp.eval(dom(".cm-content") + ".focus(); document.execCommand('selectAll')");
      await cdp.send("Input.insertText", { text });
      await waitFor(content(text.trim()), "edit " + text.trim());
    };

    await click("#worktree-toggle");
    await cdp.eval("[...document.querySelectorAll('#worktree-options button')].find(b => b.textContent === 'main').click()");
    await click(treeFile(linkIndex));
    await writeDraft("元の下書き\n");
    await click("#show-rendered");
    await followLink("未登録の場所へ");
    await waitFor(dom("#feedback:not([hidden])") + "?.textContent.includes('フォルダーを開く…') && " + shown("資料リンク"), "an unopened folder leaves the source visible");
    await followLink("ルート相対の資料へ");
    await waitFor(shown("深い場所の変更"), "root-relative link falls back to the current checkout");
    await click('.tab[data-path="' + linkIndex + '"] .tab-file');

    selections.push(otherRepo);
    await click("#repo-picker > summary");
    await click("#open-folder");
    await waitFor(dom("#repo-label") + "?.textContent === 'Reference Repository'", "open the other repository with the folder picker");
    await click('[data-directory="notes"] > summary');
    await click(treeFile(otherFile));
    await writeDraft("リンク先の下書き\n");
    await selectFolder("Documents");
    await waitFor(shown("資料リンク"), "return to the source checkout");
    await followLink("消失したファイルへ");
    await waitFor(dom("#feedback:not([hidden])") + "?.textContent.includes('リンク先を開けません') && " + shown("資料リンク"),
      "a missing target leaves the source and checkout visible");

    await cdp.eval(`window.fetch = async (resource, options) => {
      const url = new URL(resource, location.origin);
      const response = await window.savedFetch(resource, options);
      if (url.pathname === "/api/file" && url.searchParams.get("path") === ${j(otherFile)}) {
        await new Promise(resolve => { window.releaseFileReaderResponse = resolve; });
      }
      return response;
    };`);
    await followLink("別リポジトリへ");
    await waitFor("typeof window.releaseFileReaderResponse === 'function' && " + shown("資料リンク"), "wait for the linked file before switching");
    await followLink("ルート相対の資料へ");
    await waitFor(shown("深い場所の変更"), "newer navigation wins");
    await cdp.eval("window.fetch = window.savedFetch; window.releaseFileReaderResponse()");
    await click('.tab[data-path="' + linkIndex + '"] .tab-file');
    await followLink("別リポジトリへ");
    await waitFor(dom("#repo-label") + "?.textContent === 'Reference Repository' && " + shown("参照資料"), "absolute link opens the registered repository before any root-relative match");
    await waitFor("(() => { const target = document.querySelector('.document h2'); const view = document.querySelector('#reader-viewport'); "
      + "return target?.textContent === '移動先' && view.scrollTop > 0 && target.getBoundingClientRect().top >= view.getBoundingClientRect().top - 2 "
      + "&& target.getBoundingClientRect().top < view.getBoundingClientRect().top + 80; })()", "navigate to the heading in the other repository");
    await click("#show-editor");
    await waitFor(content("リンク先の下書き"), "linked repository draft survived");
    await selectFolder("Documents");
    await click("#show-editor");
    await waitFor(content("元の下書き"), "source draft survived navigation");
    await click("#show-rendered");
    await followLink("関連する作業版へ");
    await waitFor(shown("worktree save fixture") + " && " + dom("#worktree-toggle") + "?.title.includes('browser-check') && "
      + dom(treeFile("linked.txt")) + "?.getAttribute('aria-current') === 'true'", "absolute link opens an authorized worktree and loads its tree");
    console.log("PASS: Chromium absolute links, registered repositories, root-relative fallback, heading navigation and preserved drafts");
  }
  assert.deepEqual(cdp.exceptions, [], "uncaught browser exceptions");
  console.log("PASS: Chromium toolbars, left Git marks, horizontal scroll, pinned directories and tabs, context menus, reveal, collapse, copy, HTTP Delivery, settings, keyboard save, conflict comparison, contextual creation, HTML Run, media, history and linked worktree");
} catch (error) {
  const view = await cdp?.eval("({title: document.title, folderPickerBusy: document.querySelector('#open-folder')?.disabled, " +
    "settings: document.documentElement.dataset.textSize, rootFontSize: getComputedStyle(document.documentElement).fontSize, " +
    "outlineHidden: document.querySelector('#reader-outline')?.hidden, " +
    "newFile: document.querySelector('.reader-name-dialog[open]')?.innerText, feedback: document.querySelector('#feedback')?.textContent, " +
    "viewport: document.querySelector('#reader-viewport')?.innerText.slice(0, 200)})").catch(() => undefined);
  if (view) console.error("Browser view:", view);
  if (cdp?.exceptions.length) console.error("Browser exceptions:", cdp.exceptions);
  throw error;
} finally {
  cdp?.socket.close();
  if (browser && browser.exitCode === null) browser.kill();
  if (exited) await Promise.race([exited, sleep(3000)]);
  await app?.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
