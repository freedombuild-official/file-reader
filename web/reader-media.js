import { button, element } from "./shared.js";

export function webURL(value) {
  if (!/^https?:\/\//i.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function externalLink(url, label) {
  const link = element("a", "", label);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

export function documentMedia(readImage, signal) {
  const pending = new WeakMap();
  let observer;
  signal.addEventListener("abort", () => observer?.disconnect(), { once: true });
  return {
    signal,
    readImage,
    loadWhenVisible(node, load) {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || signal.aborted) continue;
          observer.unobserve(entry.target);
          const request = pending.get(entry.target);
          pending.delete(entry.target);
          request?.();
        }
      });
      pending.set(node, load);
      observer.observe(node);
    },
  };
}

export function mediaImage({ alt, title, path, open, link }, media) {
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
    if (open) status.append(" ", button("ファイルを開く", "inline-file-link", () => open(path)));
    wrap.replaceChildren(status);
  }
  media.loadWhenVisible(wrap, () => {
    const url = media.readImage(path);
    if (!url) { unavailable(); return; }
    image.addEventListener("error", unavailable, { once: true, signal: media.signal });
    image.addEventListener("load", () => {
      if (link) link.append(image);
      wrap.replaceChildren(link || image);
    }, { once: true, signal: media.signal });
    image.src = url;
  });
  return wrap;
}
