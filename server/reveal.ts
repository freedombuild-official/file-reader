import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { changed, HttpError } from "./errors.js";
import { normalizeRelativePath, resolveRepoPath, sameIdentity } from "./pathGuard.js";
import type { RepositoryConfig } from "./types.js";

const run = promisify(execFile);

export async function locationToReveal(repo: RepositoryConfig, input: unknown, kind: unknown) {
  const relative = normalizeRelativePath(input);
  if (!relative || (kind !== "file" && kind !== "directory")) {
    throw new HttpError(400, "表示するファイルまたはフォルダーを指定してください。", "reader_path");
  }
  const selected = await resolveRepoPath(repo, relative);
  const initial = await lstat(selected.absolutePath, { bigint: true });
  if (kind === "directory" ? !initial.isDirectory() : !initial.isFile()) throw changed();
  const current = await resolveRepoPath(repo, relative);
  const confirmed = await lstat(current.absolutePath, { bigint: true });
  if (selected.realPath !== current.realPath || confirmed.isSymbolicLink() || !sameIdentity(initial, confirmed)) throw changed();
  return current.realPath;
}

export function fileManagerCommand(absolutePath: string, platform = process.platform, systemRoot = process.env.SystemRoot) {
  if (platform === "darwin" && path.posix.isAbsolute(absolutePath)) {
    return { program: "/usr/bin/open", args: ["-R", "--", absolutePath], verbatim: false };
  }
  if (platform === "win32" && systemRoot && path.win32.isAbsolute(systemRoot)
      && path.win32.isAbsolute(absolutePath) && !absolutePath.includes('"')) {
    // Explorer reads the comma and quoted path together from its command line.
    return { program: path.win32.join(systemRoot, "explorer.exe"), args: ['/select,"' + absolutePath + '"'], verbatim: true };
  }
  throw new HttpError(501, "この端末ではファイルの保存場所を開けません。", "reader_reveal");
}

export async function revealLocation(absolutePath: string) {
  const { program, args, verbatim } = fileManagerCommand(absolutePath);
  try {
    if (verbatim) {
      const explorer = spawn(program, args, { windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore" });
      await once(explorer, "spawn");
      explorer.unref();
    } else await run(program, args, { timeout: 5000 });
  } catch {
    throw new HttpError(500, "ファイルの保存場所を開けませんでした。", "reader_reveal");
  }
}
