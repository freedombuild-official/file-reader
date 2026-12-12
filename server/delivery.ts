import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { deliveryReferences } from "./deliveryReferences.js";
import { ExternalPreviews, frameSources } from "./externalPreview.js";
import { HttpError, missing } from "./errors.js";
import { mediaContent, mediaLimit, mediaType, playableMedia, textLimit, utf8 } from "./files.js";
import { allowPlayer, closeServer, commonHeaders, cookieMatches, json, listen, loopback, requestURL, sendBytes, sendFailure, tokenMatches } from "./http.js";
import { normalizeRelativePath, readGuardedRepoFile, resolveRepoPath, sameIdentity } from "./pathGuard.js";
import { HtmlPreviews } from "./preview.js";
import type { ReaderSettings } from "./settings.js";
import type { RepositoryConfig } from "./types.js";

const lifetime = 5 * 60_000;
const capability = "/_file-reader-delivery/";
const mediaPolicy = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox";
const rendererAssets = new Set([
  "delivery-page.js", "reader-markdown.js", "reader-document.css", "reader-render.js",
  "reader-diff.js", "reader-media.js", "markdown-it.js", "shared.js",
]);
const webRoot = new URL("../../web/", import.meta.url);

type DeliveryInfo = { id: string; path: string; label: string; url: string; expiresAt: number };
type Session = { info: DeliveryInfo; check: () => Promise<void>; close: () => Promise<void>; timer: NodeJS.Timeout };

function expired() {
  return new HttpError(410, "配信が終了しました。File Reader から開き直してください。", "reader_delivery_expired");
}

function versionMatches(current: BigIntStats, initial: BigIntStats) {
  return current.isFile() && sameIdentity(current, initial) && current.size === initial.size
    && current.mtimeNs === initial.mtimeNs && current.ctimeNs === initial.ctimeNs;
}

export class Deliveries {
  private sessions = new Map<string, Session>();
  private pending = 0;
  private closed = false;

  constructor(private readonly external: ExternalPreviews) {}

  async start(repo: RepositoryConfig, relative: string, label: string, settings: ReaderSettings, format: unknown) {
    if (format !== "source" && format !== "rendered") throw new HttpError(400, "配信する表示形式を確認してください。");
    if (this.closed) throw expired();
    if (this.sessions.size + this.pending >= 5) throw new HttpError(409, "配信は同時に5件までです。", "reader_delivery_limit");
    this.pending++;
    try { return await this.open(repo, relative, label, settings, format); }
    finally { this.pending--; }
  }

  private async open(repo: RepositoryConfig, relative: string, label: string, settings: ReaderSettings, format: "source" | "rendered") {
    const extension = path.posix.extname(relative).toLowerCase();
    const type = format === "rendered" ? mediaType(relative) : null;
    const html = format === "rendered" && /^\.html?$/.test(extension);
    const maxBytes = html ? textLimit : mediaLimit;
    const initial = await readGuardedRepoFile(repo, relative, maxBytes);
    if (type) playableMedia(relative, type, initial.bytes);
    else if (utf8(initial.bytes) === null) {
      throw new HttpError(415, "このファイル形式は配信できません。", "reader_delivery_type");
    }
    const markdown = !type && format === "rendered" && /^\.(?:md|markdown|mdown|mkdn)$/.test(extension)
      && initial.bytes.length <= textLimit ? initial.bytes : null;
    const snapshot = initial.stat;
    const id = randomBytes(16).toString("hex");
    const secret = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + lifetime;
    let origin = "";
    let cookie = "";
    let previews: HtmlPreviews | undefined;
    let htmlURL = "";
    let references: Set<string> | undefined;
    let closed = false;
    let monitor: NodeJS.Timeout | undefined;
    let watchers = 0;

    async function check() {
      if (closed || Date.now() >= expiresAt) throw expired();
      try {
        const resolved = await resolveRepoPath(repo, relative);
        if (!versionMatches(await lstat(resolved.realPath, { bigint: true }), snapshot)) throw expired();
      } catch { throw expired(); }
    }

    async function documentBytes() {
      const file = await readGuardedRepoFile(repo, relative, maxBytes).catch(() => { throw expired(); });
      if (!versionMatches(file.stat, snapshot)) throw expired();
      return file.bytes;
    }

    const server = createServer(async (request, response) => {
      commonHeaders(response);
      response.setHeader("X-Frame-Options", "DENY");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      response.setHeader("Content-Security-Policy", mediaPolicy);
      try {
        const url = requestURL(request, origin);
        if (request.method !== "GET" && request.method !== "HEAD") {
          throw new HttpError(405, "配信は閲覧用です。", "reader_delivery_method");
        }
        if (request.headers["sec-fetch-site"] === "cross-site"
            || (request.headers.origin && request.headers.origin !== origin)) {
          throw new HttpError(403, "配信の要求元を確認できません。", "reader_origin");
        }
        if (url.pathname.startsWith(capability) && tokenMatches(url.pathname.slice(capability.length), secret)) {
          await check();
          response.setHeader("Set-Cookie", cookie + "=" + secret + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=300");
          response.writeHead(303, { Location: "/" });
          response.end();
          return;
        }
        if (!cookieMatches(request, cookie, secret)) throw new HttpError(403, "配信は File Reader から開いてください。");
        await check();
        if (url.pathname === "/") {
          if (html) {
            response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; frame-src "
              + new URL(htmlURL).origin + "; style-src 'unsafe-inline'");
            sendBytes(request, response, "text/html; charset=utf-8", Buffer.from(
              '<!doctype html><html lang="ja"><meta charset="utf-8"><title>HTTP Delivery</title>'
              + '<style>body{margin:0}iframe{width:100%;height:100dvh;border:0;display:block}</style>'
              + '<iframe title="HTML" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" src="' + htmlURL + '"></iframe>',
            ));
          } else if (markdown) {
            allowPlayer(response);
            response.setHeader("Content-Security-Policy",
              "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
              + "frame-src " + frameSources + "; frame-ancestors 'none'; base-uri 'none'");
            sendBytes(request, response, "text/html; charset=utf-8", Buffer.from(
              '<!doctype html><html lang="ja" data-text-size="' + settings.textSize + '"><meta charset="utf-8">'
              + '<meta name="viewport" content="width=device-width, initial-scale=1"><title>HTTP Delivery</title>'
              + '<link rel="stylesheet" href="/_reader/reader-document.css"><script type="module" src="/_reader/delivery-page.js"></script>'
              + '<main id="delivery-document" class="document" aria-live="polite">文書を読み込んでいます。</main>',
            ));
          } else {
            const bytes = await documentBytes();
            sendBytes(request, response, type ?? "text/plain; charset=utf-8", type ? playableMedia(relative, type, bytes) : bytes, true);
          }
          return;
        }
        if (!markdown) throw missing();
        if (url.pathname === "/_reader/source") {
          json(response, { path: relative, source: utf8(await documentBytes()), showFrontmatter: settings.showFrontmatter });
          return;
        }
        if (url.pathname === "/_reader/preview-status" && request.method === "GET") {
          // Notify other origins of a setting change. Closing this connection also revokes live embeds.
          this.external.watch(response);
          watchers++;
          monitor ??= setInterval(() => {
            void check().catch(() => this.stop(id));
          }, 1000).unref();
          response.once("close", () => {
            if (!--watchers) { clearInterval(monitor); monitor = undefined; }
          });
          return;
        }
        if (url.pathname === "/_reader/external-preview" && request.method === "GET") {
          if (request.headers["x-file-reader-request"] !== "1"
              || (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
            throw new HttpError(403, "配信元を確認してください。", "reader_origin");
          }
          const kind = url.searchParams.get("kind");
          const reference = url.searchParams.get("reference");
          if (!kind || !reference || url.searchParams.size !== 2 || reference.length > 4096 || !["link", "image", "embed"].includes(kind)) {
            throw new HttpError(400, "参照を確認してください。", "preview_request");
          }
          references ??= deliveryReferences(utf8(markdown)!);
          if (!references.has(kind + " " + reference)) throw missing();
          const preview = await this.external.read(kind, reference, response);
          await check();
          json(response, { preview });
          return;
        }
        if (url.pathname === "/_reader/resource") {
          const linkedPath = normalizeRelativePath(url.searchParams.get("path"));
          const linkedType = mediaType(linkedPath);
          if (linkedType) {
            const media = await mediaContent(repo, linkedPath);
            await check();
            sendBytes(request, response, media.type, media.bytes, true);
          } else {
            const { bytes } = await readGuardedRepoFile(repo, linkedPath, mediaLimit);
            if (utf8(bytes) === null) throw new HttpError(415, "このリンク先の形式は表示できません。");
            await check();
            sendBytes(request, response, "text/plain; charset=utf-8", bytes, true);
          }
          return;
        }
        const asset = url.pathname.slice("/_reader/".length);
        if (!url.pathname.startsWith("/_reader/") || !rendererAssets.has(asset)) throw missing();
        sendBytes(request, response, asset.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
          await readFile(new URL(asset, webRoot)));
      } catch (error) {
        if (error instanceof HttpError && error.code === "reader_delivery_expired") {
          response.once("finish", () => void this.stop(id));
        }
        sendFailure(response, error);
      }
    });

    const port = await listen(server);
    origin = "http://" + loopback + ":" + port;
    cookie = "file_reader_delivery_" + port;
    async function close() {
      closed = true;
      clearInterval(monitor);
      await Promise.all([closeServer(server), previews?.close()]);
    }
    try {
      if (html) {
        previews = new HtmlPreviews(origin, check);
        htmlURL = (await previews.start(repo, relative)).url;
      }
      await check();
      if (this.closed) throw expired();
      const info = { id, path: relative, label, expiresAt, url: origin + capability + secret };
      const timer = setTimeout(() => void this.stop(id), Math.max(0, expiresAt - Date.now()));
      timer.unref();
      this.sessions.set(id, { info, check, close, timer });
      return info;
    } catch (error) {
      await close();
      throw error;
    }
  }

  async list() {
    const items = await Promise.all([...this.sessions.values()].map(async ({ info, check }) => {
      try { await check(); }
      catch { await this.stop(info.id); }
      return this.sessions.has(info.id) ? info : null;
    }));
    return items.filter((entry) => entry !== null);
  }

  async stop(id: string) {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    clearTimeout(session.timer);
    await session.close();
    return true;
  }

  async stopAll() {
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
  }

  async close() {
    this.closed = true;
    await this.stopAll();
  }
}
