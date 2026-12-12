import MarkdownIt from "./markdown-it.js";
const youtubeOrigin = "https://www.youtube-nocookie.com";
const xOrigin = "https://platform.twitter.com";
const imagePath = /\.(?:apng|avif|gif|jpe?g|png|svg|webp)$/i;
export const didPattern = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+(?::[a-z0-9._~-]+)*)$/i;

export function webURL(value) {
  if (!/^https?:\/\//i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function imageURL(value) {
  const url = webURL(value);
  if (url?.protocol !== "https:" || url.port || !url.hostname.includes(".")
    || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
    || /\.(?:localhost|local)\.?$/i.test(url.hostname)) return null;
  return url;
}

export function standaloneImageURL(value) {
  const url = imageURL(value);
  return url && imagePath.test(url.pathname) ? url : null;
}

function startSeconds(url) {
  const time = url.searchParams.get("start") || url.searchParams.get("t") || url.hash.match(/^#t=(.*)$/)?.[1];
  const match = /^(?:(\d{1,6})|(?:(\d{1,4})h)?(?:(\d{1,5})m)?(?:(\d{1,6})s)?)$/.exec(time || "");
  return match ? Number(match[1] || 0) + Number(match[2] || 0) * 3600
    + Number(match[3] || 0) * 60 + Number(match[4] || 0) : 0;
}

export function findEmbed(value) {
  const url = webURL(value);
  if (!url || url.port) return null;
  const host = url.hostname;
  const path = url.pathname;
  let id;
  if (host === "youtu.be") id = /^\/([\w-]{11})\/?$/.exec(path)?.[1];
  if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host)) {
    id = path === "/watch" ? url.searchParams.get("v") : /^\/(?:embed|shorts|live)\/([\w-]{11})\/?$/.exec(path)?.[1];
  }
  if (["www.youtube-nocookie.com", "youtube-nocookie.com"].includes(host)) {
    id = /^\/embed\/([\w-]{11})\/?$/.exec(path)?.[1];
  }
  if (/^[\w-]{11}$/.test(id || "")) {
    const start = startSeconds(url);
    const src = new URL("/embed/" + id, youtubeOrigin);
    src.searchParams.set("playsinline", "1");
    if (start) src.searchParams.set("start", start);
    const href = new URL("https://www.youtube.com/watch?v=" + id);
    if (start) href.searchParams.set("t", start);
    return { provider: "YouTube", kind: "video", src, href: href.href };
  }
  if (["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].includes(host)) {
    const match = /^\/(i\/web|[a-z0-9_]{1,15})\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(path);
    if (match) {
      const src = new URL("/embed/Tweet.html", xOrigin);
      src.search = new URLSearchParams({ id: match[2], dnt: "true", lang: "ja" });
      return { provider: "X", kind: "post", src, href: "https://x.com/" + match[1] + "/status/" + match[2] };
    }
  }
  if (host === "bsky.app") {
    const match = /^\/profile\/([^/]+)\/post\/([a-z0-9_~.:-]{1,128})\/?$/i.exec(path);
    if (match && (didPattern.test(match[1]) || /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(match[1]))) {
      return { provider: "Bluesky", kind: "post", actor: match[1], record: match[2],
        href: "https://bsky.app/profile/" + match[1] + "/post/" + match[2] };
    }
  }
  return null;
}

const parser = MarkdownIt({ html: true, linkify: false, maxNesting: 64 });
const rubyAnnotation = /<ruby>([^<>\r\n]+)<rt>([^<>\r\n]+)<\/rt><\/ruby>/iy;
// Delivery authorizes a resource by the reference in the captured source.
parser.normalizeLink = (value) => value;
parser.block.ruler.before("html_block", "reader_media", readMediaBlock, {
  alt: ["paragraph", "reference", "blockquote"],
});
parser.inline.ruler.before("html_inline", "reader_ruby", readRuby);
parser.core.ruler.before("inline", "task_list_items", parseTaskListItems);

// Recognize a complete text-only annotation without importing document HTML.
function readRuby(state, silent) {
  rubyAnnotation.lastIndex = state.pos;
  const annotation = rubyAnnotation.exec(state.src);
  if (!annotation || rubyAnnotation.lastIndex > state.posMax) return false;
  if (!silent) {
    const [base, reading] = annotation.slice(1).map((text) =>
      text.replace(/&[#\da-z]+;/gi, state.md.utils.unescapeAll));
    const token = state.push("reader_ruby", "ruby", 0);
    token.content = base;
    token.meta = { reading };
  }
  state.pos = rubyAnnotation.lastIndex;
  return true;
}

export function logicalLines(source) {
  if (!source) return [];
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  if (/(?:\r\n|\r|\n)$/.test(source)) lines.pop();
  return lines;
}

export function frontmatterEnd(lines) {
  const opener = lines[0]?.trimEnd();
  if (opener !== "---" && opener !== "+++") return 0;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index].trimEnd();
    if (line === opener || (opener === "---" && line === "...")) return index + 1;
  }
  return 0;
}

// Keep the Reader's bounded media blocks intact even when they contain blank
// lines, or when another Markdown block immediately follows their closing tag.
function readMediaBlock(state, start, end, silent) {
  if (!state.env.media || state.sCount[start] - state.blkIndent >= 4) return false;
  const at = (line) => state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
  const match = /^<(figure|iframe|blockquote)(?=[\s/>])/i.exec(at(start));
  if (!match) return false;
  const closing = new RegExp("</" + match[1] + "\\s*>\\s*$", "i");
  let size = 0;
  for (let line = start; line < Math.min(end, start + 64); line++) {
    if (!state.isEmpty(line) && state.sCount[line] < state.blkIndent) break;
    size += state.eMarks[line] - state.bMarks[line] + 1;
    if (size > 32768) break;
    if (!closing.test(at(line))) continue;
    if (!silent) {
      const token = state.push("reader_media", "", 0);
      token.content = state.getLines(start, line + 1, state.blkIndent, true);
      token.map = [start, line + 1];
      state.line = line + 1;
    }
    return true;
  }
  return false;
}

export function parseTaskListItems({ tokens, Token }) {
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index];
    const item = tokens[index - 2];
    if (token.type !== "inline" || tokens[index - 1].type !== "paragraph_open" ||
      item.type !== "list_item_open") continue;
    const task = /^\[([ xX])\][ \t]+/.exec(token.content);
    if (!task) continue;
    const checkbox = new Token("task_checkbox", "input", 0);
    checkbox.meta = { checked: task[1] !== " " };
    item.attrJoin("class", "task-list-item");
    token.content = token.content.slice(task[0].length);
    token.children.push(checkbox);
  }
}

export function markdownTokens(lines, media) {
  return parser.parse(lines.join("\n") + "\n", { media });
}

// Top-level links and links occupying an entire quote paragraph are candidates.
export function standaloneLink({ content, children }) {
  if (content.length > 32768 || content.includes("\n")) return null;
  const text = content.trim();
  if (/^https?:\/\/[^\s<>]+$/i.test(text)) return text;
  if (children[0]?.type === "link_open" && children.at(-1)?.type === "link_close" &&
    !children.slice(1, -1).some((token) => ["link_open", "image", "html_inline"].includes(token.type))) {
    return children[0].attrGet("href");
  }
  return null;
}
