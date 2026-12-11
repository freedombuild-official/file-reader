import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { changed, HttpError, missing } from "./errors.js";
import { gitIgnoredPaths, previousText, workingChanges, workingPatch } from "./git.js";
import { identityKey, isExcludedPath, normalizeRelativePath, readGuardedRepoFile, resolveRepoPath, sameIdentity } from "./pathGuard.js";
import type { Checkout } from "./folders.js";
import type { FileChange, RepositoryConfig } from "./types.js";

export const textLimit = 4 * 1024 * 1024;
export const mediaLimit = 64 * 1024 * 1024;

const formats = new Map<string, string>();
for (const [type, extensions] of Object.entries({
  "application/pdf": "pdf",
  "image/png": "png", "image/apng": "apng", "image/jpeg": "jpg jpeg jpe jfif pjp pjpeg",
  "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/bmp": "bmp",
  "image/x-icon": "ico cur", "image/jxl": "jxl", "image/svg+xml": "svg svgz",
  "video/mp4": "mp4 m4v", "video/quicktime": "mov qt", "video/webm": "webm",
  "video/x-matroska": "mkv", "video/3gpp": "3gp 3gpp",
  "audio/mpeg": "mp3", "audio/wav": "wav wave", "audio/flac": "flac",
  "audio/ogg": "ogg oga opus", "audio/mp4": "m4a", "audio/aac": "aac", "audio/webm": "weba",
  "audio/x-matroska": "mka",
})) {
  for (const extension of extensions.split(" ")) formats.set("." + extension, type);
}

export function mediaType(relative: string) {
  return formats.get(path.posix.extname(relative).toLowerCase()) ?? null;
}

export function utf8(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
}

export function textFormat(bytes: Buffer) {
  const source = utf8(bytes);
  if (source === null || /\r(?!\n)/.test(source)) return null;
  const crlf = source.includes("\r\n");
  if (crlf && /(?<!\r)\n/.test(source)) return null;
  return { source, bom: bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
    crlf: source.includes("\n") ? crlf : null };
}

export async function mediaContent(repo: RepositoryConfig, input: unknown) {
  const relative = normalizeRelativePath(input);
  const type = mediaType(relative);
  if (!type) throw new HttpError(415, "この形式はメディアとして表示できません。", "reader_media");
  const { bytes } = await readGuardedRepoFile(repo, relative, mediaLimit);
  return { bytes: playableMedia(relative, type, bytes), type };
}

export function playableMedia(relative: string, type: string, bytes: Buffer) {
  if (type === "image/svg+xml" && relative.toLowerCase().endsWith(".svgz")) {
    try { bytes = gunzipSync(bytes, { maxOutputLength: mediaLimit }); }
    catch { throw new HttpError(415, "SVG の圧縮データを読み込めません。", "reader_media"); }
  }
  if (type === "application/pdf" && bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new HttpError(415, "PDF の内容を確認できません。", "reader_media");
  }
  return bytes;
}

export async function canWrite(file: string, info: BigIntStats): Promise<boolean> {
  if ((info.mode & 0o222n) === 0n || (info.isFile() && ((info.mode & 0o7000n) !== 0n || info.nlink !== 1n))) return false;
  try { await access(file, constants.W_OK); return true; }
  catch { return false; }
}

export async function directory(repo: RepositoryConfig, relative: string) {
  const resolved = await resolveRepoPath(repo, relative);
  const info = await lstat(resolved.realPath, { bigint: true });
  if (!info.isDirectory()) throw missing();
  return { resolved, info };
}

export function checkoutLocation(repo: RepositoryConfig) {
  return createHash("sha256").update(repo.root + "\0" + identityKey(repo.identity)).digest("hex");
}

export function directoryVersion(repo: RepositoryConfig, relative: string, info: BigIntStats) {
  return createHash("sha256").update(checkoutLocation(repo) + "\0" + relative + "\0" + identityKey(info)).digest("hex");
}

type Entry = { name: string; path: string; kind: "directory" | "file"; missing?: boolean; ignored?: boolean };

export async function listFiles(checkout: Checkout, relative: string, showIgnored: boolean, destinations: boolean) {
  const repo = checkout.repository;
  const changes = checkout.git && !destinations ? await workingChanges(repo) : [];
  const prefix = relative ? relative + "/" : "";
  const absent = changes.filter((change) => change.kind === "deleted" && change.path.startsWith(prefix));
  const entries = new Map<string, Entry>();
  let truncated = false;
  const folder = await directory(repo, relative).catch((error) => {
    if (error instanceof HttpError && error.status === 404 && absent.length > 0) return null;
    throw error;
  });
  if (folder) {
    for await (const item of await opendir(folder.resolved.realPath)) {
      if (entries.size >= 5000) { truncated = true; break; }
      if (!(item.isDirectory() || item.isFile()) || (destinations && !item.isDirectory())) continue;
      const child = prefix + item.name;
      if (isExcludedPath(child)) continue;
      try { normalizeRelativePath(child); } catch { continue; }
      entries.set(child, { name: item.name, path: child, kind: item.isDirectory() ? "directory" : "file" });
    }
    if (!sameIdentity(folder.info, (await directory(repo, relative)).info)) throw changed();
  }
  if (destinations && folder) {
    const children = [];
    for (const entry of entries.values()) {
      const child = await directory(repo, entry.path).catch(() => null);
      if (child) children.push({ ...entry, version: directoryVersion(repo, entry.path, child.info) });
    }
    return { entries: children.sort((a, b) => a.name.localeCompare(b.name, "ja")), truncated,
      checkoutLocation: checkoutLocation(repo), destination: { path: relative,
        version: directoryVersion(repo, relative, folder.info), writable: await canWrite(folder.resolved.realPath, folder.info) } };
  }

  for (const change of absent) {
    const [name, ...rest] = change.path.slice(prefix.length).split("/");
    const child = prefix + name;
    if (name && !entries.has(child)) entries.set(child, { name, path: child, kind: rest.length ? "directory" : "file", missing: true });
  }
  const ignored = checkout.git ? await gitIgnoredPaths(repo, [...entries.values()].filter((entry) => !entry.missing).map((entry) => entry.path))
    : new Set<string>();
  const visible = [...entries.values()].filter((entry) => showIgnored || !ignored.has(entry.path))
    .map((entry) => ({ ...entry, ignored: ignored.has(entry.path) }))
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, "ja") : a.kind === "directory" ? -1 : 1));
  return { entries: visible, changes, truncated };
}

export async function readDocument(checkout: Checkout, relative: string, includePatch = false) {
  const repo = checkout.repository;
  const changes = checkout.git ? await workingChanges(repo) : [];
  const modification = changes.find((change) => change.path === relative);
  const resolved = await resolveRepoPath(repo, relative).catch((error) => {
    if (error instanceof HttpError && error.status === 404 && modification?.kind === "deleted") return null;
    throw error;
  });
  const info = resolved && await lstat(resolved.realPath, { bigint: true });
  if (info && !info.isFile()) throw missing();

  const ext = path.posix.extname(relative).toLowerCase();
  const type = mediaType(relative);
  const size = info ? Number(info.size) : null;
  let source: string | null = null;
  let editable = false;
  if ((!type || ext === ".svg") && (size === null || size <= textLimit)) {
    const bytes = resolved ? (await readGuardedRepoFile(repo, relative, textLimit)).bytes
      : await previousText(repo, relative, textLimit);
    if (bytes) {
      source = utf8(bytes);
      editable = Boolean(resolved && info && textFormat(bytes) && await canWrite(resolved.realPath, info));
    }
  }

  const lineCount = source ? source.split(/\r\n|\r|\n/).length - (/(?:\r\n|\r|\n)$/.test(source) ? 1 : 0) : 0;
  const patch = modification && checkout.git ? await readWorkingPatch(repo, relative) : null;
  const hunks = [...(patch ?? "").matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .map((match) => ({ oldStart: Number(match[1]), oldLines: Number(match[2] ?? 1),
      newStart: Number(match[3]), newLines: Number(match[4] ?? 1) }));
  if (modification?.kind === "added" && patch === "" && lineCount) {
    hunks.push({ oldStart: 0, oldLines: 0, newStart: 1, newLines: lineCount });
  }
  const kind = type ? type === "application/pdf" ? "pdf" : type.split("/")[0]
    : /\.(?:md|markdown|mdown|mkdn)$/.test(ext) ? "markdown" : /\.html?$/.test(ext) ? "html"
      : source === null ? "binary" : "text";
  return { path: relative, name: path.posix.basename(relative), kind, mediaType: type, source, editable, lineCount,
    byteLength: size, missing: !resolved, modifiedAt: info ? new Date(Number(info.mtimeMs)).toISOString() : null,
    gitDiff: modification ? { kind: modification.kind, hunks } : null,
    tooLarge: size !== null && size > (type ? mediaLimit : textLimit),
    ...(includePatch ? { patch: modification ? displayPatch(modification, patch, source, lineCount, size) : null } : {}) };
}

function displayPatch(change: FileChange, patch: string | null, source: string | null, lineCount: number, size: number | null) {
  if (patch === null) return { status: "limit" };
  if (patch) return /\nBinary files /.test(patch) ? { status: "binary" } : { status: "text", text: patch };
  if (change.kind !== "added" || source === "") return { status: "empty" };
  if (size !== null && size > textLimit) return { status: "limit" };
  if (source === null) return { status: "binary" };

  const header = `--- /dev/null\n+++ ${change.path}\n@@ -0,0 +1,${lineCount} @@\n`;
  if (Buffer.byteLength(header) + Buffer.byteLength(source) + lineCount > textLimit) return { status: "limit" };
  const lines = source.replace(/\r?\n$/, "").split(/\r?\n/);
  return { status: "text", text: header + lines.map((line) => "+" + line).join("\n") };
}

async function readWorkingPatch(repo: RepositoryConfig, relative: string) {
  try {
    return await workingPatch(repo, relative);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null;
    throw error;
  }
}
