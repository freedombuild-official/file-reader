import { button, element } from "./shared.js";

export function createTreePins(tree) {
  const pins = element("div", "tree-pins");
  pins.setAttribute("role", "group");
  pins.setAttribute("aria-label", "現在のフォルダー階層");
  pins.hidden = true;
  const clip = element("div", "tree-pins-clip");
  const track = element("div", "tree-pins-track");
  clip.append(track);
  pins.append(clip);
  const content = element("div", "tree-rows");
  tree.append(pins, content);
  let rows = [];
  let rowsChanged = true;
  let pinned = [];
  let jumpTarget;
  let frame;

  function pin(source) {
    const copy = button("", source.className, () => {
      jumpTarget = source;
      tree.scrollTop = source.offsetTop;
      source.focus({ preventScroll: true });
      schedule();
    });
    const name = source.querySelector(".entry-label").textContent;
    copy.dataset.path = source.dataset.path;
    copy.dataset.kind = "directory";
    if (source.dataset.gitStatus) copy.dataset.gitStatus = source.dataset.gitStatus;
    if (source.hasAttribute("data-missing")) copy.dataset.missing = "";
    if (source.dataset.ignored === "true") copy.dataset.ignored = "true";
    copy.setAttribute("aria-label", name + " の位置へ移動");
    copy.setAttribute("aria-description", source.getAttribute("aria-description"));
    copy.setAttribute("aria-haspopup", "menu");
    copy.style.setProperty("--depth", source.style.getPropertyValue("--depth"));
    copy.append(...[...source.children].map((child) => child.cloneNode(true)));
    return copy;
  }

  function refresh() {
    frame = undefined;
    if (rowsChanged) {
      rows = [...content.querySelectorAll(".tree-entry, .empty-message")]
        .filter((row) => !row.matches("details:not([open]) > .tree-children *"));
      rowsChanged = false;
    }
    const top = tree.scrollTop;
    // Directory sections can contain loading and empty rows. Their measured
    // positions still identify the branch crossing the top of the viewport.
    let start = 0;
    let end = rows.length;
    while (start < end) {
      const center = Math.floor((start + end) / 2);
      if (rows[center].offsetTop <= top) start = center + 1;
      else end = center;
    }
    const first = rows[start - 1];
    if (first !== jumpTarget) jumpTarget = undefined;
    const limit = Math.floor(tree.clientHeight / 2);
    let remaining = limit;
    const visible = [];
    if (first && first !== jumpTarget) {
      let parent = first.closest(".tree-children")?.previousElementSibling;
      while (parent && parent.offsetHeight && parent.offsetHeight <= remaining) {
        visible.push(parent);
        remaining -= parent.offsetHeight;
        parent = parent.closest(".tree-children")?.previousElementSibling;
      }
    }
    visible.reverse();
    if (visible.length !== pinned.length || visible.some((row, index) => row !== pinned[index])) {
      pinned = visible;
      track.replaceChildren(...pinned.map(pin));
      pins.hidden = !pinned.length;
    }
    track.style.setProperty("--tree-scroll-left", tree.scrollLeft + "px");
    tree.style.setProperty("--tree-pins-height", limit - remaining + "px");
  }

  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(refresh);
  }

  function reveal(row, focus) {
    if (!tree.clientHeight) return;
    const top = tree.scrollTop;
    const height = tree.clientHeight;
    if (row.offsetTop < top + clip.offsetHeight || row.offsetTop + row.offsetHeight > top + height) {
      const inset = Math.min(Math.floor(height / 2), Math.max(0, height - row.offsetHeight));
      tree.scrollTop = row.offsetTop - inset;
    }
    const left = tree.getBoundingClientRect().left + tree.clientLeft;
    const iconLeft = row.querySelector(".tree-item-icon").getBoundingClientRect().left;
    const labelRight = row.querySelector(".entry-label").getBoundingClientRect().right;
    tree.scrollLeft += Math.min(iconLeft - left, Math.max(0, labelRight - left - tree.clientWidth));
    if (focus) row.focus({ preventScroll: true });
    schedule();
  }

  new MutationObserver(() => { rowsChanged = true; schedule(); }).observe(content,
    { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
  const resize = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const width = entry.contentRect.width + "px";
      if (entry.target === tree) tree.style.setProperty("--tree-viewport-width", width);
      else track.style.inlineSize = width;
    }
    schedule();
  });
  resize.observe(tree);
  resize.observe(content);
  tree.addEventListener("scroll", schedule, { passive: true });
  return { content, reveal };
}
