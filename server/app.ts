import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { Deliveries } from "./delivery.js";
import { ExternalPreviews, frameSources } from "./externalPreview.js";
import type { Transport } from "./publicHttps.js";
import { Editor } from "./editor.js";
import { HttpError, missing } from "./errors.js";
import { listFiles, mediaContent, readDocument, textLimit } from "./files.js";
import { chooseNativeFolder } from "./folderPicker.js";
import { Folders } from "./folders.js";
import { GitHistory, workingChanges } from "./git.js";
import { allowPlayer, closeServer, commonHeaders, cookieMatches, json, listen, loopback, requestURL, sendBytes, sendFailure } from "./http.js";
import { normalizeRelativePath } from "./pathGuard.js";
import { HtmlPreviews } from "./preview.js";
import { locationToReveal, revealLocation } from "./reveal.js";
import { Settings } from "./settings.js";
import type { TargetRequest } from "./types.js";

const webRoot = new URL("../../web/", import.meta.url);
const assets = new Set([
  "app.css", "app.js", "reader-markdown.js", "shared.js", "reader-render.js", "reader-media.js", "reader-diff.js",
  "reader-diff-overview.js", "reader-history.js", "reader-editor.js", "reader-run.js",
  "reader-tree-tooltip.js", "reader-codemirror.js", "reader-document.css", "reader-editor.css", "markdown-it.js",
  "reader-delivery.js", "reader-settings.js", "reader-tree-pins.js", "reader-menu.js",
]);
const bodyLimit = Math.ceil(textLimit / 3) * 4 + 16_384;

function string(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "要求に必要な項目を確認してください。");
  return value;
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const size = Number(request.headers["content-length"]);
  if (size > bodyLimit) throw new HttpError(413, "保存の要求が上限を超えています。", "reader_size");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > bodyLimit) {
      request.resume();
      throw new HttpError(413, "保存の要求が上限を超えています。", "reader_size");
    }
    chunks.push(bytes);
  }
  try {
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  } catch { /* The request body is malformed. */ }
  throw new HttpError(400, "要求の JSON を読み取れません。");
}

function target(values: Record<string, unknown>): TargetRequest {
  return { repo: string(values.repo), checkout: string(values.checkout) };
}

type StartOptions = {
  settingsFile?: string;
  transport?: Transport;
  showLocation?: typeof revealLocation;
  pickFolder?: typeof chooseNativeFolder;
};

export async function startFileReader(port = 0, {
  settingsFile = fileURLToPath(new URL("../../.state/settings.json", import.meta.url)),
  showLocation = revealLocation, pickFolder = chooseNativeFolder, transport,
}: StartOptions = {}) {
  const styleNonce = randomBytes(18).toString("base64");
  const token = randomBytes(32).toString("base64url");
  const home = Buffer.from((await readFile(new URL("index.html", webRoot), "utf8")).replaceAll("__READER_STYLE_NONCE__", styleNonce));
  const folders = new Folders();
  const editor = new Editor();
  const history = new GitHistory();
  const settings = await Settings.load(settingsFile);
  const external = new ExternalPreviews(settings.get().externalPreviews, transport);
  const deliveries = new Deliveries(external);
  const lifetime = new AbortController();
  let pickingFolder = false;
  let origin: string;
  let cookie: string;
  let previews: HtmlPreviews;

  function protect(request: IncomingMessage, mutation: boolean) {
    const site = request.headers["sec-fetch-site"];
    if ((site && site !== "same-origin" && site !== "none")
        || (request.headers.origin && request.headers.origin !== origin)) {
      throw new HttpError(403, "File Reader の画面から開いてください。", "reader_origin");
    }
    if (!cookieMatches(request, cookie, token)) throw new HttpError(401, "File Reader の起動先を開き直してください。", "reader_session");
    if (mutation && (request.headers.origin !== origin || request.headers["x-file-reader-request"] !== "1")) {
      throw new HttpError(403, "保存や設定の要求元を確認できません。", "reader_origin");
    }
    if (mutation && request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new HttpError(415, "要求には application/json を指定してください。");
    }
  }

  async function retrieval(request: IncomingMessage, response: ServerResponse, url: URL) {
    const route = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    if (route === "/api/folders") { json(response, { folders: folders.list() }); return; }
    if (route === "/api/worktrees") { json(response, await folders.worktrees(string(query.repo))); return; }
    if (route === "/api/settings") { json(response, settings.get()); return; }
    if (route === "/api/delivery") { json(response, { deliveries: await deliveries.list() }); return; }

    const checkout = await folders.checkout(target(query));
    const relative = normalizeRelativePath(query.path ?? "");
    const repo = checkout.repository;
    switch (route) {
      case "/api/tree":
        json(response, await listFiles(checkout, relative, query.ignored === "1", query.destinations === "1"));
        return;
      case "/api/file":
        json(response, await readDocument(checkout, relative, query.patch === "1"));
        return;
      case "/api/changes":
        json(response, { changes: checkout.git ? await workingChanges(repo) : [] });
        return;
      case "/api/media": {
        const media = await mediaContent(repo, relative);
        response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'");
        response.setHeader("X-Frame-Options", "SAMEORIGIN");
        sendBytes(request, response, media.type, media.bytes, true);
        return;
      }
      case "/api/git-history":
        if (!checkout.git) throw missing();
        json(response, await history.list(repo, query.scope, query.cursor));
        return;
      case "/api/git-commit":
        if (!checkout.git) throw missing();
        json(response, await history.detail(repo, string(query.entry), query.path === undefined ? undefined : relative));
        return;
      default: throw missing();
    }
  }

  async function mutation(request: IncomingMessage, response: ServerResponse, url: URL) {
    const data = await body(request);
    const route = url.pathname;
    if (route === "/api/folders") {
      if (Object.keys(data).length) {
        throw new HttpError(400, "OS の選択ダイアログからフォルダーを選んでください。", "reader_folder_picker_request");
      }
      if (pickingFolder) {
        throw new HttpError(409, "フォルダー選択ダイアログがすでに開いています。", "reader_folder_picker_busy");
      }
      pickingFolder = true;
      try {
        const selected = await pickFolder(lifetime.signal);
        lifetime.signal.throwIfAborted();
        json(response, { folder: selected === null ? null : await folders.open(selected) });
      } finally { pickingFolder = false; }
      return;
    }
    if (route === "/api/checkout") { json(response, await folders.select(target(data))); return; }
    if (route === "/api/reader-link") { json(response, await folders.resolveLink(target(data), data.path)); return; }
    if (route === "/api/settings") {
      const updated = await settings.update(data);
      external.setEnabled(updated.externalPreviews);
      json(response, updated);
      return;
    }
    if (route === "/api/external-preview") {
      json(response, { preview: await external.read(data.kind, data.reference, response) });
      return;
    }
    if (route === "/api/delivery-stop") {
      if (data.all === true) { await deliveries.stopAll(); json(response, { stopped: true }); }
      else json(response, { stopped: await deliveries.stop(string(data.id)) });
      return;
    }
    if (route === "/api/html-preview-stop") {
      json(response, { stopped: await previews.stop(string(data.id)) });
      return;
    }

    const address = target(data);
    const checkout = await folders.checkout(address);
    const repo = checkout.repository;
    switch (route) {
      case "/api/reveal":
        await showLocation(await locationToReveal(repo, data.path, data.kind));
        json(response, { status: "revealed" });
        return;
      case "/api/reader-edit":
        if (typeof data.create !== "boolean") throw new HttpError(400, "編集対象を確認してください。");
        if (data.operation === "prepare") {
          json(response, await editor.prepare(repo, data.path, data.create, data.destinationVersion));
          return;
        }
        if (data.operation === "save") {
          json(response, await editor.save(repo, data.path, data.create, data.token, data.dataBase64));
          return;
        }
        throw new HttpError(400, "編集操作を確認してください。");
      case "/api/html-preview":
        json(response, await previews.start(repo, normalizeRelativePath(data.path)));
        return;
      case "/api/delivery": {
        const folder = folders.list().find(({ id }) => id === address.repo);
        const label = [folder?.label, checkout.branch].filter(Boolean).join(" / ");
        json(response, await deliveries.start(repo, normalizeRelativePath(data.path), label, settings.get(), data.format));
        return;
      }
      default:
        throw missing();
    }
  }

  const server = createServer(async (request, response) => {
    commonHeaders(response);
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", [
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'nonce-" + styleNonce + "'",
      "connect-src 'self'", "img-src 'self' data:", "media-src 'self' blob:", "font-src 'self' data:",
      "frame-src 'self' http://127.0.0.1:* " + frameSources, "frame-ancestors 'none'", "form-action 'self'",
      "object-src 'none'", "base-uri 'none'",
    ].join("; "));
    try {
      const url = requestURL(request, origin);
      if (url.pathname === "/" && request.method === "GET") {
        if (request.headers["sec-fetch-site"] === "cross-site") throw new HttpError(403, "起動先を直接開いてください。");
        allowPlayer(response);
        response.setHeader("Set-Cookie", cookie + "=" + token + "; Path=/; HttpOnly; SameSite=Strict");
        sendBytes(request, response, "text/html; charset=utf-8", home);
      } else if (url.pathname.startsWith("/api/")) {
        if (request.method === "POST") {
          protect(request, true);
          await mutation(request, response, url);
        } else if (request.method === "GET" || request.method === "HEAD") {
          protect(request, false);
          await retrieval(request, response, url);
        } else throw new HttpError(405, "この要求方法には対応していません。");
      } else {
        const asset = url.pathname.slice(1);
        if ((request.method !== "GET" && request.method !== "HEAD") || !assets.has(asset)) throw missing();
        const type = asset.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
        sendBytes(request, response, type, await readFile(new URL(asset, webRoot)));
      }
    } catch (error) {
      sendFailure(response, error);
    }
  });
  const actualPort = await listen(server, port);
  origin = "http://" + loopback + ":" + actualPort;
  cookie = "file_reader_" + actualPort;
  previews = new HtmlPreviews(origin);
  return {
    origin,
    close: async () => {
      lifetime.abort();
      external.setEnabled(false);
      await Promise.all([closeServer(server), previews.close(), deliveries.close()]);
    },
  };
}
