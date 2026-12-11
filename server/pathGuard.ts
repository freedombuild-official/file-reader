// Includes path and file-handle checks adapted and modified from Local Reader App. See SOURCE-ORIGINS.md.
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { changed, HttpError, missing } from "./errors.js";
import type { FileIdentity, RepositoryConfig } from "./types.js";

export type ResolvedRepoPath = { relativePath: string; realPath: string; absolutePath: string };

const protectedNames = new Set([".git", ".ssh", ".aws", ".gnupg", ".env"]);
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function invalidWindowsSegment(part: string): boolean {
  return /[<>:"|?*]|[. ]$/u.test(part) || windowsDevice.test(part);
}

export function normalizeRelativePath(input: unknown): string {
  if (input === "" || input === ".") return "";
  if (typeof input !== "string" || input.length > 4096 || /[\\:\x00-\x1f\x7f]/u.test(input)
      || path.posix.isAbsolute(input)) throw invalidPath();
  if (input.split("/").some((part) => !part || part === "." || part === ".."
      || (process.platform === "win32" && invalidWindowsSegment(part)))) {
    throw invalidPath();
  }
  return input;
}

export function normalizeAbsoluteLink(input: unknown, platform = process.platform, home = homedir()): string {
  const invalid = new HttpError(400, "リンク先の絶対パスを確認できません。", "reader_link_path");
  if (typeof input !== "string" || input.length > 4096 || /[\x00-\x1f\x7f]/u.test(input)) throw invalid;
  const windows = platform === "win32";
  const expanded = input.startsWith("~/") ? home.replace(/[\\/]$/, "") + input.slice(1) : input;
  const normalized = windows ? expanded.replaceAll("\\", "/") : expanded;
  if (normalized.includes("//") || (windows ? !/^[a-z]:\//i.test(normalized)
    : !normalized.startsWith("/") || normalized.includes("\\"))) throw invalid;

  const rest = normalized.slice(windows ? 3 : 1).replace(/\/$/, "");
  if (rest && rest.split("/").some((part) => !part || part === "." || part === ".."
    || (windows && invalidWindowsSegment(part)))) throw invalid;
  return (windows ? path.win32 : path.posix).normalize(normalized);
}

function invalidPath(): HttpError {
  return new HttpError(400, "選択したフォルダー内の相対パスを指定してください。", "reader_path");
}

function forbiddenPath(): HttpError {
  return new HttpError(403, "選択した範囲の実ファイルと実フォルダーを指定してください。", "reader_path");
}

export function isExcludedPath(relativePath: string): boolean {
  return relativePath.toLowerCase().split("/").some((part) =>
    protectedNames.has(part) || part.startsWith(".env.") || part.startsWith(".file-reader-"));
}

export function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function identityKey({ dev, ino }: FileIdentity): string {
  return String(dev) + ":" + String(ino);
}

export async function openRepository(input: unknown): Promise<RepositoryConfig> {
  if (typeof input !== "string" || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input) || !path.isAbsolute(input)
      || (process.platform === "win32" && /^(?:\\\\|\/\/)/.test(input))) {
    throw new HttpError(400, "端末上のフォルダーの絶対パスを入力してください。", "reader_folder");
  }
  const requested = path.resolve(input);
  const info = await lstat(requested, { bigint: true }).catch(() => { throw missing(); });
  if (!info.isDirectory() || info.isSymbolicLink()) throw forbiddenPath();
  const root = await realpath(requested);
  if (process.platform === "win32" && path.relative(requested, root) !== "") throw forbiddenPath();
  const repo = { root, identity: { dev: info.dev, ino: info.ino } };
  await assertRepository(repo);
  return repo;
}

export async function assertRepository(repo: RepositoryConfig): Promise<void> {
  const info = await lstat(repo.root, { bigint: true }).catch(() => { throw changed(); });
  if (!info.isDirectory() || info.isSymbolicLink() || !sameIdentity(info, repo.identity)
      || path.relative(repo.root, await realpath(repo.root)) !== "") throw changed();
}

export async function resolveRepoPath(repo: RepositoryConfig, input: unknown): Promise<ResolvedRepoPath> {
  const relativePath = normalizeRelativePath(input);
  if (isExcludedPath(relativePath)) throw forbiddenPath();

  await assertRepository(repo);
  await assertNoSymlinkComponents(repo.root, relativePath);
  const absolutePath = path.resolve(repo.root, relativePath || ".");
  const realPath = await realpath(absolutePath).catch(() => { throw missing(); });
  assertInside(repo, realPath);
  return { relativePath, absolutePath, realPath };
}

function assertInside(repo: RepositoryConfig, candidate: string): void {
  const relative = path.relative(repo.root, candidate).split(path.sep).join("/");
  if (!isInsideRoot(repo.root, candidate) || isExcludedPath(relative)) throw forbiddenPath();
}

async function assertNoSymlinkComponents(root: string, relativePath: string): Promise<void> {
  let current = root;
  for (const segment of relativePath.split("/").filter(Boolean)) {
    current = path.join(current, segment);
    const component = await lstat(current).catch(() => { throw missing(); });
    if (component.isSymbolicLink()) throw forbiddenPath();
  }
}

export async function readGuardedRepoFile(repo: RepositoryConfig, input: unknown, maxBytes: number) {
  const resolved = await resolveRepoPath(repo, input);
  if (!(await lstat(resolved.realPath)).isFile()) throw forbiddenPath();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(resolved.realPath, flags);
  try {
    const initial = await handle.stat({ bigint: true });
    if (!initial.isFile()) throw forbiddenPath();
    if (initial.size > BigInt(maxBytes)) throw new HttpError(413, "ファイルが表示上限を超えています。", "reader_size");
    await assertOpenedFileBoundary(repo, resolved, handle.fd, initial);
    const bytes = Buffer.alloc(Number(initial.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw changed();
      offset += bytesRead;
    }
    const final = await handle.stat({ bigint: true });
    if (!sameIdentity(initial, final) || initial.size !== final.size || initial.mtimeNs !== final.mtimeNs
        || initial.ctimeNs !== final.ctimeNs) throw changed();
    await assertOpenedFileBoundary(repo, resolved, handle.fd, final);
    return { resolved, stat: final, bytes };
  } finally {
    await handle.close();
  }
}

async function assertOpenedFileBoundary(
  repo: RepositoryConfig,
  resolved: ResolvedRepoPath,
  fd: number,
  opened: BigIntStats,
): Promise<void> {
  await assertRepository(repo);
  await assertNoSymlinkComponents(repo.root, resolved.relativePath);
  const descriptor = process.platform === "linux" ? "/proc/self/fd/" + fd : "/dev/fd/" + fd;
  const descriptorTarget = await readlink(descriptor).catch(() => null);
  if (descriptorTarget) {
    const openedPath = await realpath(path.resolve(path.dirname(descriptor), descriptorTarget)).catch(() => { throw changed(); });
    assertInside(repo, openedPath);
  }
  const currentPath = await realpath(resolved.absolutePath).catch(() => { throw changed(); });
  assertInside(repo, currentPath);
  const current = await stat(currentPath, { bigint: true });
  if (!await matchesOpenedIdentity(repo, current, opened) || current.size !== opened.size
      || current.mtimeNs !== opened.mtimeNs || current.ctimeNs !== opened.ctimeNs) throw changed();
}

export async function matchesOpenedIdentity(repo: RepositoryConfig, observed: FileIdentity, opened: FileIdentity) {
  const rootIdentity = process.platform === "win32" ? await readDirectoryHandleIdentity(repo.root) : undefined;
  return samePathAndHandleIdentity(observed, opened, { rootIdentity });
}

async function readDirectoryHandleIdentity(root: string): Promise<FileIdentity> {
  const handle = await open(root, constants.O_RDONLY).catch(() => { throw changed(); });
  try {
    const identity = await handle.stat({ bigint: true });
    if (!identity.isDirectory()) throw changed();
    return identity;
  } finally {
    await handle.close();
  }
}

export function samePathAndHandleIdentity(
  pathIdentity: FileIdentity,
  openedIdentity: FileIdentity,
  options: { platform?: NodeJS.Platform; rootIdentity?: FileIdentity } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (pathIdentity.ino !== openedIdentity.ino) return false;
  if (platform !== "win32") return pathIdentity.dev === openedIdentity.dev;

  // Some Windows libuv builds omit the volume serial from path stat.
  const pathDevice = BigInt.asUintN(32, pathIdentity.dev);
  const openedDevice = BigInt.asUintN(32, openedIdentity.dev);
  if (options.rootIdentity && BigInt.asUintN(32, options.rootIdentity.dev) !== openedDevice) return false;
  return pathDevice === 0n ? options.rootIdentity !== undefined : pathDevice === openedDevice;
}
