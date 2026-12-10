export const changeLabels = Object.freeze({
  added: { label: "追加", badge: "A" },
  modified: { label: "変更", badge: "M" },
  deleted: { label: "削除", badge: "D" }
});

export function changeDescription(kind, first, last) {
  return changeLabels[kind].label + " · " + (first === last ? first : first + "–" + last) + "行目";
}

export function deletionDescription(after, count) {
  return (after ? after + "行目の後" : "文書の先頭") + "で" + count + "行削除";
}

export function changeRanges(diff, firstLine, lineCount) {
  const ranges = [];
  for (const { start, end, kind } of diff.ranges) {
    const first = Math.max(start, firstLine), last = Math.min(end, lineCount);
    if (first > last) continue;
    const previous = ranges.at(-1);
    if (previous?.kind === kind && previous.last + 1 === first && !diff.deletions.has(previous.last)) {
      previous.last = last;
    } else ranges.push({ first, last, kind });
  }
  return ranges;
}

export function indexChanges(changes) {
  const files = new Map(), folders = new Map(), missing = new Map();
  function absent(path, kind) {
    const lastSlash = path.lastIndexOf("/");
    const parent = lastSlash === -1 ? "" : path.slice(0, lastSlash);
    if (!missing.has(parent)) missing.set(parent, new Map());
    missing.get(parent).set(path, { path, kind, name: path.slice(lastSlash + 1), missing: true });
  }
  for (const { path, kind } of changes) {
    if (!Object.hasOwn(changeLabels, kind)) continue;
    files.set(path, kind);
    if (kind === "deleted") absent(path, "file");
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const parent = path.slice(0, slash);
      const previous = folders.get(parent);
      folders.set(parent, previous && previous !== kind ? "modified" : kind);
      if (kind === "deleted") absent(parent, "directory");
    }
  }
  return { files, folders, missing };
}

export function documentDiff(file) {
  const { gitDiff, source, lineCount } = file;
  if (!gitDiff || typeof source !== "string" || !Number.isSafeInteger(lineCount)) return null;
  const ranges = [], deletions = new Map();
  if (gitDiff.kind === "added" && lineCount > 0) {
    ranges.push({ start: 1, end: lineCount, kind: "added" });
  }
  // Git numbers LF-delimited lines. The viewer also splits a lone CR.
  let starts;
  if (/\r(?!\n)/.test(source)) {
    starts = [0, 1];
    for (const line of source.split("\n")) {
      const embedded = line.replace(/\r$/, "").match(/\r/g)?.length || 0;
      starts.push(starts.at(-1) + 1 + embedded);
    }
  }
  const from = (line) => starts?.[line] ?? line;
  const through = (line) => line === 0 ? 0 : Math.min(lineCount, from(line + 1) - 1);
  function add(start, count, kind) {
    if (!count) return;
    const first = from(start), end = through(start + count - 1);
    if (first > 0 && first <= end) ranges.push({ start: first, end, kind });
  }
  for (const { oldLines, newStart, newLines } of gitDiff.hunks || []) {
    const replaced = Math.min(oldLines, newLines);
    add(newStart, replaced, "modified");
    add(newStart + replaced, newLines - replaced, "added");
    if (oldLines > newLines) {
      const after = through(newLines ? newStart + newLines - 1 : newStart);
      deletions.set(after, (deletions.get(after) || 0) + oldLines - newLines);
    }
  }
  return { ranges, deletions, added: ranges.reduce((sum, line) => sum + (line.kind === "added" ? line.end - line.start + 1 : 0), 0),
    modified: ranges.reduce((sum, line) => sum + (line.kind === "modified" ? line.end - line.start + 1 : 0), 0),
    removed: Array.from(deletions.values()).reduce((sum, count) => sum + count, 0) };
}

export function locateChange(diff, first, last = first) {
  if (!diff) return null;
  const { ranges } = diff;
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].end < first) low = middle + 1;
    else high = middle;
  }
  return low < ranges.length && ranges[low].start <= last ? ranges[low] : null;
}
