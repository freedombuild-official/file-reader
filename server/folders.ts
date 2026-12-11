import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import path from "node:path";
import { changed, HttpError, missing } from "./errors.js";
import { gitCommon, gitWorktrees } from "./git.js";
import { assertRepository, identityKey, isInsideRoot, normalizeAbsoluteLink, openRepository, resolveRepoPath } from "./pathGuard.js";
import type { RepositoryConfig, TargetRequest } from "./types.js";

export type Checkout = { id: string; branch: string | null; repository: RepositoryConfig; git: boolean };
type Folder = {
  id: string;
  repository: RepositoryConfig;
  common: string | null;
  selected: Map<string, Checkout>;
  initial: string;
};

function identifier(repo: RepositoryConfig) {
  return createHash("sha256").update(repo.root).update("\0").update(identityKey(repo.identity)).digest("hex");
}

function describe(checkout: Checkout) {
  return { id: checkout.id, branch: checkout.branch, label: checkout.branch || path.basename(checkout.repository.root) || checkout.repository.root,
    location: checkout.repository.root, pathSeparator: path.sep, git: checkout.git };
}

function describeFolder(folder: Folder) {
  const root = folder.repository.root;
  return { id: folder.id, label: path.basename(root) || root, location: root, initial: folder.initial };
}

export class Folders {
  private folders = new Map<string, Folder>();

  list() { return [...this.folders.values()].map(describeFolder); }

  async open(input: unknown) {
    const repository = await openRepository(input);
    const id = identifier(repository);
    const existing = this.folders.get(id);
    if (existing) return describeFolder(existing);
    if (this.folders.size >= 40) throw new HttpError(409, "開いているフォルダーが上限に達しました。");
    const common = await gitCommon(repository);
    const folder: Folder = { id, repository, common, selected: new Map(), initial: id };
    const checkouts = await this.discover(folder);
    const initial = checkouts.find((checkout) => checkout.id === id);
    if (!initial) throw changed();
    folder.selected.set(id, initial);
    this.folders.set(id, folder);
    return describeFolder(folder);
  }

  private folder(id: string) {
    const folder = this.folders.get(id);
    if (!folder) throw missing();
    return folder;
  }

  private async discover(folder: Folder, linkPath?: string): Promise<Checkout[]> {
    await assertRepository(folder.repository);
    if (!folder.common) return [{ id: folder.initial, branch: null, repository: folder.repository, git: false }];
    if (await gitCommon(folder.repository) !== folder.common) throw changed();

    const discovered: Checkout[] = [];
    const candidates = await gitWorktrees(folder.repository);
    for (const candidate of candidates) {
      if (linkPath && !isInsideRoot(candidate.location, linkPath)) continue;
      try {
        const repo = await openRepository(candidate.location);
        if (await gitCommon(repo) === folder.common) {
          discovered.push({ id: identifier(repo), branch: candidate.branch, repository: repo, git: true });
        }
      } catch { /* An unavailable worktree cannot be selected. */ }
    }
    return discovered;
  }

  async worktrees(repo: string) {
    return { worktrees: (await this.discover(this.folder(repo))).map(describe) };
  }

  async resolveLink(source: TargetRequest, input: unknown) {
    const absolute = normalizeAbsoluteLink(input);
    await this.checkout(source);
    const candidates = (await Promise.all([...this.folders.values()].map(async (folder) => {
      const checkouts = await this.discover(folder, absolute).catch((error) => {
        if (isInsideRoot(folder.repository.root, absolute)
          || [...folder.selected.values()].some(({ repository }) => isInsideRoot(repository.root, absolute))) throw error;
        return [];
      });
      return checkouts.filter(({ repository }) => isInsideRoot(repository.root, absolute))
        .map((checkout) => ({ repo: folder.id, checkout }));
    }))).flat();
    candidates.sort((left, right) => right.checkout.repository.root.length - left.checkout.repository.root.length
      || Number(right.repo === source.repo) - Number(left.repo === source.repo));

    const match = candidates[0];
    if (!match) return { target: null };
    const { checkout, repo } = match;
    const relative = path.relative(checkout.repository.root, absolute).split(path.sep).join("/");
    const file = await resolveRepoPath(checkout.repository, relative);
    if (!(await lstat(file.realPath)).isFile()) throw missing();
    await access(file.realPath, constants.R_OK).catch(() => {
      throw new HttpError(403, "リンク先のファイルを読み取れません。", "reader_link_read");
    });
    return { target: { repo, checkout: checkout.id, path: relative } };
  }

  async select(target: TargetRequest) {
    const folder = this.folder(target.repo);
    const checkout = (await this.discover(folder)).find((entry) => entry.id === target.checkout);
    if (!checkout) throw missing();
    folder.selected.set(checkout.id, checkout);
    return describe(checkout);
  }

  async checkout(target: TargetRequest) {
    const folder = this.folder(target.repo);
    const selected = folder.selected.get(target.checkout);
    if (!selected) throw new HttpError(403, "先に作業版を選択してください。", "reader_checkout");
    await assertRepository(selected.repository);
    if (selected.git && await gitCommon(selected.repository) !== folder.common) throw changed();
    return selected;
  }
}
