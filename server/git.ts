// Includes Git handling adapted and modified from Local Reader App. See SOURCE-ORIGINS.md.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { HttpError, missing } from "./errors.js";
import { isExcludedPath, normalizeRelativePath } from "./pathGuard.js";
import type { FileChange, RepositoryConfig } from "./types.js";

const exec = promisify(execFile);
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const gitTimeout = 10_000;
const gitEnvironment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  LC_ALL: "C",
};

async function findGit() {
  const executable = process.platform === "win32" ? "git.exe" : "git";
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const folder = directory.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(folder)) continue;
    const candidate = path.join(folder, executable);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch { /* Try the next absolute PATH entry. */ }
  }
}

let executable: ReturnType<typeof findGit> | undefined;
function gitExecutable() { return executable ??= findGit(); }

function gitArgs(root: string, arguments_: string[]) {
  return ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
    "-c", "diff.renames=false", "-C", root, ...arguments_];
}

async function git(root: string, arguments_: string[], limit = 10 * 1024 * 1024): Promise<Buffer> {
  const command = await gitExecutable();
  if (!command) throw new HttpError(503, "Git コマンドを利用できません。", "reader_git_missing");
  const result = await exec(command, gitArgs(root, arguments_), {
    encoding: "buffer", env: gitEnvironment, maxBuffer: limit, timeout: gitTimeout, windowsHide: true,
  });
  return result.stdout;
}

async function text(root: string, arguments_: string[], limit?: number) {
  return (await git(root, arguments_, limit)).toString("utf8");
}

function oneLine(value: string) { return value.replace(/\r?\n$/, ""); }

export async function gitCommon(repo: RepositoryConfig): Promise<string | null> {
  try {
    const top = oneLine(await text(repo.root, ["rev-parse", "--show-toplevel"], 8192));
    if (path.relative(repo.root, await realpath(top)) !== "") return null;
    const common = oneLine(await text(repo.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 8192));
    return await realpath(common);
  } catch { return null; }
}

export async function gitWorktrees(repo: RepositoryConfig) {
  const output = await text(repo.root, ["worktree", "list", "--porcelain", "-z"], 512 * 1024);
  return output.split("\0\0").flatMap((record) => {
    const [entry, ...fields] = record.split("\0");
    if (!entry.startsWith("worktree ") || fields.some((field) => field === "bare" || field.startsWith("prunable"))) return [];
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"));
    return [{ location: entry.slice(9), branch: branch?.slice("branch refs/heads/".length) ?? null }];
  });
}

function visibleGitPath(raw: string): string | null {
  try {
    const relative = normalizeRelativePath(raw);
    return relative && !isExcludedPath(relative) ? relative : null;
  } catch { return null; }
}

export async function workingChanges(repo: RepositoryConfig): Promise<FileChange[]> {
  const result = await text(repo.root, ["status", "--porcelain=v1", "-z", "--no-renames",
    "--untracked-files=all", "--ignore-submodules=all"]);
  const changes = new Map<string, FileChange>();
  for (const row of result.split("\0")) {
    if (row.length < 4) continue;
    const relative = visibleGitPath(row.slice(3));
    if (!relative) continue;
    const code = row.slice(0, 2);
    const previous = changes.get(relative);
    const kind = code.includes("D") ? "deleted"
      : (code === "??" || code.includes("A")) && !previous ? "added" : "modified";
    changes.set(relative, { path: relative, kind });
  }
  return [...changes.values()];
}

export async function gitIgnoredPaths(repo: RepositoryConfig, candidates: string[]): Promise<Set<string>> {
  const command = await gitExecutable();
  if (!command || !candidates.length) return new Set();
  const allowed = new Set(candidates);
  return new Promise((resolve) => {
    const child = spawn(command, gitArgs(repo.root, ["check-ignore", "-z", "--stdin"]), {
      // check-ignore takes normalized paths on stdin and rejects Git pathspec magic.
      env: { ...gitEnvironment, GIT_LITERAL_PATHSPECS: "0" }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timeout = setTimeout(() => finish(false), gitTimeout);
    timeout.unref();
    function finish(ok: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (!ok && child.exitCode === null && !child.killed) child.kill();
      const ignored = ok ? Buffer.concat(chunks).toString("utf8").split("\0") : [];
      resolve(new Set(ignored.filter((item) => allowed.has(item))));
    }
    child.once("error", () => finish(false));
    child.stdin.once("error", () => finish(false));
    child.stdout.once("error", () => finish(false));
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > 5 * 1024 * 1024) finish(false);
      else chunks.push(chunk);
    });
    child.once("close", (code) => finish(code === 0 || code === 1));
    child.stdin.end(candidates.join("\0") + "\0");
  });
}

const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all"];

async function hasHead(repo: RepositoryConfig): Promise<boolean> {
  try { return objectId.test(oneLine(await text(repo.root, ["rev-parse", "--verify", "HEAD"], 256))); }
  catch { return false; }
}

export async function workingPatch(repo: RepositoryConfig, relative: string) {
  if (!await hasHead(repo)) return "";
  return text(repo.root, ["diff", ...diffFlags, "--unified=3", "HEAD", "--", relative], 4 * 1024 * 1024);
}

export async function previousText(repo: RepositoryConfig, relative: string, maxBytes: number) {
  const record = await text(repo.root, ["ls-tree", "-z", "HEAD", "--", relative], 8192);
  const [header, filePath] = record.replace(/\0$/, "").split("\t");
  const [mode, type, hash] = header.split(" ");
  if (filePath !== relative || !["100644", "100755"].includes(mode) || type !== "blob" || !objectId.test(hash)) throw missing();
  const size = Number(oneLine(await text(repo.root, ["cat-file", "-s", hash], 64)));
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return null;
  return git(repo.root, ["cat-file", "blob", hash], maxBytes + 1);
}

type HistoryReference = { id: string; name: string; kind: "branch" | "remote" | "tag" };
const references = ["refs/heads", "refs/remotes", "refs/tags"];
const pageSize = 50;

function historyChanged() {
  return new HttpError(409, "Git の履歴が変わりました。先頭から読み直してください。", "git_history_changed");
}

async function historyState(repo: RepositoryConfig, scope: "repository" | "checkout") {
  const refData = await text(repo.root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)", ...references]);
  const shown: HistoryReference[] = [];
  for (const line of refData.split("\n")) {
    const [name, id, dereferenced] = line.split("\0");
    const hash = dereferenced || id;
    if (!hash || !objectId.test(hash)) continue;
    if (name.startsWith("refs/heads/")) shown.push({ id: hash, name: name.slice(11), kind: "branch" });
    else if (name.startsWith("refs/remotes/")) shown.push({ id: hash, name: name.slice(13), kind: "remote" });
    else if (name.startsWith("refs/tags/")) shown.push({ id: hash, name: name.slice(10), kind: "tag" });
  }
  const head = await hasHead(repo) ? oneLine(await text(repo.root, ["rev-parse", "HEAD"], 256)) : null;
  const shallow = oneLine(await text(repo.root, ["rev-parse", "--is-shallow-repository"], 256)) === "true";
  const revision = createHash("sha256").update(JSON.stringify([repo.root, scope, head, shallow, refData])).digest("hex");
  return { head, shallow, revision, shown };
}

export class GitHistory {
  private entries = new Map<string, { revision: string; id: string; scope: "repository" | "checkout" }>();

  async list(repo: RepositoryConfig, scopeInput: unknown, cursor: string | undefined) {
    if (scopeInput !== "repository" && scopeInput !== "checkout") throw new HttpError(400, "履歴の表示範囲を選んでください。");
    const scope = scopeInput;
    const { head, shallow, revision, shown } = await historyState(repo, scope);
    const result = { head, shallow, revision };
    let offset = 0;
    if (cursor) {
      const parsed = /^([a-f0-9]{64}):(\d{1,6})$/.exec(cursor);
      if (!parsed) throw new HttpError(400, "履歴の位置を確認できません。");
      if (parsed[1] !== revision) throw historyChanged();
      offset = Number(parsed[2]);
    }
    if (!(head || (scope === "repository" && shown.length))) return { ...result, commits: [], nextCursor: null };
    const arguments_ = ["log", "--no-decorate", "--no-notes", "--date-order", "--max-count=" + (pageSize + 1),
      "--skip=" + offset, "--format=%H%x00%h%x00%cI%x00%P%x00%s", "-z"];
    if (scope === "repository") arguments_.push("--branches", "--remotes", "--tags");
    if (head) arguments_.push(head);
    const fields = (await text(repo.root, [...arguments_, "--"])).split("\0");
    if ((await historyState(repo, scope)).revision !== revision) throw historyChanged();
    const commits = [];
    for (let index = 0; index + 4 < fields.length && commits.length < pageSize; index += 5) {
      const [id, shortId, date, parents, subject] = fields.slice(index, index + 5);
      if (!objectId.test(id)) continue;
      const entry = revision + ":" + id;
      this.entries.set(entry, { revision, id, scope });
      commits.push({ id, shortId, date, subject, merge: parents.includes(" "), boundary: shallow && !parents,
        references: shown.filter((ref) => ref.id === id), entry });
    }
    while (this.entries.size > 4096) this.entries.delete(this.entries.keys().next().value!);
    return { ...result, commits, nextCursor: fields.length > pageSize * 5 + 1 ? revision + ":" + (offset + pageSize) : null };
  }

  async detail(repo: RepositoryConfig, entry: string, input: string | undefined) {
    const issued = this.entries.get(entry);
    if (!issued || (await historyState(repo, issued.scope)).revision !== issued.revision) throw historyChanged();
    const { id } = issued;
    const object = await text(repo.root, ["cat-file", "commit", id], 2 * 1024 * 1024);
    const header = object.split("\n\n", 1)[0];
    const parents = [...header.matchAll(/^parent ([a-f0-9]+)$/gm)].map((match) => match[1]).filter((hash) => objectId.test(hash));
    const parent = parents[0] ?? null;
    let comparison = parent ? parents.length > 1 ? "merge" : "parent" : "root";
    if (parent) {
      try { await git(repo.root, ["cat-file", "-e", parent + "^{commit}"], 256); }
      catch { comparison = "shallow"; }
    }
    if (comparison === "shallow") {
      return { id, comparison, parent, changes: [], truncated: false, patch: { status: "empty" } };
    }
    const revisions = parent ? [parent, id] : ["--root", id];
    const relative = input === undefined ? undefined : visibleGitPath(input);
    if (relative === null) throw missing();
    const raw = await text(repo.root, ["diff-tree", "-r", "--raw", "--no-commit-id", "--no-abbrev",
      ...diffFlags, "-z", ...revisions, "--", ...(relative ? [relative] : [])]);
    const parts = raw.split("\0");
    const changes: FileChange[] = [];
    const mode = (value: string) => value === "100644" || value === "100755";
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const [oldMode, newMode] = parts[index].replace(/^:/, "").split(" ");
      const name = visibleGitPath(parts[index + 1]);
      if (!name || (!mode(oldMode) && !mode(newMode))) continue;
      changes.push({ path: name, kind: !mode(oldMode) ? "added" : !mode(newMode) ? "deleted" : "modified" });
    }
    if (relative) {
      if (!changes.some(({ path }) => path === relative)) throw missing();
      let patch: { status: string; text?: string };
      try {
        const bytes = await git(repo.root, ["diff-tree", "-r", "-p", "--no-commit-id",
          ...diffFlags, ...revisions, "--", relative], 2 * 1024 * 1024);
        try {
          const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          patch = !source ? { status: "empty" } : /\nBinary files /.test(source)
            ? { status: "binary" } : { status: "text", text: source };
        } catch { patch = { status: "encoding" }; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
        patch = { status: "limit" };
      }
      if ((await historyState(repo, issued.scope)).revision !== issued.revision) throw historyChanged();
      return { patch };
    }
    if ((await historyState(repo, issued.scope)).revision !== issued.revision) throw historyChanged();
    return { id, comparison, parent, changes: changes.slice(0, 2000), truncated: changes.length > 2000 };
  }
}
