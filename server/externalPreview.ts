import type { ServerResponse } from "node:http";
import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { didPattern, findEmbed } from "../web/reader-markdown.js";
import { HttpError } from "./errors.js";
import { maxInFlight, publicURL, readPublic, type Resource, type Transport } from "./publicHttps.js";

export const frameSources = "https://platform.twitter.com/embed/ https://embed.bsky.app/embed/ https://www.youtube-nocookie.com/embed/";
const pageTypes = new Set(["text/html", "application/xhtml+xml"]);
const thumbnails = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const images = new Set([...thumbnails, "image/apng", "image/avif", "image/svg+xml"]);
type Preview = { title?: string; siteName?: string; description?: string; image?: string; did?: string } | null;
type Pending = { controller: AbortController; result: Promise<Preview>; users: number };

function imageData(resource: Resource | null) {
  if (!resource) return;
  const { type, bytes } = resource;
  const magic = bytes.toString("latin1", 0, 32);
  const valid = (() => {
    switch (type) {
      case "image/jpeg": return magic.startsWith("\xff\xd8\xff");
      case "image/png":
      case "image/apng": return magic.startsWith("\x89PNG\r\n\x1a\n");
      case "image/gif": return /^GIF8[79]a/.test(magic);
      case "image/webp": return magic.startsWith("RIFF") && magic.slice(8, 12) === "WEBP";
      case "image/avif": return /^ftyp(?:avif|avis)/.test(magic.slice(4));
      // Never return active SVG as a navigable same-origin document. Only used by <img>.
      case "image/svg+xml": return /^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(bytes.toString("utf8", 0, 1024));
      default: return false;
    }
  })();
  return valid ? "data:" + type + ";base64," + bytes.toString("base64") : undefined;
}

function openGraph({ bytes, contentType }: Resource) {
  const charset = /charset\s*=\s*["']?([a-z0-9_-]+)/i;
  const name = charset.exec(contentType)?.[1] ?? /<meta\b[^>]*?charset\s*=\s*["']?([a-z0-9_-]+)/i
    .exec(bytes.toString("latin1", 0, 8192))?.[1];
  let text: string;
  try { text = new TextDecoder(name).decode(bytes); }
  catch { text = bytes.toString("utf8"); }
  const child = (node: Tree.ParentNode | undefined, tag: string) =>
    node?.childNodes.find((n): n is Tree.Element => "tagName" in n && n.tagName === tag);
  const head = child(child(parse(text), "html"), "head");
  const fields = new Map<string, string>();
  for (const tag of head?.childNodes ?? []) {
    if (!("tagName" in tag) || tag.tagName !== "meta") continue;
    const attr = (key: string) => tag.attrs.find(({ name }) => name === key)?.value;
    const key = (attr("property") || attr("name"))?.toLowerCase();
    const content = attr("content")?.trim().replace(/\s+/g, " ");
    if (key?.startsWith("og:") && content && !fields.has(key)) fields.set(key, content);
  }
  return fields;
}

async function preview(kind: string, target: URL, signal: AbortSignal, transport?: Transport): Promise<Preview> {
  if (kind === "embed") {
    const embed = findEmbed(target.href);
    if (!embed) return null;
    if (!embed.actor) return {};
    if (didPattern.test(embed.actor)) return { did: embed.actor };
    const api = new URL("https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle");
    api.searchParams.set("handle", embed.actor);
    const data = await readPublic(api, signal, new Set(["application/json"]), 16384, transport);
    if (!data) return null;
    const did = JSON.parse(data.bytes.toString("utf8"))?.did;
    return typeof did === "string" && didPattern.test(did) ? { did } : null;
  }
  if (kind === "image") {
    const image = imageData(await readPublic(target, signal, images, 8 * 1024 * 1024, transport));
    return image ? { image } : null;
  }
  const page = await readPublic(target, signal, pageTypes, 512 * 1024, transport, true);
  if (!page) return null;
  const fields = openGraph(page);
  const title = fields.get("og:title")?.slice(0, 240);
  const description = fields.get("og:description")?.slice(0, 500);
  const siteName = fields.get("og:site_name")?.slice(0, 120) ?? page.url.hostname;
  let image: string | undefined;
  const tried = new Set<string>();
  for (const name of ["og:image:secure_url", "og:image", "og:image:url"]) {
    const url = publicURL(fields.get(name) ?? "", page.url);
    if (!url || tried.has(url.href)) continue;
    tried.add(url.href);
    try { image = imageData(await readPublic(url, signal, thumbnails, 1024 * 1024, transport)); }
    catch { /* The title and description remain usable even if the image fails. */ }
    if (image || signal.aborted) break;
  }
  return title || description || image ? { title, description, siteName, image } : null;
}

export class ExternalPreviews {
  private cache = new Map<string, { until: number; value: Preview }>();
  private pending = new Map<string, Pending>();
  private listeners = new Set<ServerResponse>();

  constructor(private enabled: boolean, private transport?: Transport) {}

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      for (const request of this.pending.values()) request.controller.abort();
      this.pending.clear();
      this.cache.clear();
    }
    for (const response of this.listeners) response.write("data: " + enabled + "\n\n");
  }

  private remember(key: string, value: Preview) {
    this.cache.set(key, { until: Date.now() + (value ? 600_000 : 30_000), value });
    // Bound base64 storage as well as entry count when reading a document full of large images.
    let size = 0;
    for (const entry of this.cache.values()) size += entry.value?.image?.length ?? 0;
    for (const [oldest, entry] of this.cache) {
      if (this.cache.size <= 24 && size <= 32 * 1024 * 1024) break;
      size -= entry.value?.image?.length ?? 0;
      this.cache.delete(oldest);
    }
  }

  watch(response: ServerResponse) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: " + this.enabled + "\n\n");
    this.listeners.add(response);
    response.once("close", () => this.listeners.delete(response));
  }

  async read(kind: unknown, reference: unknown, response: ServerResponse) {
    if (!this.enabled) throw new HttpError(403, "外部プレビューは無効です。", "preview_disabled");
    if (typeof reference !== "string" || (kind !== "link" && kind !== "image" && kind !== "embed")) {
      throw new HttpError(400, "外部プレビューの要求を確認してください。", "preview_request");
    }
    const target = publicURL(reference);
    if (!target || response.destroyed) return null;
    const key = kind + " " + target.href;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      if (cached.until > Date.now()) {
        this.cache.set(key, cached);
        return cached.value;
      }
    }
    let request = this.pending.get(key);
    if (!request) {
      if (this.pending.size >= maxInFlight) throw new HttpError(503, "外部プレビューの取得中です。", "preview_busy");
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]);
      const result = preview(kind, target, signal, this.transport).catch(() => null).then((value) => {
        if (controller.signal.aborted) return null;
        this.pending.delete(key);
        this.remember(key, value);
        return value;
      });
      request = { controller, result, users: 0 };
      this.pending.set(key, request);
    }
    const active = request;
    active.users++;
    const release = () => {
      if (--active.users === 0 && this.pending.get(key) === active) {
        this.pending.delete(key);
        active.controller.abort();
      }
    };
    response.once("close", release);
    try { return await active.result; }
    finally { if (!response.destroyed) { response.off("close", release); release(); } }
  }
}
