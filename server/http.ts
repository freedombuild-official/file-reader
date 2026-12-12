import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { filesystemCode, HttpError } from "./errors.js";

export const loopback = "127.0.0.1";

export function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, loopback, () => {
      server.removeListener("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") { reject(new Error("No loopback port")); return; }
      resolve(address.port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export function commonHeaders(response: ServerResponse) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
}

export function allowPlayer(response: ServerResponse) {
  response.setHeader("Permissions-Policy", response.getHeader("Permissions-Policy")
    + ', fullscreen=(self "https://www.youtube-nocookie.com")');
}

export function cookieMatches(request: IncomingMessage, name: string, expected: string) {
  const prefix = name + "=";
  const value = request.headers.cookie?.split(/;\s*/).find((item) => item.startsWith(prefix))?.slice(prefix.length);
  return value !== undefined && tokenMatches(value, expected);
}

export function tokenMatches(value: string, expected: string): boolean {
  const bytes = Buffer.from(value);
  const known = Buffer.from(expected);
  return bytes.length === known.length && timingSafeEqual(bytes, known);
}

export function requestURL(request: IncomingMessage, origin: string) {
  const raw = request.url;
  if (request.headers.host !== new URL(origin).host || !raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) {
    throw new HttpError(403, "端末内の起動先を開き直してください。", "reader_origin");
  }
  const url = new URL(raw, origin);
  if (url.origin !== origin) throw new HttpError(403, "端末内の起動先を開き直してください。", "reader_origin");
  return url;
}

export function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

export function sendFailure(response: ServerResponse, error: unknown) {
  if (response.headersSent) { response.destroy(); return; }
  if (error instanceof HttpError) {
    json(response, { error: { code: error.code, message: error.message } }, error.status);
    return;
  }
  const code = filesystemCode(error);
  if (code === "EACCES" || code === "EPERM") {
    json(response, { error: { code: "reader_permission", message: "ファイルへのアクセス権を確認してください。" } }, 403);
  } else if (code === "ENOENT") {
    json(response, { error: { code: "reader_not_found", message: "ファイルまたはフォルダーが見つかりません。" } }, 404);
  } else {
    console.error("File Reader request failed:", code ?? (error instanceof Error ? error.name : "unknown"));
    json(response, { error: { code: "reader_internal", message: "操作を完了できませんでした。フォルダーを再読み込みしてください。" } }, 500);
  }
}

export function sendBytes(request: IncomingMessage, response: ServerResponse, type: string, bytes: Buffer, ranges = false) {
  if (ranges) response.setHeader("Accept-Ranges", "bytes");
  const range = ranges ? request.headers.range : null;
  if (!range) {
    response.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length });
    response.end(request.method === "HEAD" ? undefined : bytes);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const first = match?.[1] ? Number(match[1]) : match?.[2] ? Math.max(0, bytes.length - Number(match[2])) : NaN;
  const last = match?.[1] && match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || first >= bytes.length) {
    response.writeHead(416, { "Content-Range": "bytes */" + bytes.length });
    response.end();
    return;
  }
  response.writeHead(206, { "Content-Type": type, "Content-Length": last - first + 1,
    "Content-Range": "bytes " + first + "-" + last + "/" + bytes.length });
  response.end(request.method === "HEAD" ? undefined : bytes.subarray(first, last + 1));
}
