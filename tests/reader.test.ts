import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startFileReader } from "../server/app.js";
import { HttpError } from "../server/errors.js";
import { normalizeAbsoluteLink, samePathAndHandleIdentity } from "../server/pathGuard.js";
import { fileManagerCommand } from "../server/reveal.js";

type ObjectBody = Record<string, unknown>;
type Address = { repo: string; checkout: string; path?: string };

let scratch: string, plain: string, repository: string, alternate: string, outside: string, settingsFile: string;
let app: Awaited<ReturnType<typeof startFileReader>>;
let cookie: string;
let current: Address, gitCurrent: Address;
const revealed: string[] = [];
const pickerResults: (() => Promise<string | null>)[] = [];
let pickerCalls = 0;

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
}
function binary(text: string) { return Buffer.from(text).toString("base64"); }

function url(route: string, values: Record<string, string | number | undefined> = {}, origin = app.origin) {
  const result = new URL(route, origin);
  for (const [key, value] of Object.entries(values)) if (value !== undefined) result.searchParams.set(key, String(value));
  return result;
}
function request(route: string | URL, data?: ObjectBody, extra: Record<string, string> = {}) {
  return fetch(new URL(route, app.origin), data
    ? { method: "POST", headers: { Cookie: cookie, Origin: app.origin, "Content-Type": "application/json",
      "X-File-Reader-Request": "1", ...extra }, body: JSON.stringify(data) }
    : { headers: { Cookie: cookie, ...extra } });
}
async function query<T>(route: string, values?: Record<string, string | number | undefined>): Promise<T> {
  const response = await request(url(route, values));
  const result: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result as T;
}
async function post<T>(route: string, values: ObjectBody): Promise<T> {
  const response = await request(route, values);
  const result: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result as T;
}
async function openFolder(folder: string) {
  pickerResults.push(async () => folder);
  const { folder: entry } = await post<{ folder: { id: string; initial: string } }>("/api/folders", {});
  return { repo: entry.id, checkout: entry.initial };
}
async function requires(response: Response, status: number, code?: string) {
  const result = await response.json() as { error: { code: string; message: string } };
  assert.equal(response.status, status, JSON.stringify(result));
  if (code) assert.equal(result.error.code, code);
}

before(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "file-reader-"));
  plain = path.join(scratch, "Local Documents");
  repository = path.join(scratch, "Git Documents");
  alternate = path.join(scratch, "Linked Branch");
  outside = path.join(scratch, "Outside");
  for (const directory of [plain, repository, outside]) await mkdir(directory);
  await mkdir(path.join(plain, "pages"));
  await writeFile(path.join(plain, "README.md"), "# 手元の資料\n\n![図](figure.svg)\n");
  await writeFile(path.join(plain, "figure.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="24" height="24"/></svg>');
  await writeFile(path.join(plain, "sample.pdf"), "%PDF-1.4\n%%EOF\n");
  await writeFile(path.join(plain, "pages", "preview.html"), '<script src="/fixture.js"></script><p>Saved HTML</p>');
  await writeFile(path.join(plain, "fixture.js"), 'document.body.dataset.ready = "true";');
  await writeFile(path.join(outside, "private.txt"), "outside fixture");
  await symlink(outside, path.join(plain, "outside-link"), process.platform === "win32" ? "junction" : "dir");

  git(repository, "init", "--initial-branch=main");
  await writeFile(path.join(repository, "README.md"), "# Git 資料\n");
  await writeFile(path.join(repository, "obsolete.txt"), "deleted reference\n");
  await writeFile(path.join(repository, ".gitignore"), "omitted*/\n");
  await writeFile(path.join(repository, ".env"), "TOKEN=fixture_secret\n");
  git(repository, "add", "--all");
  git(repository, "commit", "-m", "最初の資料");
  await writeFile(path.join(repository, "README.md"), "# Git 資料\n\n新しい段落。\n");
  git(repository, "add", "README.md");
  git(repository, "commit", "-m", "説明を追加");
  git(repository, "worktree", "add", "-b", "reader-check", alternate);
  await writeFile(path.join(repository, "README.md"), "# Git 資料\n\n作業中の段落。\n");
  await rm(path.join(repository, "obsolete.txt"));
  await mkdir(path.join(repository, "omitted-entry"));
  await writeFile(path.join(repository, "omitted-entry", "ignore.txt"), "ignore");
  await writeFile(path.join(alternate, "linked-only.txt"), "linked branch");

  settingsFile = path.join(scratch, "settings", "settings.json");
  app = await startFileReader(0, {
    settingsFile,
    showLocation: async (location) => { revealed.push(location); },
    pickFolder: async () => {
      pickerCalls++;
      const next = pickerResults.shift();
      assert(next, "Unexpected request to open the OS folder picker");
      return next();
    },
  });
  const page = await fetch(app.origin);
  assert.equal(page.status, 200);
  cookie = page.headers.get("set-cookie")!.split(";")[0];
  assert.match(await page.text(), /File Reader/);
  current = await openFolder(plain);
  gitCurrent = await openFolder(repository);
});

after(async () => {
  await app?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test("loopback session, origin and folder path boundaries", async () => {
  assert.match(app.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await requires(await fetch(app.origin + "/api/folders"), 401, "reader_session");
  const calls = pickerCalls;
  await requires(await request("/api/folders", {}, { Cookie: "" }), 401, "reader_session");
  await requires(await request("/api/folders", {}, { Origin: "https://unrelated.example" }), 403, "reader_origin");
  await requires(await request("/api/folders", {}, { "X-File-Reader-Request": "0" }), 403, "reader_origin");
  await requires(await request("/api/folders", { path: plain }), 400, "reader_folder_picker_request");
  await requires(await request("/api/folders", { folder: plain }), 400, "reader_folder_picker_request");
  assert.equal(pickerCalls, calls);
  const files = await query<{ entries: { name: string }[] }>("/api/tree", current);
  assert(!files.entries.some(({ name }) => name === "outside-link"));
  await requires(await request(url("/api/file", { ...current, path: "../Outside/private.txt" })), 400, "reader_path");
  await requires(await request(url("/api/file", { ...current, path: "outside-link/private.txt" })), 403, "reader_path");
  await requires(await request(url("/api/file", { ...gitCurrent, path: ".env" })), 403, "reader_path");
  assert.equal(await readFile(path.join(outside, "private.txt"), "utf8"), "outside fixture");
});

test("only the native picker can register a folder and cancellation keeps the registered folders", async () => {
  const original = await query<ObjectBody>("/api/folders");
  pickerResults.push(async () => null);
  assert.deepEqual(await post("/api/folders", {}), { folder: null });
  pickerResults.push(async () => "relative/path");
  await requires(await request("/api/folders", {}), 400, "reader_folder");
  pickerResults.push(async () => path.join(plain, "outside-link"));
  await requires(await request("/api/folders", {}), 403, "reader_path");
  pickerResults.push(async () => { throw new HttpError(503, "OS の選択ダイアログを起動できません。", "reader_folder_picker"); });
  await requires(await request("/api/folders", {}), 503, "reader_folder_picker");
  assert.deepEqual(await query("/api/folders"), original);
});

test("only one OS picker is open at a time", async () => {
  let reportStarted!: () => void;
  const started = new Promise<void>((resolve) => { reportStarted = resolve; });
  let cancel!: (folder: null) => void;
  const result = new Promise<string | null>((resolve) => { cancel = resolve; });
  pickerResults.push(async () => { reportStarted(); return result; });
  const first = post("/api/folders", {});
  await started;
  try {
    await requires(await request("/api/folders", {}), 409, "reader_folder_picker_busy");
  } finally { cancel(null); }
  assert.deepEqual(await first, { folder: null });
});

test("documents, PDF and byte ranges are served in the selected folder", async () => {
  const file = await query<{ kind: string; source: string; editable: boolean }>("/api/file", { ...current, path: "README.md" });
  assert.equal(file.kind, "markdown");
  assert.match(file.source, /手元の資料/);
  assert.equal(file.editable, true);
  const pdf = await request(url("/api/media", { ...current, path: "sample.pdf" }), undefined, { Range: "bytes=0-4" });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(await pdf.text(), "%PDF-");
  const image = await request(url("/api/media", { ...current, path: "figure.svg" }));
  assert.equal(image.headers.get("content-type"), "image/svg+xml");
  assert.match(await image.text(), /^<svg /);
  const bad = await request(url("/api/media", { ...current, path: "sample.pdf" }), undefined, { Range: "bytes=999-" });
  assert.equal(bad.status, 416);
  await requires(await request(url("/api/media", { ...current, path: "pages/preview.html" })), 415, "reader_media");
});

test("file manager reveal uses the selected checkout and verifies the target before launch", async () => {
  const requestBody = { ...current, path: "pages/preview.html", kind: "file" };
  await requires(await request("/api/reveal", requestBody, { Origin: "https://unrelated.example" }), 403, "reader_origin");
  await requires(await request("/api/reveal", { ...requestBody, path: "../Outside/private.txt" }), 400, "reader_path");
  await requires(await request("/api/reveal", { ...requestBody, path: "outside-link/private.txt" }), 403, "reader_path");
  await requires(await request("/api/reveal", { ...requestBody, path: "pages" }), 409);
  await requires(await request("/api/reveal", { ...gitCurrent, path: "obsolete.txt", kind: "file" }), 404);
  assert.deepEqual(revealed, []);
  assert.deepEqual(await post("/api/reveal", requestBody), { status: "revealed" });
  await post("/api/reveal", { ...requestBody, path: "pages", kind: "directory" });
  assert.deepEqual(revealed, [await realpath(path.join(plain, "pages", "preview.html")), await realpath(path.join(plain, "pages"))]);
});

test("Finder and Explorer receive the absolute path as one selection argument", () => {
  const macFile = "/Users/Fixture/Local Files/réport, 1.md";
  assert.deepEqual(fileManagerCommand(macFile, "darwin"), {
    program: "/usr/bin/open", args: ["-R", "--", macFile], verbatim: false,
  });
  const windowsFile = "C:\\Local Files\\réport, 1.md";
  assert.deepEqual(fileManagerCommand(windowsFile, "win32", "C:\\Windows"), {
    program: "C:\\Windows\\explorer.exe", args: ['/select,"' + windowsFile + '"'], verbatim: true,
  });
});

test("absolute document links stay inside the opened roots and prefer the deepest registered folder", async () => {
  const name = "絶対パス #2.md";
  const notes = await realpath(path.join(plain, "pages"));
  const plainPath = await realpath(plain);
  const repoPath = await realpath(repository);
  const outsidePath = await realpath(outside);
  await writeFile(path.join(notes, name), "# 手元のリンク\n");
  const nested = await openFolder(notes);
  const calls = pickerCalls;
  const route = "/api/reader-link";
  const address = (absolute: string) => ({ ...gitCurrent, path: absolute });
  const send = (absolute: string) => post<{ target: Address | null }>(route, address(absolute));

  assert.deepEqual((await send(path.join(plainPath, "README.md"))).target, { ...current, path: "README.md" });
  assert.deepEqual((await send(path.join(notes, name))).target, { ...nested, path: name });
  assert.deepEqual((await post<{ target: Address }>(route, { ...current, path: path.join(repoPath, "README.md") })).target,
    { ...gitCurrent, path: "README.md" });
  assert.equal((await send(path.join(outsidePath, "private.txt"))).target, null);
  assert.equal((await send(path.join(repoPath + "-other", "README.md"))).target, null);
  await requires(await request(route, address(path.join(repoPath, ".env"))), 403, "reader_path");
  await requires(await request(route, address(path.join(plainPath, "outside-link", "private.txt"))), 403, "reader_path");
  await requires(await request(route, address(path.join(repoPath, "obsolete.txt"))), 404, "reader_not_found");
  await requires(await request(route, address(notes)), 404, "reader_not_found");
  await requires(await request(route, address(path.join(repoPath, "README.md")), { Origin: "https://example.invalid" }), 403, "reader_origin");
  assert.equal(pickerCalls, calls);
});

test("absolute link syntax supports home paths and local Windows drives", () => {
  assert.equal(normalizeAbsoluteLink("~/資料/guide.md", "darwin", "/Users/Fixture"), "/Users/Fixture/資料/guide.md");
  assert.equal(normalizeAbsoluteLink("D:/Notes/guide.md", "win32", "C:\\Users\\Fixture"), "D:\\Notes\\guide.md");
  assert.equal(normalizeAbsoluteLink("D:\\Notes\\guide.md", "win32", "C:\\Users\\Fixture"), "D:\\Notes\\guide.md");
  assert.equal(normalizeAbsoluteLink("~/Notes/guide.md", "win32", "C:\\Users\\Fixture"), "C:\\Users\\Fixture\\Notes\\guide.md");
  for (const invalid of ["C:relative.txt", "D:/Notes/../outside.md", "D:/Notes/NUL.txt", "D:/Notes/name. ", "D://",
    "\\\\server\\directory\\file.md", "\\\\?\\D:\\Notes\\guide.md", "file:///D:/Notes/guide.md"]) {
    assert.throws(() => normalizeAbsoluteLink(invalid, "win32", "C:\\Users\\Fixture"), { code: "reader_link_path" });
  }
  for (const invalid of ["//hostname/guide.md", "/Users/Fixture/../outside.md", "/Users/Fixture/./guide.md", "folder/guide.md"]) {
    assert.throws(() => normalizeAbsoluteLink(invalid, "darwin", "/Users/Fixture"), { code: "reader_link_path" });
  }
});

test("Git tree, working diff, deleted source, authorized worktree and commit history", async () => {
  const initial = await query<{ entries: { path: string; missing?: boolean }[]; changes: { path: string; kind: string }[] }>("/api/tree", gitCurrent);
  assert(initial.entries.some(({ path, missing }) => path === "obsolete.txt" && missing));
  assert(!initial.entries.some(({ path }) => path === "omitted-entry" || path === ".env" || path === ".git"));
  assert(initial.changes.some(({ path, kind }) => path === "README.md" && kind === "modified"));
  const ignored = await query<{ entries: { path: string; ignored?: boolean }[] }>("/api/tree", { ...gitCurrent, ignored: 1 });
  assert(ignored.entries.some(({ path, ignored }) => path === "omitted-entry" && ignored));

  const file = await query<{ source: string; gitDiff: { hunks: { newStart: number }[] } }>("/api/file", { ...gitCurrent, path: "README.md" });
  assert.match(file.source, /作業中の段落。/);
  assert.equal("patch" in file, false);
  assert.equal(file.gitDiff.hunks[0].newStart, 1);
  const working = await query<{ patch: { status: string; text: string } }>("/api/file", { ...gitCurrent, path: "README.md", patch: 1 });
  assert.equal(working.patch.status, "text");
  assert.match(working.patch.text, /-新しい段落。/);
  assert.match(working.patch.text, /\+作業中の段落。/);
  const deleted = await query<{ source: string; missing: boolean; editable: boolean }>("/api/file", { ...gitCurrent, path: "obsolete.txt" });
  assert.equal(deleted.source, "deleted reference\n");
  assert(deleted.missing && !deleted.editable);
  const deletedPatch = await query<{ patch: { text: string } }>("/api/file", { ...gitCurrent, path: "obsolete.txt", patch: 1 });
  assert.match(deletedPatch.patch.text, /-deleted reference/);
  const unchanged = await query<{ patch: null }>("/api/file", { ...gitCurrent, path: ".gitignore", patch: 1 });
  assert.equal(unchanged.patch, null);

  const list = await query<{ worktrees: { id: string; branch: string }[] }>("/api/worktrees", { repo: gitCurrent.repo });
  const linked = list.worktrees.find(({ branch }) => branch === "reader-check");
  assert(linked);
  const address = { repo: gitCurrent.repo, checkout: linked.id, path: "linked-only.txt" };
  const { target: linkTarget } = await post<{ target: Address }>("/api/reader-link", {
    ...current, path: path.join(await realpath(alternate), address.path),
  });
  assert.deepEqual(linkTarget, address);
  await requires(await request(url("/api/file", address)), 403, "reader_checkout");
  await requires(await request("/api/reveal", { ...address, kind: "file" }), 403, "reader_checkout");
  const selected = await post<{ pathSeparator: string }>("/api/checkout", { repo: address.repo, checkout: address.checkout });
  assert.equal(selected.pathSeparator, path.sep);
  await post("/api/reveal", { ...address, kind: "file" });
  assert.equal(revealed.at(-1), await realpath(path.join(alternate, "linked-only.txt")));
  const added = await query<{ source: string; gitDiff: { hunks: unknown[] }; patch: { text: string } }>("/api/file", { ...address, patch: 1 });
  assert.equal(added.source, "linked branch");
  assert.deepEqual(added.gitDiff.hunks, [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 }]);
  assert.match(added.patch.text, /\+linked branch/);

  const history = await query<{ commits: { subject: string; entry: string }[] }>("/api/git-history", { ...gitCurrent, scope: "checkout" });
  assert.deepEqual(history.commits.map(({ subject }) => subject), ["説明を追加", "最初の資料"]);
  const detail = await query<{ comparison: string; changes: { path: string }[] }>("/api/git-commit", {
    ...gitCurrent, entry: history.commits[0].entry,
  });
  assert.equal(detail.comparison, "parent");
  assert.deepEqual(detail.changes.map(({ path }) => path), ["README.md"]);
  const patch = await query<{ patch: { status: string; text: string } }>("/api/git-commit", {
    ...gitCurrent, entry: history.commits[0].entry, path: "README.md",
  });
  assert.equal(patch.patch.status, "text");
  assert.match(patch.patch.text, /新しい段落/);
  const root = await query<{ comparison: string; changes: { path: string }[] }>("/api/git-commit", {
    ...gitCurrent, entry: history.commits[1].entry,
  });
  assert.equal(root.comparison, "root");
  assert(!root.changes.some(({ path }) => path === ".env"));
});

type Receipt = { token: string; source: string; bom: boolean; crlf: boolean | null };
function prepare(path: string, create = false, destinationVersion?: string) {
  return post<Receipt>("/api/reader-edit", { ...current, path, operation: "prepare", create, destinationVersion });
}
function save(path: string, receipt: Receipt, value: string, create = false) {
  return request("/api/reader-edit", { ...current, path, operation: "save", create, token: receipt.token, dataBase64: binary(value) });
}

test("save preserves BOM, CRLF and executable mode and rejects stale or mismatched tokens", async () => {
  const file = path.join(plain, "édition.txt");
  await writeFile(file, "\ufeff最初の内容\r\n", { mode: 0o755 });
  const receipt = await prepare("édition.txt");
  assert.deepEqual({ bom: receipt.bom, crlf: receipt.crlf, source: receipt.source }, {
    bom: true, crlf: true, source: "最初の内容\r\n",
  });
  await requires(await save("README.md", receipt, "\ufeff別のファイル\r\n"), 409, "reader_edit_changed");
  await requires(await save("édition.txt", receipt, "改行や BOM を失った内容\n"), 415, "reader_edit_format");
  await writeFile(file, "\ufeff外部から変更\r\n");
  await requires(await save("édition.txt", receipt, "\ufeff手元の下書き\r\n"), 409, "reader_edit_changed");
  assert.equal(await readFile(file, "utf8"), "\ufeff外部から変更\r\n");
  const latest = await prepare("édition.txt");
  const responses = await Promise.all([save("édition.txt", latest, "\ufeff最終版\r\n"), save("édition.txt", latest, "\ufeff二重保存\r\n")]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 409]);
  assert.equal(await readFile(file, "utf8"), "\ufeff最終版\r\n");
  if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o755);
  await chmod(file, 0o444);
  await requires(await request("/api/reader-edit", { ...current, path: "édition.txt", operation: "prepare", create: false }), 403, "reader_edit_denied");
  await chmod(file, 0o644);
});

test("nested creation is explicit, exclusive and bound to the selected directory", async () => {
  const root = await query<{ destination: { version: string } }>("/api/tree", { ...current, destinations: 1 });
  const draft = await prepare("新しいフォルダー/sub/new.md", true, root.destination.version);
  await assert.rejects(lstat(path.join(plain, "新しいフォルダー")), { code: "ENOENT" });
  const saved = await save("新しいフォルダー/sub/new.md", draft, "# 新しいファイル\n", true);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await readFile(path.join(plain, "新しいフォルダー", "sub", "new.md"), "utf8"), "# 新しいファイル\n");

  const collision = await prepare("reserved.md", true, root.destination.version);
  await writeFile(path.join(plain, "reserved.md"), "already present");
  await requires(await save("reserved.md", collision, "another file", true), 409, "reader_edit_name_taken");
  assert.equal(await readFile(path.join(plain, "reserved.md"), "utf8"), "already present");
  await requires(await request("/api/reader-edit", { ...current, path: "outside-link/new.md", operation: "prepare",
    create: true, destinationVersion: root.destination.version }), 403, "reader_path");
  await assert.rejects(lstat(path.join(outside, "new.md")), { code: "ENOENT" });

  const big = await prepare("large.md", true, root.destination.version);
  await requires(await save("large.md", big, "a".repeat(4 * 1024 * 1024 + 1), true), 413, "reader_size");
  await assert.rejects(lstat(path.join(plain, "large.md")), { code: "ENOENT" });
});

test("saved HTML and its local assets run on a separate, read-only, revocable origin", async () => {
  const preview = await post<{ id: string; url: string }>("/api/html-preview", { ...current, path: "pages/preview.html" });
  assert.notEqual(new URL(preview.url).origin, app.origin);
  const start = await fetch(preview.url, { redirect: "manual" });
  assert.equal(start.status, 303);
  const previewCookie = start.headers.get("set-cookie")!.split(";")[0];
  const page = await fetch(new URL(start.headers.get("location")!, preview.url), { headers: { Cookie: previewCookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Saved HTML/);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors http:\/\/127\.0\.0\.1:/);
  const script = await fetch(new URL("/fixture.js", preview.url), { headers: { Cookie: previewCookie } });
  assert.equal(script.status, 200);
  assert.match(await script.text(), /dataset\.ready/);
  await requires(await fetch(new URL("/fixture.js", preview.url)), 403);
  await requires(await fetch(new URL("/api/reader-edit", preview.url), {
    method: "POST", headers: { Cookie: previewCookie, "Content-Type": "application/json" }, body: "{}",
  }), 405, "reader_preview_method");
  await requires(await fetch(new URL("/outside-link/private.txt", preview.url), { headers: { Cookie: previewCookie } }), 403, "reader_path");
  await requires(await request("/api/reader-edit", { ...current, path: "pages/preview.html", operation: "prepare", create: false }, {
    Origin: new URL(preview.url).origin,
  }), 403, "reader_origin");
  assert.equal((await post<{ stopped: boolean }>("/api/html-preview-stop", { id: preview.id })).stopped, true);
  await assert.rejects(fetch(new URL("/fixture.js", preview.url), { headers: { Cookie: previewCookie }, signal: AbortSignal.timeout(2500) }));
});

test("settings require the Reader session and are restored at a new port", async () => {
  const defaults = await query<ObjectBody>("/api/settings");
  assert.deepEqual(defaults, { textSize: "standard", format: "rendered", treeFilter: "all",
    showIgnored: false, showFrontmatter: false, showOutline: true, externalPreviews: false });
  const settings = { textSize: "larger", format: "source", treeFilter: "changed",
    showIgnored: true, showFrontmatter: true, showOutline: false, externalPreviews: false };
  await requires(await fetch(app.origin + "/api/settings"), 401, "reader_session");
  await requires(await request("/api/settings", settings, { Origin: "https://unrelated.example" }), 403, "reader_origin");
  await requires(await request("/api/settings", { ...settings, textSize: "invalid" }), 400, "reader_settings");
  assert.deepEqual(await post("/api/settings", settings), settings);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), settings);

  const restarted = await startFileReader(0, { settingsFile });
  try {
    const session = (await fetch(restarted.origin)).headers.get("set-cookie")!.split(";")[0];
    const restored = await fetch(restarted.origin + "/api/settings", { headers: { Cookie: session } });
    assert.equal(restored.status, 200);
    assert.deepEqual(await restored.json(), settings);
  } finally { await restarted.close(); }
});

type Delivery = { id: string; url: string; expiresAt: number };

async function deliverySession(item: Delivery) {
  assert.notEqual(new URL(item.url).origin, app.origin);
  assert.equal(new URL(item.url).hostname, "127.0.0.1");
  assert(item.expiresAt - Date.now() > 0 && item.expiresAt - Date.now() <= 300_000);
  const activation = await fetch(item.url, { redirect: "manual" });
  assert.equal(activation.status, 303);
  const headers = { Cookie: activation.headers.get("set-cookie")!.split(";")[0] };
  const address = new URL(activation.headers.get("location")!, item.url);
  return { address, headers };
}

test("HTTP Delivery serves the saved file on a separate expiring origin", async () => {
  const label = "README.md";
  const item = await post<Delivery>("/api/delivery", { ...current, path: label, format: "rendered" });
  const { address, headers } = await deliverySession(item);
  await requires(await fetch(address), 403);
  const page = await fetch(address, { headers });
  assert.match(await page.text(), /delivery-page\.js/);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  const doc = await fetch(new URL("/_reader/source", address), { headers });
  assert.deepEqual(await doc.json(), { path: label, source: "# 手元の資料\n\n![図](figure.svg)\n", showFrontmatter: true });
  const figure = await fetch(new URL("/_reader/resource?path=figure.svg", address), { headers });
  assert.equal(figure.headers.get("content-type"), "image/svg+xml");
  assert.match(figure.headers.get("content-security-policy")!, /sandbox/);
  await requires(await fetch(new URL("/_reader/resource?path=outside-link/private.txt", address), { headers }), 403, "reader_path");
  await requires(await fetch(new URL("/_reader/resource?path=../outside.txt", address), { headers }), 400, "reader_path");
  await requires(await fetch(new URL("/api/reader-edit", address), { method: "POST", headers }), 405, "reader_delivery_method");
  await requires(await request("/api/delivery", { ...current, path: "outside-link/private.txt", format: "source" }), 403, "reader_path");

  const list = await query<{ deliveries: Delivery[] }>("/api/delivery");
  assert.deepEqual(list.deliveries.map(({ id }) => id), [item.id]);
  const reopened = await deliverySession(item);
  assert.equal((await fetch(reopened.address, { headers: reopened.headers })).status, 200);
  await writeFile(path.join(plain, label), "# 配信開始後の変更\n");
  await requires(await fetch(address, { headers }), 410, "reader_delivery_expired");
  assert.deepEqual((await query<{ deliveries: Delivery[] }>("/api/delivery")).deliveries, []);
});

test("delivery preserves source and media formats, caps active sessions and stops them", async () => {
  const sourceFixture = Buffer.from("\ufeff# 大きな文書\r\n" + "x".repeat(4 * 1024 * 1024));
  await writeFile(path.join(plain, "large.md"), sourceFixture);
  const source = await post<Delivery>("/api/delivery", { ...current, path: "large.md", format: "rendered" });
  const sourcePage = await deliverySession(source);
  const raw = await fetch(sourcePage.address, { headers: sourcePage.headers });
  assert.match(raw.headers.get("content-type")!, /^text\/plain/);
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), sourceFixture);

  const createPdf = () => post<Delivery>("/api/delivery", { ...current, path: "sample.pdf", format: "rendered" });
  const pages = await Promise.all([createPdf(), createPdf(), createPdf(), createPdf()]);
  const pdf = await deliverySession(pages[0]);
  const range = await fetch(pdf.address, { headers: { ...pdf.headers, Range: "bytes=0-4" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-type"), "application/pdf");
  assert.equal(await range.text(), "%PDF-");
  await requires(await request("/api/delivery", { ...current, path: "sample.pdf", format: "rendered" }), 409, "reader_delivery_limit");
  assert.deepEqual(await post("/api/delivery-stop", { id: pages[0].id }), { stopped: true });
  await assert.rejects(fetch(pdf.address, { headers: pdf.headers, signal: AbortSignal.timeout(2500) }));
  await post("/api/delivery-stop", { all: true });
  assert.deepEqual((await query<{ deliveries: Delivery[] }>("/api/delivery")).deliveries, []);
  await assert.rejects(fetch(sourcePage.address, { headers: sourcePage.headers, signal: AbortSignal.timeout(2500) }));
});

test("Windows handle and path identity comparison tolerates the missing path volume serial", () => {
  const disk = { dev: 21n, ino: 3n };
  const opened = { dev: 21n, ino: 42n };
  assert(samePathAndHandleIdentity({ dev: 0n, ino: 42n }, opened, { platform: "win32", rootIdentity: disk }));
  assert(!samePathAndHandleIdentity({ dev: 0n, ino: 43n }, opened, { platform: "win32", rootIdentity: disk }));
  assert(!samePathAndHandleIdentity({ dev: 0n, ino: 42n }, opened, { platform: "win32", rootIdentity: { ...disk, dev: 22n } }));
});

test("old settings retain their values without enabling previews", async () => {
  const file = path.join(scratch, "legacy.json");
  const old = { textSize: "large", format: "source", treeFilter: "all",
    showIgnored: true, showFrontmatter: true, showOutline: false };
  await writeFile(file, JSON.stringify(old));
  const other = await startFileReader(0, { settingsFile: file });
  try {
    const session = (await fetch(other.origin)).headers.get("set-cookie")!.split(";")[0];
    assert.deepEqual(await (await fetch(other.origin + "/api/settings", { headers: { Cookie: session } })).json(),
      { ...old, externalPreviews: false });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), old);
  } finally { await other.close(); }
});

test("external previews require opt-in, same-origin authentication and a live matching Delivery reference", async () => {
  const route = "/api/external-preview";
  const data = { kind: "embed", reference: "https://www.youtube.com/watch?v=M7lc1UVf-VE" };
  const settings = await query<ObjectBody>("/api/settings");
  await requires(await request(route, data), 403, "preview_disabled");
  await requires(await request(route, data, { Origin: "https://unrelated.example" }), 403, "reader_origin");
  await requires(await request(route, data, { Cookie: "" }), 401, "reader_session");
  await requires(await request(route, data, { "X-File-Reader-Request": "" }), 403, "reader_origin");
  await requires(await request("/api/settings", { ...settings, externalPreviews: "true" }), 400, "reader_settings");
  const label = "external.md";
  await writeFile(path.join(plain, label), "# saved\n\nhttps://youtu.be/M7lc1UVf-VE\n\n~~~\nhttps://x.com/demo/status/1\n~~~");
  const item = await post<Delivery>("/api/delivery", { ...current, path: label, format: "rendered" });
  const { address, headers } = await deliverySession(item);
  const deliveryUrl = (query: Record<string, string>) => url("/_reader/external-preview", query, address.href);
  const authorized = { headers: { ...headers, "X-File-Reader-Request": "1" } };
  await requires(await fetch(deliveryUrl(data), authorized), 403, "preview_disabled");
  await post("/api/settings", { ...settings, externalPreviews: true });
  try {
    assert.deepEqual(await post(route, data), { preview: {} });
    for (const origin of [app.origin, address]) {
      const doc = await fetch(origin, { headers: origin === app.origin ? { Cookie: cookie } : headers });
      const csp = doc.headers.get("content-security-policy")!;
      assert.match(csp, /script-src 'self';/);
      assert.match(csp, /connect-src 'self';/);
      assert.match(csp, /img-src 'self' data:;/);
      assert.match(csp, /https:\/\/www\.youtube-nocookie\.com\/embed\//);
      assert.match(doc.headers.get("permissions-policy")!, /fullscreen=\(self "https:\/\/www\.youtube-nocookie\.com"\)/);
      assert.equal(doc.headers.get("referrer-policy"), "no-referrer");
    }
    assert.deepEqual(await (await fetch(deliveryUrl(data), authorized)).json(), { preview: {} });
    await requires(await fetch(deliveryUrl(data), { headers }), 403, "reader_origin");
    await requires(await fetch(deliveryUrl({ ...data, kind: "image" }), authorized), 404);
    await requires(await fetch(deliveryUrl({ ...data, reference: "https://x.com/demo/status/1" }), authorized), 404);
    await requires(await fetch(deliveryUrl({ ...data, reference: "https://not-present.example/" }), authorized), 404);
    await writeFile(path.join(plain, label), "changed");
    await requires(await fetch(deliveryUrl(data), authorized), 410, "reader_delivery_expired");
  } finally { await post("/api/settings", settings); }
});

test("Delivery rejects previews at the five minute deadline and closes live updates on changes", async (t) => {
  const label = "watched.md";
  await writeFile(path.join(plain, label), "https://youtu.be/M7lc1UVf-VE");
  const open = () => post<Delivery>("/api/delivery", { ...current, path: label, format: "rendered" });
  const item = await open();
  const { address, headers } = await deliverySession(item);
  const deadline = t.mock.method(Date, "now", () => item.expiresAt);
  try {
    const target = url("/_reader/external-preview", {
      kind: "embed", reference: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    }, address.href);
    await requires(await fetch(target, { headers: { ...headers, "X-File-Reader-Request": "1" } }),
      410, "reader_delivery_expired");
  } finally { deadline.mock.restore(); }

  const live = await deliverySession(await open());
  const signal = AbortSignal.timeout(5000);
  const updates = await fetch(new URL("/_reader/preview-status", live.address), { headers: live.headers, signal });
  assert.equal(updates.status, 200);
  const reader = updates.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /data: false/);
  await writeFile(path.join(plain, label), "replaced");
  const closed = await reader.read().then(({ done }) => done, () => !signal.aborted);
  assert(closed && !signal.aborted);
  assert.deepEqual((await query<{ deliveries: Delivery[] }>("/api/delivery")).deliveries, []);
});
