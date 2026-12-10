import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { changed, filesystemCode, HttpError } from "./errors.js";
import { canWrite, checkoutLocation, directory, directoryVersion, textFormat, textLimit } from "./files.js";
import { identityKey, isExcludedPath, matchesOpenedIdentity, normalizeRelativePath, readGuardedRepoFile, sameIdentity } from "./pathGuard.js";
import type { FileIdentity, RepositoryConfig } from "./types.js";

type EditSnapshot = {
  relative: string; create: boolean; parent: string; parentVersion: string;
  checkoutLocation: string; location: string; revision: string;
  source: string; bom: boolean; crlf: boolean | null; mode: number;
};
type EditBinding = Omit<EditSnapshot, "source">;

function denied() {
  return new HttpError(403, "この場所またはファイルには書き込めません。", "reader_edit_denied");
}
function collision() {
  return new HttpError(409, "同じ名前の項目が保存先にあります。", "reader_edit_name_taken");
}
function cannotConfirm() {
  return new HttpError(409, "保存の結果を確認できません。最新版を読み直してください。", "reader_edit_unconfirmed");
}
function parentOf(relative: string) {
  const parent = path.posix.dirname(relative);
  return parent === "." ? "" : parent;
}

async function nearestDirectory(repo: RepositoryConfig, relative: string) {
  let parent = parentOf(relative);
  for (;;) {
    try { return { parent, ...(await directory(repo, parent)) }; }
    catch (error) {
      if (!parent || !(error instanceof HttpError) || error.status !== 404) throw error;
      parent = parentOf(parent);
    }
  }
}

async function absent(absolute: string) {
  try { await lstat(absolute); }
  catch (error) {
    if (filesystemCode(error) === "ENOENT") return;
    if (filesystemCode(error) === "ENOTDIR") throw collision();
    throw error;
  }
  throw collision();
}

async function inspect(repo: RepositoryConfig, relative: string, create: boolean): Promise<EditSnapshot> {
  if (!relative || isExcludedPath(relative)) throw denied();
  const selected = create ? await nearestDirectory(repo, relative)
    : { parent: parentOf(relative), ...(await directory(repo, parentOf(relative))) };
  const { parent, info, resolved } = selected;
  if (!await canWrite(resolved.realPath, info)) throw denied();
  const parentVersion = directoryVersion(repo, parent, info);
  const scope = checkoutLocation(repo);
  const location = createHash("sha256").update(parentVersion + "\0" + relative).digest("hex");
  if (create) {
    await absent(path.join(repo.root, ...relative.split("/")));
    return { relative, create, parent, parentVersion, checkoutLocation: scope, location, revision: location,
      source: "", bom: false, crlf: false, mode: 0o600 };
  }
  const file = await readGuardedRepoFile(repo, relative, textLimit);
  const format = textFormat(file.bytes);
  if (!format) throw new HttpError(415, "UTF-8 のテキストファイルを指定してください。", "reader_edit_format");
  if (!await canWrite(file.resolved.realPath, file.stat)) throw denied();
  const observed = [location, identityKey(file.stat), String(file.stat.mode), String(file.stat.mtimeNs), String(file.stat.ctimeNs)];
  const revision = createHash("sha256").update(JSON.stringify(observed)).update(file.bytes).digest("hex");
  return { relative, create, parent, parentVersion, checkoutLocation: scope, location, revision,
    ...format, mode: Number(file.stat.mode & 0o777n) };
}

function saveBytes(input: unknown, snapshot: EditBinding) {
  if (typeof input !== "string" || input.length > Math.ceil(textLimit / 3) * 4) {
    throw new HttpError(413, "保存できるテキストは最大4 MiBです。", "reader_size");
  }
  const bytes = Buffer.from(input, "base64");
  if (bytes.length > textLimit) throw new HttpError(413, "保存できるテキストは最大4 MiBです。", "reader_size");
  const format = textFormat(bytes);
  if (bytes.toString("base64") !== input || !format || format.bom !== snapshot.bom
      || (snapshot.crlf !== null && format.crlf !== null && snapshot.crlf !== format.crlf)) {
    throw new HttpError(415, "UTF-8、BOM、改行形式を確認できません。", "reader_edit_format");
  }
  return bytes;
}

async function confirmedDirectory(repo: RepositoryConfig, relative: string, expected: string) {
  const folder = await directory(repo, relative);
  if (directoryVersion(repo, relative, folder.info) !== expected) throw changed();
  return folder;
}

async function validate(repo: RepositoryConfig, snapshot: EditBinding) {
  try {
    const current = await inspect(repo, snapshot.relative, snapshot.create);
    if (current.revision !== snapshot.revision) throw changed();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw changed();
    throw error;
  }
}

async function publish(repo: RepositoryConfig, snapshot: EditBinding, bytes: Buffer) {
  const created: Array<{ relative: string; identity: FileIdentity }> = [];
  let staging: { path: string; pathIdentity: FileIdentity; openedIdentity: FileIdentity } | undefined;
  let published = false;
  let parent = snapshot.parent;
  let parentVersion = snapshot.parentVersion;
  try {
    await validate(repo, snapshot);
    const targetParent = parentOf(snapshot.relative);
    const suffix = targetParent.slice(parent ? parent.length + 1 : 0);
    if (snapshot.create && parent !== targetParent) {
      for (const segment of suffix.split("/")) {
        const folder = await confirmedDirectory(repo, parent, parentVersion);
        const next = parent ? parent + "/" + segment : segment;
        await mkdir(path.join(folder.resolved.realPath, segment), { mode: 0o700 }).catch((error) => {
          if (filesystemCode(error) === "EEXIST") throw collision();
          throw error;
        });
        const observed = await directory(repo, next);
        created.push({ relative: next, identity: observed.info });
        parent = next;
        parentVersion = directoryVersion(repo, parent, observed.info);
      }
    }
    const folder = await confirmedDirectory(repo, parent, parentVersion);
    const temporary = path.join(folder.resolved.realPath, ".file-reader-" + randomUUID());
    const handle = await open(temporary, "wx", 0o600);
    try {
      const openedIdentity = await handle.stat({ bigint: true });
      const pathIdentity = await lstat(temporary, { bigint: true });
      if (!pathIdentity.isFile() || !await matchesOpenedIdentity(repo, pathIdentity, openedIdentity)) throw changed();
      staging = { path: temporary, pathIdentity, openedIdentity };
      await confirmedDirectory(repo, parent, parentVersion);
      await handle.writeFile(bytes);
      if (process.platform !== "win32") await handle.chmod(snapshot.mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const target = path.join(folder.resolved.realPath, path.posix.basename(snapshot.relative));
    const commitFolder = await confirmedDirectory(repo, parent, parentVersion);
    if (!sameIdentity(commitFolder.info, folder.info)
        || !sameIdentity(staging.pathIdentity, await lstat(temporary, { bigint: true }))) throw changed();
    if (snapshot.create) {
      await link(temporary, target).catch((error) => {
        if (filesystemCode(error) === "EEXIST") throw collision();
        throw error;
      });
    } else {
      await validate(repo, snapshot);
      await rename(temporary, target);
    }
    published = true;
    await unlink(temporary).catch(() => {});
    const observed = await readGuardedRepoFile(repo, snapshot.relative, textLimit);
    if (!sameIdentity(staging.openedIdentity, observed.stat) || !observed.bytes.equals(bytes)
        || (process.platform !== "win32" && Number(observed.stat.mode & 0o777n) !== snapshot.mode)) throw cannotConfirm();
  } catch (error) {
    if (published) throw cannotConfirm();
    if (["EACCES", "EPERM", "EROFS", "ENOTEMPTY", "EBUSY", "ENOTSUP"].includes(filesystemCode(error) ?? "")) throw denied();
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(filesystemCode(error) ?? "")) throw changed();
    throw error;
  } finally {
    if (staging) {
      const present = await lstat(staging.path, { bigint: true }).catch(() => null);
      if (present && sameIdentity(present, staging.pathIdentity)) await unlink(staging.path).catch(() => {});
    }
    if (!published) {
      for (const item of created.reverse()) {
        const observed = await directory(repo, item.relative).catch(() => null);
        if (observed && sameIdentity(observed.info, item.identity)) await rmdir(observed.resolved.realPath).catch(() => {});
      }
    }
  }
}

export class Editor {
  private tokens = new Map<string, EditBinding>();
  private queue = Promise.resolve();

  async prepare(repo: RepositoryConfig, input: unknown, create: boolean, destinationVersion?: unknown) {
    const snapshot = await inspect(repo, normalizeRelativePath(input), create);
    if (create && snapshot.parentVersion !== destinationVersion) throw changed();
    return this.receipt(snapshot);
  }

  private receipt(snapshot: EditSnapshot) {
    const token = randomUUID();
    const { source, ...binding } = snapshot;
    this.tokens.set(token, binding);
    if (this.tokens.size > 1024) this.tokens.delete(this.tokens.keys().next().value!);
    return { token, location: snapshot.location, checkoutLocation: snapshot.checkoutLocation,
      source, bom: snapshot.bom, crlf: snapshot.crlf };
  }

  save(repo: RepositoryConfig, input: unknown, create: boolean, token: unknown, data: unknown) {
    const task = this.queue.then(async () => {
      const relative = normalizeRelativePath(input);
      const snapshot = typeof token === "string" ? this.tokens.get(token) : undefined;
      if (!snapshot || snapshot.relative !== relative || snapshot.create !== create
          || snapshot.checkoutLocation !== checkoutLocation(repo)) throw changed();
      const bytes = saveBytes(data, snapshot);
      await publish(repo, snapshot, bytes);
      this.tokens.delete(token as string);
      try { return this.receipt(await inspect(repo, relative, false)); }
      catch { throw cannotConfirm(); }
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }
}
