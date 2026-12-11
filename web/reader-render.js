import MarkdownIt from "./markdown-it.js";
import { element, button } from "./shared.js";
import { changeDescription, changeRanges, deletionDescription, locateChange } from "./reader-diff.js";
import { externalLink, mediaImage, webURL } from "./reader-media.js";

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

function frontmatterEnd(lines) {
  const opener = lines[0]?.trimEnd();
  if (opener !== "---" && opener !== "+++") return 0;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index].trimEnd();
    if (line === opener || (opener === "---" && line === "...")) return index + 1;
  }
  return 0;
}

function renderCodeContent(lines, start, track) {
  const code = element("code");
  if (!track) {
    code.textContent = lines.join("\n");
    return code;
  }
  for (const [index, text] of lines.entries()) {
    if (index) code.append("\n");
    const row = element("span", "rendered-code-line", text);
    code.append(row);
    track(row, start + index);
  }
  return code;
}

function renderCodeBlock(token, start, end, track) {
  const fenced = token.type === "fence";
  const codeLines = token.content ? token.content.replace(/\n$/, "").split("\n") : [];
  const codeStart = start + Number(fenced);
  const pre = element("pre", "document-code");
  pre.setAttribute("aria-label", token.info.trim() || "コード");
  if (track && fenced) {
    const opening = element("span", "rendered-fence-anchor");
    pre.append(opening);
    track(opening, start);
  }
  pre.append(renderCodeContent(codeLines, codeStart, track));
  if (track && fenced && codeStart + codeLines.length < end) {
    const closing = element("span", "rendered-fence-anchor closing");
    pre.append(closing);
    track(closing, end - 1);
  }
  return pre;
}

function resolveLink(value, fromPath, resolveLocalPath = false) {
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    const url = webURL(value);
    return url ? { external: url.href } : null;
  }
  let path, fragment;
  const separator = value.indexOf("#");
  try {
    path = decodeURIComponent(separator === -1 ? value : value.slice(0, separator));
    fragment = separator === -1 ? "" : decodeURIComponent(value.slice(separator + 1));
  } catch { return null; }
  if (separator === 0) return { fragment };
  if (path.startsWith("//") || /[\x00-\x1f\x7f]/u.test(path)) return null;
  const windowsDrive = /^[a-z]:[\\/]/i.test(path);
  if (windowsDrive) return resolveLocalPath ? { localPath: path, fragment } : null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.includes("\\")) return null;
  const posixAbsolute = path.startsWith("/") && path !== "/" && path.slice(1).replace(/\/$/, "").split("/")
    .every((part) => part && part !== "." && part !== "..");
  if (resolveLocalPath && path.startsWith("~/")) return { localPath: path, fragment };
  const localPath = resolveLocalPath && posixAbsolute ? path : null;
  const parts = path.startsWith("/") ? [] : fromPath.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return { path: parts.join("/"), fragment, directory: path.endsWith("/"), localPath };
}

function singleHTMLElement(markup) {
  if (markup.length > 32768) return null;
  const template = element("template");
  // Use an inert template to read attributes. Only freshly created nodes enter the Reader.
  template.innerHTML = markup;
  const children = Array.from(template.content.childNodes).filter((node) =>
    node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  return children.length === 1 && children[0].nodeType === Node.ELEMENT_NODE ? children[0] : null;
}

function linkElement(value, context, title) {
  const resolved = resolveLink(value, context.path, Boolean(context.openLocalLink));
  const link = resolved?.external ? externalLink(resolved.external) :
    resolved && (!resolved.path || context.open) ? button("", "inline-file-link", () => {
      const follow = (options) => {
        if (resolved.path) return context.open(resolved.path, false, resolved.fragment, { directory: resolved.directory, ...options });
        context.anchor(resolved.fragment);
      };
      if (resolved.localPath) context.openLocalLink(resolved.localPath, resolved.fragment, resolved.path ? follow : null);
      else follow();
    }) : null;
  if (link && title) link.title = title;
  return link;
}

function imageNode(src, alt, title, context, href) {
  const resolved = src && resolveLink(src, context.path);
  if (context.media && resolved?.path) {
    return mediaImage({ alt, title, path: resolved.path, open: context.open,
      link: href && linkElement(href, context) }, context.media);
  }
  const label = element("span", "document-image-label", alt ? "画像 「" + alt + "」" : "画像");
  if (resolved?.path && context.open) label.append(" ", button("開く", "inline-file-link", () => context.open(resolved.path)));
  if (context.media && resolved?.external) label.append(" ", externalLink(resolved.external, "画像を開く"));
  return label;
}

function htmlImage(node, context, href) {
  return imageNode(node.getAttribute("src") || "", node.getAttribute("alt") || "", node.getAttribute("title"), context, href);
}

const inlineFormats = { em_open: "em", strong_open: "strong", s_open: "del" };
const passiveInlineTags = new Set("b code del em i kbd mark s samp small strong sub sup u var".split(" "));
const rawTag = /^<(\/?)([a-z][a-z0-9-]*)(?=[\s/>])/i;

function inlineText(tokens) {
  return tokens.map((token) => {
    if (token.children) return inlineText(token.children);
    if (["text", "code_inline", "reader_ruby"].includes(token.type)) return token.content;
    return token.type === "softbreak" || token.type === "hardbreak" ? " " : "";
  }).join("");
}

function markdownImage(token, context, href) {
  return imageNode(token.attrGet("src"), inlineText(token.children), token.attrGet("title") || "", context, href);
}

function appendInline(target, tokens, context, lineBreaks) {
  const stack = [{ node: target, close: null }];
  function open(parent, child, close) {
    if (child) parent.append(child);
    stack.push({ node: child || parent, close });
  }
  function close(kind) {
    const index = stack.findLastIndex((frame) => frame.close === kind);
    if (index < 1) return false;
    stack.length = index;
    return true;
  }
  for (let index = 0; index < tokens.length; index++) {
    const { node } = stack.at(-1);
    const token = tokens[index];
    if (token.type === "text") node.append(token.content);
    else if (token.type === "softbreak" || token.type === "hardbreak") {
      const delimiter = token.type === "hardbreak" ? element("br") : document.createTextNode("\n");
      node.append(delimiter);
      lineBreaks?.push(delimiter);
    } else if (token.type === "task_checkbox") {
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = token.meta.checked;
      checkbox.disabled = true;
      checkbox.setAttribute("aria-label", checkbox.checked ? "完了" : "未完了");
      node.append(checkbox, " ");
    } else if (token.type === "code_inline") node.append(element("code", "", token.content));
    else if (token.type === "reader_ruby") {
      const ruby = element("ruby", "", token.content);
      ruby.append(element("rt", "", token.meta.reading));
      node.append(ruby);
    } else if (token.type === "image") node.append(markdownImage(token, context));
    else if (Object.hasOwn(inlineFormats, token.type)) {
      open(node, element(inlineFormats[token.type]), token.type.replace(/_open$/, "_close"));
    } else if (token.type === "link_open") {
      const href = token.attrGet("href");
      if (tokens[index + 1]?.type === "image" && tokens[index + 2]?.type === "link_close") {
        node.append(markdownImage(tokens[index + 1], context, href));
        index += 2;
      } else open(node, linkElement(href, context, token.attrGet("title")), "link_close");
    } else if (token.nesting === -1) close(token.type);
    else if (token.type === "html_inline") {
      const markup = token.content;
      if (markup.startsWith("<!--")) continue;
      const match = rawTag.exec(markup);
      const tag = match?.[2].toLowerCase();
      if (match?.[1]) {
        if (!close("html:" + tag)) node.append(markup);
      } else if (tag === "br" || tag === "wbr") node.append(element(tag));
      else if (passiveInlineTags.has(tag) && stack.length < 64) open(node, element(tag), "html:" + tag);
      else if (context.media && tag === "img") {
        const image = singleHTMLElement(markup);
        if (image?.localName === "img") node.append(htmlImage(image, context));
        else node.append(markup);
      } else if (context.media && tag === "a" && stack.length < 64) {
        const anchor = singleHTMLElement(markup);
        const href = anchor?.getAttribute("href");
        if (href == null) { node.append(markup); continue; }
        const next = tokens[index + 1], after = tokens[index + 2];
        const image = next?.type === "html_inline" && /^<img(?:\s|\/?>)/i.test(next.content)
          && after?.type === "html_inline" && /^<\/a\s*>$/i.test(after.content)
          && singleHTMLElement(next.content);
        if (image?.localName === "img") {
          node.append(htmlImage(image, context, href));
          index += 2;
        } else open(node, linkElement(href, context, anchor.getAttribute("title")), "html:a");
      } else node.append(markup);
    }
  }
}

function standaloneMedia({ content, children }, context) {
  if (!context.media || content.length > 32768 || content.includes("\n")) return null;
  const text = content.trim();
  let href = /^https?:\/\/[^\s<>]+$/i.test(text) ? text : null;
  let label = "";
  if (children[0]?.type === "link_open" && children.at(-1)?.type === "link_close" &&
    !children.slice(1, -1).some((token) => ["link_open", "image", "html_inline"].includes(token.type))) {
    href = children[0].attrGet("href");
    label = inlineText(children.slice(1, -1));
  } else if (/^<a(?:\s|>)/i.test(text)) {
    const anchor = singleHTMLElement(text);
    if (anchor?.localName !== "a" || anchor.querySelector("img")) return null;
    href = anchor.getAttribute("href");
    label = anchor.textContent.trim();
  }
  const target = href && webURL(href);
  if (!target) return null;
  const paragraph = element("p");
  paragraph.append(externalLink(target, label || target.href));
  return paragraph;
}

// Keep the Reader's bounded media blocks intact even when they contain blank
// lines, or when another Markdown block immediately follows their closing tag.
function readMediaBlock(state, start, end, silent) {
  if (!state.env.media || state.sCount[start] - state.blkIndent >= 4) return false;
  const at = (line) => state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
  const match = /^<(figure)(?=[\s/>])/i.exec(at(start));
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

function renderMediaBlock(html, context) {
  if (html?.localName === "img") {
    const paragraph = element("p");
    paragraph.append(htmlImage(html, context));
    return paragraph;
  }
  if (html?.localName === "figure") {
    const figure = element("figure", "document-figure");
    for (const child of html.children) {
      if (child.localName === "img") figure.append(htmlImage(child, context));
      if (child.localName === "a" && child.firstElementChild?.localName === "img") {
        figure.append(htmlImage(child.firstElementChild, context, child.getAttribute("href")));
      }
      if (child.localName === "figcaption") figure.append(element("figcaption", "", child.textContent));
    }
    return figure.querySelector(".document-image, .document-image-label") ? figure : null;
  }
  return null;
}

function renderHtmlBlock(token, context) {
  let text = token.content.trim();
  while (text.startsWith("<!--")) {
    const end = text.indexOf("-->");
    text = end === -1 ? "" : text.slice(end + 3).trimStart();
  }
  if (!text) return null;
  const node = context.media && (token.type === "reader_media" || /^<img(?=[\s/>])/i.test(text)) &&
    renderMediaBlock(singleHTMLElement(text), context);
  return node || element("p", "document-literal-html", text);
}

function markChange(node, range, first, last) {
  node.dataset.gitStatus = range.kind;
  const start = Math.max(range.start, first), end = Math.min(range.end, last);
  node.dataset.sourceLine = String(start);
  node.setAttribute("aria-description", changeDescription(range.kind, start, end));
}

function sourceDeletion(after, count) {
  const node = element("div", "git-deletion source-deletion", "−" + count + "行");
  node.dataset.gitStatus = "deleted";
  node.dataset.sourceLine = String(after);
  node.title = deletionDescription(after, count);
  node.setAttribute("aria-label", node.title);
  return node;
}

function gutterMarker(gutter, kind, first, last, description) {
  const marker = element("span", "rendered-diff-marker");
  marker.dataset.gitStatus = kind;
  marker.dataset.sourceLine = String(first);
  marker.dataset.sourceEndLine = String(last);
  marker.title = description;
  marker.setAttribute("role", "img");
  marker.setAttribute("aria-label", description);
  marker.hidden = true;
  gutter.append(marker);
  return marker;
}

function measureRow({ node, breaks }, origin) {
  let target = node;
  if (breaks) {
    const [before, after] = breaks;
    target = document.createRange();
    if (before) target.setStartAfter(before);
    else target.setStart(node, 0);
    if (after) target.setEndAfter(after);
    else target.setEnd(node, node.childNodes.length);
  }
  const inline = breaks || node.classList.contains("rendered-code-line");
  const lineHeight = inline ? Number.parseFloat(getComputedStyle(node).lineHeight) || 0 : 0;
  let top = Infinity, bottom = -Infinity;
  for (const rect of target.getClientRects()) {
    if (!rect.height) continue;
    const leading = Math.max(0, lineHeight - rect.height) / 2;
    top = Math.min(top, rect.top - origin - leading);
    bottom = Math.max(bottom, rect.bottom - origin + leading);
  }
  return Number.isFinite(top) ? { top: Math.max(0, top), bottom } : null;
}

function markRenderedChanges(article, rows, diff, lineCount, hiddenLines, signal) {
  const gutter = element("div", "rendered-diff-gutter");
  gutter.setAttribute("role", "group");
  gutter.setAttribute("aria-label", "Git の差分");
  const changes = [], deletions = [];
  let cursor = 0;
  for (const { first, last, kind } of changeRanges(diff, hiddenLines + 1, lineCount)) {
    while (cursor < rows.length && rows[cursor].last < first) cursor++;
    let end = cursor;
    while (end < rows.length && rows[end].first <= last) end++;
    if (cursor === end) continue;
    const label = changeDescription(kind, first, last);
    changes.push({ marker: gutterMarker(gutter, kind, first, last, label), rows: rows.slice(cursor, end) });
  }
  cursor = 0;
  for (const [after, count] of diff.deletions) {
    if (after > lineCount) break;
    if (after < hiddenLines) continue;
    while (cursor < rows.length && rows[cursor].first <= after) cursor++;
    deletions.push({
      marker: gutterMarker(gutter, "deleted", after, after, deletionDescription(after, count)),
      before: rows[cursor - 1], after: rows[cursor],
    });
  }
  if (!gutter.childElementCount) return;
  article.classList.add("with-rendered-diff");
  article.append(gutter);

  let frame = 0;
  function measure() {
    frame = 0;
    if (!article.isConnected) return;
    const origin = gutter.getBoundingClientRect().top;
    const measured = new Map();
    function bounds(row) {
      if (!row) return null;
      if (!measured.has(row)) measured.set(row, measureRow(row, origin));
      return measured.get(row);
    }
    const bands = [], missing = [];
    for (const change of changes) {
      let top = Infinity, bottom = -Infinity;
      for (const row of change.rows) {
        const box = bounds(row);
        if (!box) continue;
        top = Math.min(top, box.top);
        bottom = Math.max(bottom, box.bottom);
      }
      if (Number.isFinite(top)) bands.push({ marker: change.marker, top, bottom });
      else missing.push(change.marker);
    }
    // Markdown can fold several source lines onto one visual row.
    // Keep their colors visible in source order within that shared space.
    for (let index = 1; index < bands.length; index++) {
      const previous = bands[index - 1], current = bands[index];
      const start = Math.max(previous.top, current.top);
      const end = Math.min(previous.bottom, current.bottom);
      if (end <= start) continue;
      previous.bottom = current.top = (start + end) / 2;
    }
    const deletionPositions = deletions.map(({ marker, before, after }) => {
      const bottom = bounds(before)?.bottom, top = bounds(after)?.top;
      const position = bottom === undefined ? top ?? Number.parseFloat(getComputedStyle(article).paddingBlockStart)
        : top === undefined || top < bottom ? bottom : (top + bottom) / 2;
      return { marker, position };
    });
    for (const marker of missing) marker.hidden = true;
    for (const { marker, top, bottom } of bands) {
      marker.style.top = top + "px";
      marker.style.height = bottom - top + "px";
      marker.hidden = false;
    }
    for (const { marker, position } of deletionPositions) {
      marker.style.top = position + "px";
      marker.hidden = false;
    }
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(measure);
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(article);
  article.addEventListener("load", schedule, { capture: true, signal });
  signal?.addEventListener("abort", () => { observer.disconnect(); cancelAnimationFrame(frame); }, { once: true });
  schedule();
}

const blockTags = {
  blockquote_open: "blockquote", bullet_list_open: "ul", ordered_list_open: "ol", list_item_open: "li",
  table_open: "table", thead_open: "thead", tbody_open: "tbody", tr_open: "tr", th_open: "th", td_open: "td",
};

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

function renderTextBlock(token, inline, frame, context, start, end) {
  const heading = token.type === "heading_open";
  const tag = token.hidden ? "span" : token.tag;
  const task = inline.children[0]?.type === "task_checkbox";
  const media = !heading && !task && (frame.posts || frame.node === context.article)
    && standaloneMedia(inline, context);
  if (media) {
    frame.node.append(media);
    context.track?.(media, start, end);
    return;
  }
  const text = element(tag, frame.node.tagName === "LI" && !heading ? "document-list-line" : "");
  const inlineLines = inline.map ? inline.map[1] - inline.map[0] : 1;
  const lineBreaks = context.track && inlineLines > 1 ? [] : null;
  appendInline(text, inline.children, context, lineBreaks);
  if (heading) {
    text.id = "document-heading-" + start;
    text.tabIndex = -1;
    let label = text;
    if (text.querySelector("ruby")) {
      label = text.cloneNode(true);
      for (const reading of label.querySelectorAll("ruby > rt")) reading.remove();
    }
    const title = label.textContent.replace(/\s+/g, " ").trim();
    const slug = title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-");
    context.outline.push({ id: text.id, slug, title, level: Number(tag[1]) });
  }
  frame.node.append(text);
  if (lineBreaks?.length === inlineLines - 1) {
    // Some inline constructs consume a newline as syntax. Keep their block
    // mapping when the parser's visible breaks do not identify each line.
    for (let index = 0; index < inlineLines; index++) {
      const last = index === inlineLines - 1 ? end : start + index + 1;
      context.track(text, start + index, last, [lineBreaks[index - 1], lineBreaks[index]]);
    }
  } else context.track?.(text, start, end);
}

function renderTokens(tokens, offset, context) {
  const frames = [{ node: context.article }];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const frame = frames.at(-1);
    const { node: parent } = frame;
    const start = token.map ? token.map[0] + offset : 0;
    const end = token.map ? token.map[1] + offset : 0;
    if (token.type === "paragraph_open" || token.type === "heading_open") {
      renderTextBlock(token, tokens[index + 1], frame, context, start, end);
      index += 2;
    } else if (token.type === "inline") appendInline(parent, token.children, context);
    else if (token.type === "fence" || token.type === "code_block") {
      parent.append(renderCodeBlock(token, start, end, context.track));
    } else if (token.type === "html_block" || token.type === "reader_media" || token.type === "hr") {
      const node = token.type === "hr" ? element("hr") : renderHtmlBlock(token, context);
      if (node) {
        parent.append(node);
        context.track?.(node, start, end);
      }
    } else if (Object.hasOwn(blockTags, token.type)) {
      const tag = blockTags[token.type];
      const node = element(tag);
      if (tag === "ol" && token.attrGet("start") !== null) node.start = Number(token.attrGet("start"));
      if (tag === "th") node.scope = "col";
      if (tag === "td" || tag === "th") {
        const align = /^text-align:(left|center|right)$/.exec(token.attrGet("style"));
        if (align) node.dataset.align = align[1];
      }
      if (tag === "table") {
        const wrapper = element("div", "document-table");
        wrapper.append(node);
        parent.append(wrapper);
      } else parent.append(node);
      if (tag === "tr") context.track?.(node, start, parent.tagName === "THEAD" ? end + 1 : end);
      if (tag === "li" && tokens[index + 1]?.type === "list_item_close") context.track?.(node, start);
      frames.push({ node });
    } else if (token.nesting === -1) frames.pop();
  }
}

export function markdown(source, path, open, { diff = null, showFrontmatter = false, media = null,
  sourceHint = true, signal, openLocalLink = null } = {}) {
  const article = element("article", "document");
  const outline = [];
  const rows = [];
  const track = diff?.ranges.length || diff?.deletions.size
    ? (node, start, end = start + 1, breaks) => rows.push({ node, first: start + 1, last: end, breaks }) : null;
  const context = {
    article, outline, path, open, media, track, openLocalLink,
    anchor(fragment) {
      const anchor = outline.find((entry) => entry.slug === fragment || entry.id === fragment);
      const node = anchor && article.querySelector("#" + anchor.id);
      node?.scrollIntoView({ block: "start" });
      node?.focus({ preventScroll: true });
    }
  };
  const allLines = logicalLines(source);
  const lines = allLines.slice(0, 10000);
  const bodyStart = frontmatterEnd(allLines);
  if (showFrontmatter && bodyStart) {
    const header = element("pre", "document-code document-frontmatter");
    header.setAttribute("aria-label", "フロントマター");
    header.append(renderCodeContent(lines.slice(0, bodyStart), 0, track));
    article.append(header);
  }
  const body = lines.slice(bodyStart);
  if (body.length) renderTokens(parser.parse(body.join("\n") + "\n", { media: Boolean(media) }), bodyStart, context);
  if (track) markRenderedChanges(article, rows, diff, lines.length, showFrontmatter ? 0 : bodyStart, signal);
  if (lines.length < allLines.length) {
    const notice = "Rendered は先頭10,000行まで表示しています。" + (sourceHint ? "Source で続きを確認できます。" : "");
    article.append(element("p", "preview-notice", notice));
  }
  return { node: article, outline };
}

function sourceMarkers(diff, lineCount) {
  if (!diff) return [];
  const extent = Math.max(1, lineCount);
  // Source is shown in pages. Anchor the overview to the full source file.
  const markers = changeRanges(diff, 1, lineCount).map(({ kind, first, last }) => ({
    kind, first, last, start: (first - 1) / extent, end: last / extent,
    label: changeDescription(kind, first, last),
  }));
  for (const [after, count] of diff.deletions) {
    if (after > lineCount) continue;
    markers.push({
      kind: "deleted", first: after, last: after, start: after / extent, end: after / extent,
      label: deletionDescription(after, count),
    });
  }
  return markers;
}

export function sourceView(source, diff = null, previousDisplay) {
  const wrap = element("div", "source-view");
  const code = element("div", "source-lines");
  code.setAttribute("aria-label", "原文");
  const lines = logicalLines(source);
  const pageSize = 2000;
  const display = { start: 0, end: Math.min(lines.length, pageSize), ...previousDisplay };
  const changedRows = new Map(), deletionRows = new Map();
  const previous = button("前の行を表示", "secondary source-previous", prependLines);
  const next = button("続きを表示", "secondary source-more", appendLines);
  const progress = element("p", "preview-notice");

  function renderLines(start, end) {
    const rows = document.createDocumentFragment();
    function addDeletion(after) {
      const count = diff?.deletions.get(after);
      if (!count) return;
      const node = sourceDeletion(after, count);
      deletionRows.set(after, node);
      rows.append(node);
    }
    if (!start) addDeletion(0);
    for (let index = start; index < end; index++) {
      const row = element("div", "source-line");
      const line = index + 1;
      const number = element("span", "line-number", line);
      number.setAttribute("aria-hidden", "true");
      const range = locateChange(diff, line);
      if (range) {
        row.classList.add("source-diff-marker");
        markChange(row, range, line, line);
        changedRows.set(line, row);
      }
      row.append(number, element("code", "", lines[index])); rows.append(row);
      addDeletion(line);
    }
    return rows;
  }

  function updateControls() {
    const { start, end } = display;
    previous.hidden = start === 0;
    next.hidden = end === lines.length;
    progress.hidden = previous.hidden && next.hidden;
    const shown = start ? (start + 1).toLocaleString("ja-JP") + "〜" + end.toLocaleString("ja-JP") + "行目"
      : end.toLocaleString("ja-JP") + "行";
    progress.textContent = lines.length.toLocaleString("ja-JP") + "行のうち " + shown + "を表示しています。全文コピーは原文全体を対象にします。";
  }

  function appendLines() {
    if (display.end === lines.length) return;
    const end = Math.min(lines.length, display.end + pageSize);
    code.append(renderLines(display.end, end));
    display.end = end;
    updateControls();
  }

  function prependLines() {
    if (!display.start) return;
    const start = Math.max(0, display.start - pageSize);
    code.prepend(renderLines(start, display.start));
    display.start = start;
    updateControls();
  }

  function showPage(start, end) {
    changedRows.clear();
    deletionRows.clear();
    code.replaceChildren(renderLines(start, end));
    if (!lines.length) code.append(element("p", "empty-message", "空のファイルです。"));
    display.start = start;
    display.end = end;
    updateControls();
  }

  function reveal({ kind, first }) {
    const targets = kind === "deleted" ? deletionRows : changedRows;
    if (!targets.has(first)) {
      // Jump directly to a bounded page instead of expanding all preceding lines.
      const start = Math.floor(Math.max(0, first - 1) / pageSize) * pageSize;
      showPage(start, Math.min(lines.length, start + pageSize));
    }
    return targets.get(first);
  }

  showPage(display.start, display.end);
  wrap.append(previous, code, progress, next);
  return { node: wrap, markers: sourceMarkers(diff, lines.length), display, reveal };
}

export function htmlPreview(source, title) {
  const parsed = element("template");
  parsed.innerHTML = source;
  const accepted = new Set("a abbr address article aside b blockquote br caption code col colgroup dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img li main mark ol p pre section small span strong sub summary sup table tbody td th thead time tr u ul".split(" "));
  const attributes = new Set("class id title colspan rowspan scope open lang dir role aria-label".split(" "));
  let nodeCount = 0;
  let shortened = false;
  function clean(node, depth = 0) {
    if (++nodeCount > 20000 || depth > 64) { shortened = true; return null; }
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent);
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "META", "LINK", "BASE", "SVG", "MATH"].includes(node.tagName)) return null;
    if (!accepted.has(node.localName)) {
      const fragment = document.createDocumentFragment();
      for (const child of node.childNodes) { const safe = clean(child, depth + 1); if (safe) fragment.append(safe); }
      return fragment;
    }
    if (node.localName === "img") return element("span", "", node.getAttribute("alt") ? "[画像 「" + node.getAttribute("alt") + "」]" : "[画像]");
    const safe = element(node.localName);
    for (const attr of node.attributes) if (attributes.has(attr.name) && attr.value.length < 1024) safe.setAttribute(attr.name, attr.value);
    for (const child of node.childNodes) { const value = clean(child, depth + 1); if (value) safe.append(value); }
    return safe;
  }
  const body = element("div");
  for (const child of parsed.content.childNodes) { const safe = clean(child); if (safe) body.append(safe); }
  const iframe = element("iframe", "html-preview");
  iframe.title = title + " の静的プレビュー";
  iframe.setAttribute("sandbox", "");
  iframe.referrerPolicy = "no-referrer";
  iframe.srcdoc = '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; form-action &#39;none&#39;; base-uri &#39;none&#39;"><meta name="referrer" content="no-referrer"></head><body>' + body.innerHTML + '</body></html>';
  const area = element("div", "html-preview-wrap");
  area.append(element("p", "preview-notice", "スクリプトと外部読込を無効にしたプレビュー"), iframe);
  if (shortened) area.prepend(element("p", "preview-notice", "文書が大きいため、プレビューの表示上限まで表示しています。Source で原文を確認できます。"));
  return area;
}
