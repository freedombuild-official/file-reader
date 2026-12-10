import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { HttpError } from "./errors.js";
import { mediaContent, mediaType, textLimit } from "./files.js";
import { closeServer, commonHeaders, cookieMatches, listen, loopback, requestURL, sendBytes, sendFailure, tokenMatches } from "./http.js";
import { normalizeRelativePath, readGuardedRepoFile } from "./pathGuard.js";
import type { RepositoryConfig } from "./types.js";

const sourceTypes = new Map([
  [".html", "text/html; charset=utf-8"], [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"], [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"], [".wasm", "application/wasm"],
  [".woff", "font/woff"], [".woff2", "font/woff2"],
]);
const duration = 5 * 60_000;

type Preview = { server: Server; expiry: NodeJS.Timeout };

export class HtmlPreviews {
  private previews = new Map<string, Preview>();
  private pending = 0;
  private closed = false;

  constructor(private readonly appOrigin: string, private readonly confirmSource?: () => Promise<void>) {}

  async start(repo: RepositoryConfig, relative: string) {
    if (!/\.html?$/i.test(relative)) throw new HttpError(415, "HTML ファイルを指定してください。");
    if (this.closed) throw new HttpError(503, "File Reader は終了中です。");
    if (this.previews.size + this.pending >= 5) throw new HttpError(409, "実行中の HTML プレビューを閉じてください。");
    this.pending++;
    try {
      return await this.create(repo, relative);
    } finally {
      this.pending--;
    }
  }

  private async create(repo: RepositoryConfig, relative: string) {
    const entry = await readGuardedRepoFile(repo, relative, textLimit);
    const id = randomBytes(16).toString("hex");
    const secret = randomBytes(24).toString("base64url");
    const activate = "/_file-reader-activate/";
    const documentURL = "/" + relative.split("/").map(encodeURIComponent).join("/");
    let origin = "";
    let cookie = "";
    const server = createServer(async (request, response) => {
      commonHeaders(response);
      response.setHeader("Content-Security-Policy", [
        "default-src 'none'", "sandbox allow-scripts allow-same-origin", "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "media-src 'self' blob:",
        "font-src 'self' data:", "connect-src 'self'", "base-uri 'self'", "form-action 'none'",
        "frame-ancestors " + this.appOrigin,
      ].join("; "));
      try {
        const url = requestURL(request, origin);
        if (request.method !== "GET" && request.method !== "HEAD") {
          throw new HttpError(405, "プレビューは閲覧用です。", "reader_preview_method");
        }
        if (request.headers["sec-fetch-site"] === "cross-site"
            || (request.headers.origin && request.headers.origin !== origin && request.headers.origin !== this.appOrigin)) {
          throw new HttpError(403, "プレビューの要求元を確認できません。", "reader_origin");
        }
        if (url.pathname.startsWith(activate) && tokenMatches(url.pathname.slice(activate.length), secret)) {
          await this.confirmSource?.();
          response.setHeader("Set-Cookie", cookie + "=" + secret + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=300");
          response.writeHead(303, { Location: documentURL });
          response.end();
          return;
        }
        if (!cookieMatches(request, cookie, secret)) throw new HttpError(403, "プレビューの有効期限を確認してください。");
        await this.confirmSource?.();
        let requested: string;
        try { requested = normalizeRelativePath(decodeURIComponent(url.pathname.slice(1))); }
        catch { throw new HttpError(400, "プレビューのパスを確認できません。"); }
        if (requested === relative) {
          const live = await readGuardedRepoFile(repo, relative, textLimit);
          if (!live.bytes.equals(entry.bytes)) throw new HttpError(409, "HTML が更新されました。プレビューを開き直してください。");
          sendBytes(request, response, "text/html; charset=utf-8", entry.bytes);
          return;
        }
        const type = sourceTypes.get(path.posix.extname(requested).toLowerCase());
        if (type) sendBytes(request, response, type, (await readGuardedRepoFile(repo, requested, textLimit)).bytes);
        else if (mediaType(requested)) {
          const media = await mediaContent(repo, requested);
          sendBytes(request, response, media.type, media.bytes, true);
        } else throw new HttpError(415, "このプレビュー資材の形式には対応していません。");
      } catch (error) {
        sendFailure(response, error);
      }
    });
    const port = await listen(server);
    if (this.closed) {
      await closeServer(server);
      throw new HttpError(503, "File Reader は終了中です。");
    }
    origin = "http://" + loopback + ":" + port;
    cookie = "file_reader_preview_" + port;
    const expiry = setTimeout(() => void this.stop(id), duration);
    expiry.unref();
    this.previews.set(id, { server, expiry });
    return { id, url: origin + activate + secret };
  }

  async stop(id: string) {
    const preview = this.previews.get(id);
    if (!preview) return false;
    this.previews.delete(id);
    clearTimeout(preview.expiry);
    await closeServer(preview.server);
    return true;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.previews.keys()].map((id) => this.stop(id)));
  }
}
