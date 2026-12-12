import { button, element } from "./shared.js";
import { didPattern, imageURL } from "./reader-markdown.js";

const xOrigin = "https://platform.twitter.com";
const blueskyOrigin = "https://embed.bsky.app";

export function externalLink(url, label) {
  const link = element("a", "", label);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

export function documentMedia(readImage, signal, readExternal = null) {
  const pending = new WeakMap();
  const reads = new Map();
  async function fetchOnce(kind, reference) {
    for (const delay of [0, 350, 1000, 2000, 3000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (signal.aborted) break;
      try { return (await readExternal(kind, reference, signal)).preview; }
      catch (error) { if (error.code !== "preview_busy") break; }
    }
    return null;
  }
  function retrieve(kind, reference) {
    const key = kind + " " + reference;
    if (!reads.has(key)) {
      reads.set(key, fetchOnce(kind, reference).finally(() => reads.delete(key)));
    }
    return reads.get(key);
  }
  let observer;
  signal.addEventListener("abort", () => observer?.disconnect(), { once: true });
  return {
    signal,
    readImage, readExternal: readExternal && retrieve,
    loadWhenVisible(node, load) {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || signal.aborted) continue;
          observer.unobserve(entry.target);
          const request = pending.get(entry.target);
          pending.delete(entry.target);
          request?.();
        }
      }, { rootMargin: "240px 0px" });
      pending.set(node, load);
      observer.observe(node);
    },
  };
}

export function mediaImage({ alt, title, path, url, open, link }, media) {
  const wrap = element("span", "document-image");
  const status = element("span", "document-image-label", alt ? "画像 「" + alt + "」" : "画像");
  const image = element("img");
  image.alt = alt;
  if (title) image.title = title;
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  wrap.append(status);
  function unavailable() {
    status.textContent = alt ? alt + " · 画像を読み込めませんでした" : "画像を読み込めませんでした";
    if (url) status.append(" ", externalLink(url, "画像を開く"));
    if (path && open) status.append(" ", button("ファイルを開く", "inline-file-link", () => open(path)));
    wrap.replaceChildren(status);
  }
  media.loadWhenVisible(wrap, async () => {
    const src = path ? media.readImage(path) : (await media.readExternal("image", url.href))?.image;
    if (media.signal.aborted) return;
    if (!src || (url && !/^data:image\/(?:png|apng|jpeg|gif|webp|avif|svg\+xml);base64,/.test(src))) { unavailable(); return; }
    image.addEventListener("error", unavailable, { once: true, signal: media.signal });
    image.addEventListener("load", () => {
      if (link) link.append(image);
      wrap.replaceChildren(link || image);
    }, { once: true, signal: media.signal });
    image.src = src;
  });
  return wrap;
}

export function renderLinkPreview(url, label, media) {
  const paragraph = element("p");
  const link = externalLink(url, label || url.href);
  paragraph.append(link);
  const previewURL = imageURL(url.href);
  if (!previewURL) return paragraph;
  media.loadWhenVisible(paragraph, async () => {
    const preview = await media.readExternal("link", previewURL.href);
    if (!preview || media.signal.aborted) return;
    const details = element("span", "document-link-details");
    details.append(element("strong", "document-link-title", preview.title || label || url.href));
    if (preview.description) details.append(element("span", "document-link-description", preview.description));
    const site = preview.siteName && preview.siteName.toLowerCase() !== url.hostname
      ? preview.siteName + " · " + url.hostname : url.hostname;
    details.append(element("span", "document-link-site", site));
    link.classList.add("document-link-preview");
    link.replaceChildren(details);
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(preview.image)) {
      const image = element("img", "document-link-image");
      image.alt = "";
      image.decoding = "async";
      image.addEventListener("error", () => image.remove(), { once: true, signal: media.signal });
      image.src = preview.image;
      link.prepend(image);
    }
  });
  return paragraph;
}

function followPostHeight(frame, src, signal, unavailable) {
  const resize = (event) => {
    if (event.origin !== src.origin || event.source !== frame.contentWindow) return;
    const data = event.data;
    let height;
    if (src.origin === blueskyOrigin && data?.id === src.searchParams.get("id")) height = data.height;
    if (src.origin === xOrigin) {
      const message = data?.["twttr.embed"];
      if (message?.method === "twttr.private.resize") height = message.params?.[0]?.height;
      if (message?.method === "twttr.private.no_results") unavailable();
    }
    if (Number.isFinite(height) && height > 0) frame.height = String(Math.min(2000, Math.ceil(height)));
  };
  window.addEventListener("message", resize, { signal });
}

export function renderEmbed(embed, label, media) {
  if (!media.readExternal) {
    const paragraph = element("p");
    paragraph.append(externalLink(embed.href, label || embed.href));
    return paragraph;
  }
  const { signal } = media;
  const video = embed.kind === "video";
  const card = element("div", "document-embed " + (video ? "document-video" : "document-post"));
  const actions = element("div", "document-embed-actions");
  const title = video ? "YouTube プレーヤー" : embed.provider + " の投稿";
  const status = element("span", "document-embed-status");
  status.setAttribute("role", "status");
  const frame = element("iframe", "document-embed-frame");
  frame.title = label && label !== embed.href ? title + " · " + label : title;
  frame.loading = "lazy";
  frame.referrerPolicy = video ? "strict-origin-when-cross-origin" : "no-referrer";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox");
  function unavailable() {
    status.textContent = "埋め込みを読み込めませんでした。";
    frame.remove();
    card.classList.add("document-embed-unavailable");
  }
  function showFrame(src) {
    if (signal.aborted) return;
    if (!video) {
      frame.height = "480";
      followPostHeight(frame, src, signal, unavailable);
    }
    frame.src = src;
    card.append(frame);
  }
  if (video) {
    // Keep the player in charge of entering and exiting the same fullscreen session.
    frame.allow = "fullscreen; encrypted-media; picture-in-picture";
    frame.allowFullscreen = true;
  }
  const link = externalLink(embed.href, label && !/^https?:\/\//i.test(label) ? label
    : video ? "YouTube で開く" : embed.provider + " で元の投稿を開く");
  if (label && !/^https?:\/\//i.test(label)) link.title = video ? "YouTube で開く" : embed.provider + " で元の投稿を開く";
  actions.append(link, status);
  card.append(actions);
  media.loadWhenVisible(card, async () => {
    const permission = await media.readExternal("embed", embed.href);
    if (signal.aborted) return;
    if (!permission) { unavailable(); return; }
    const dark = getComputedStyle(card).colorScheme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches;
    if (embed.src) {
      if (!video) embed.src.searchParams.set("theme", dark ? "dark" : "light");
      showFrame(embed.src);
    } else if (didPattern.test(permission.did)) {
      const src = new URL("/embed/" + permission.did + "/app.bsky.feed.post/" + embed.record, blueskyOrigin);
      src.searchParams.set("id", crypto.randomUUID());
      src.searchParams.set("colorMode", dark ? "dark" : "light");
      showFrame(src);
    } else unavailable();
  });
  signal.addEventListener("abort", () => frame.remove(), { once: true });
  return card;
}
