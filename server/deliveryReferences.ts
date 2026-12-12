import { parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { findEmbed, frontmatterEnd, logicalLines, markdownTokens, standaloneImageURL, standaloneLink,
  webURL } from "../web/reader-markdown.js";

type Token = {
  type: string; tag: string; content: string; children: Token[]; attrGet: (key: string) => string | null;
};

// Use the same Markdown tokenizer and display boundaries as the browser. Never search the
// raw document for URL substrings: code, comments and link labels are not authorization.
export function deliveryReferences(source: string) {
  const references = new Set<string>();
  function add(value: string | null, mode: "standalone" | "image" | "post" | "video") {
    if (!value || value.length > 4096) return;
    const url = webURL(value);
    if (!url) return;
    const embed = findEmbed(value);
    if (mode === "image") references.add("image " + url.href);
    else if (embed && (mode === "standalone" || mode === embed.kind)) references.add("embed " + embed.href);
    else if (mode === "standalone") references.add((standaloneImageURL(value) ? "image " : "link ") + url.href);
  }

  function html(markup: string, standalone: boolean, quote: boolean, block: boolean) {
    if (markup.length > 32768 || !/^<(?:a|img|figure|iframe|blockquote)(?=[\s/>])/i.test(markup)) return;
    const nodes = parseFragment(markup).childNodes.filter((n) => n.nodeName !== "#comment"
      && (!("value" in n) || n.value.trim()));
    const root = nodes[0];
    if (nodes.length !== 1 || !("tagName" in root)) return;
    const attr = (node: Tree.Element, key: string) => node.attrs.find((a) => a.name === key)?.value ?? null;
    const children = (node: Tree.Element) => node.childNodes.filter((n): n is Tree.Element => "tagName" in n);
    if (root.tagName === "img") add(attr(root, "src"), "image");
    if (root.tagName === "a" && (standalone || quote)) {
      add(attr(root, "href"), standalone ? "standalone" : "post");
    }
    if (!block) return;
    if (root.tagName === "iframe") add(attr(root, "src"), "video");
    if (root.tagName === "figure") {
      for (const child of children(root)) {
        const image = child.tagName === "a" ? children(child)[0] : child;
        if (image?.tagName === "img") add(attr(image, "src"), "image");
      }
    }
    if (root.tagName === "blockquote" && /(?:^|\s)(?:twitter-tweet|bluesky-embed|bluesky-post)(?:\s|$)/
        .test(attr(root, "class") ?? "")) {
      // The provider's permalink is the last matching anchor in the quote.
      const stack = children(root).reverse();
      let permalink;
      while (stack.length) {
        const node = stack.pop()!;
        if (node.tagName === "a") {
          const href = attr(node, "href");
          if (href && findEmbed(href)?.kind === "post") permalink = href;
        }
        stack.push(...children(node).reverse());
      }
      if (permalink) add(permalink, "post");
    }
  }

  const lines = logicalLines(source);
  const tokens: Token[] = markdownTokens(lines.slice(frontmatterEnd(lines), 10000), true);
  const parents: string[] = [];
  for (const token of tokens) {
    if (token.type.endsWith("_open")) parents.push(token.tag);
    if (token.type.endsWith("_close")) parents.pop();
    if (token.type === "reader_media") html(token.content.trim(), false, false, true);
    if (token.type === "html_block" && /^<img[\s/>]/i.test(token.content.trim())) {
      html(token.content.trim(), false, false, true);
    }
    if (token.type !== "inline") continue;
    const quote = parents.at(-2) === "blockquote" && parents.at(-1) === "p";
    if (quote || (parents.length === 1 && parents[0] === "p")) {
      add(standaloneLink(token), "standalone");
      if (/^<a[\s>]/i.test(token.content.trim()) && !token.children.some((child) => child.type === "image"
          || /^<img[\s>]/i.test(child.content))) html(token.content.trim(), true, quote, false);
    }
    for (const child of token.children) {
      if (child.type === "image") add(child.attrGet("src"), "image");
      if (child.type === "html_inline") html(child.content, false, quote, false);
      if (quote && child.type === "link_open") add(child.attrGet("href"), "post");
    }
  }
  return references;
}
