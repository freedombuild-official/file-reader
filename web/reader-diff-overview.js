import { button, element } from "./shared.js";

const MIN_MARK_HEIGHT = 3;
const MIN_TARGET_HEIGHT = 24;

function renderedMarkers(viewport, gutter) {
  const offset = viewport.scrollTop - viewport.getBoundingClientRect().top - viewport.clientTop;
  const extent = Math.max(1, viewport.scrollHeight);
  const markers = [];
  for (const target of gutter.children) {
    if (target.hidden) continue;
    const rect = target.getBoundingClientRect();
    if (!rect.height) continue;
    const { gitStatus: kind, sourceLine, sourceEndLine } = target.dataset;
    const top = kind === "deleted" ? (rect.top + rect.bottom) / 2 : rect.top;
    const bottom = kind === "deleted" ? top : rect.bottom;
    markers.push({
      kind, first: Number(sourceLine), last: Number(sourceEndLine), target, label: target.title,
      start: (offset + top) / extent, end: (offset + bottom) / extent,
    });
  }
  return markers;
}

function markerGroups(markers, height) {
  const positions = markers.map((marker) => {
    const top = Math.max(0, Math.min(height - MIN_MARK_HEIGHT, marker.start * height));
    const bottom = Math.min(height, Math.max(top + MIN_MARK_HEIGHT, marker.end * height));
    const pixels = bottom - top;
    const targetHeight = Math.min(height, Math.max(MIN_TARGET_HEIGHT, pixels));
    const hitTop = Math.max(0, Math.min(height - targetHeight, top - (targetHeight - pixels) / 2));
    return { marker, top, pixels, hitTop, hitBottom: hitTop + targetHeight };
  }).sort((left, right) => left.hitTop - right.hitTop || left.top - right.top);
  const groups = [];
  for (const position of positions) {
    const last = groups.at(-1);
    if (last && position.hitTop < last.bottom) {
      last.bottom = Math.max(last.bottom, position.hitBottom);
      last.positions.push(position);
    } else groups.push({ top: position.hitTop, bottom: position.hitBottom, positions: [position] });
  }
  return groups;
}

export function createDiffOverview(viewport, panel, onJump) {
  const track = element("div", "reader-diff-track");
  const choices = element("div", "reader-diff-choices");
  choices.id = "reader-diff-choices";
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "この位置の Git 差分を選ぶ");
  choices.hidden = true;
  panel.append(track, choices);
  let active = null;
  let frame = 0;
  let paintedLayout = "";
  let choiceTrigger = null;
  let highlighted = null;
  let highlightTimer = 0;
  const resize = new ResizeObserver(schedule);
  const changes = new MutationObserver(schedule);

  function closeChoices(restoreFocus = false) {
    if (!choiceTrigger) return;
    const trigger = choiceTrigger;
    choiceTrigger = null;
    trigger.setAttribute("aria-expanded", "false");
    choices.hidden = true;
    choices.replaceChildren();
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  function clearHighlight() {
    clearTimeout(highlightTimer);
    highlighted?.classList.remove("reader-diff-destination");
    highlighted = null;
  }

  function jump(marker) {
    const target = active?.reveal(marker);
    if (!target || !viewport.contains(target)) return;
    const position = viewport.scrollTop + target.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      - viewport.clientTop;
    viewport.scrollTop = Math.max(0, position - Math.min(44, viewport.clientHeight / 8));
    clearHighlight();
    highlighted = target;
    target.classList.add("reader-diff-destination");
    highlightTimer = setTimeout(clearHighlight, 1600);
    onJump();
  }

  function activate(group, event) {
    const trigger = event.currentTarget;
    if (choiceTrigger === trigger) { closeChoices(true); return; }
    closeChoices();
    const y = event.clientY - track.getBoundingClientRect().top;
    const near = event.detail ? group.positions.filter(({ hitTop, hitBottom }) => y >= hitTop && y <= hitBottom) : [];
    const options = (near.length ? near : group.positions).map(({ marker }) => marker);
    if (options.length === 1) { jump(options[0]); return; }
    const items = options.map((marker) => {
      const choice = button(marker.label, "quiet reader-diff-choice", () => { closeChoices(true); jump(marker); });
      choice.dataset.gitStatus = marker.kind;
      return choice;
    });
    choices.replaceChildren(...items);
    choices.hidden = false;
    choices.style.top = Math.min(group.top, Math.max(0, panel.clientHeight - choices.offsetHeight)) + "px";
    choiceTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");
    items[0].focus({ preventScroll: true });
  }

  function paint() {
    frame = 0;
    if (!active || !viewport.contains(active.node)) return;
    const markers = active.read();
    panel.hidden = markers.length === 0;
    const height = track.clientHeight;
    const layout = height + ":" + markers.map(({ kind, first, last, start, end }) =>
      [kind, first, last, Math.round(start * height * 100), Math.round(end * height * 100)].join(",")).join(";");
    if (layout === paintedLayout) return;
    paintedLayout = layout;
    closeChoices();
    if (!height) { track.replaceChildren(); return; }
    const controls = markerGroups(markers, height).map((group) => {
      const { positions } = group;
      const label = positions.length === 1 ? positions[0].marker.label : "この位置付近の Git 差分 " + positions.length + "件";
      const control = button("", "reader-diff-target", (event) => activate(group, event));
      control.title = label;
      control.setAttribute("aria-label", label);
      if (positions.length > 1) {
        control.setAttribute("aria-controls", choices.id);
        control.setAttribute("aria-expanded", "false");
      }
      control.style.top = group.top + "px";
      control.style.height = group.bottom - group.top + "px";
      for (const { marker, top, pixels } of positions) {
        const stroke = element("span", "reader-diff-stroke");
        stroke.dataset.gitStatus = marker.kind;
        stroke.dataset.sourceLine = String(marker.first);
        stroke.dataset.sourceEndLine = String(marker.last);
        stroke.setAttribute("aria-hidden", "true");
        stroke.style.top = top - group.top + "px";
        stroke.style.height = pixels + "px";
        control.append(stroke);
      }
      return control;
    });
    track.replaceChildren(...controls);
  }

  function schedule() {
    if (active && !frame) frame = requestAnimationFrame(paint);
  }

  function clear() {
    if (!active) return;
    active = null;
    resize.disconnect();
    changes.disconnect();
    cancelAnimationFrame(frame);
    frame = 0;
    paintedLayout = "";
    closeChoices();
    clearHighlight();
    track.replaceChildren();
    panel.hidden = true;
  }

  function show(model) {
    clear();
    active = model;
    panel.hidden = false;
    resize.observe(track);
    if (model.gutter) {
      resize.observe(model.node);
      changes.observe(model.gutter, { attributes: true, attributeFilter: ["hidden", "style"], subtree: true });
    }
    schedule();
  }

  function showRendered(node) {
    if (active?.node === node) return;
    const gutter = node.querySelector(":scope > .rendered-diff-gutter");
    if (!gutter) { clear(); return; }
    show({ node, gutter, read: () => renderedMarkers(viewport, gutter), reveal: (marker) => marker.target });
  }

  function showSource({ node, markers, reveal }) {
    if (!markers.length) { clear(); return; }
    show({ node, read: () => markers, reveal });
  }

  document.addEventListener("pointerdown", (event) => {
    if (!panel.contains(event.target)) closeChoices();
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !choiceTrigger) return;
    event.preventDefault();
    event.stopPropagation();
    closeChoices(true);
  });
  return { showRendered, showSource, clear };
}
