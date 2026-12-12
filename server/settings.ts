import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./errors.js";

const defaults = {
  textSize: "standard",
  format: "rendered",
  treeFilter: "all",
  showIgnored: false,
  showFrontmatter: false,
  showOutline: true,
  externalPreviews: false,
} satisfies ReaderSettings;

export type ReaderSettings = {
  textSize: "standard" | "large" | "larger";
  format: "rendered" | "source";
  treeFilter: "all" | "changed";
  showIgnored: boolean;
  showFrontmatter: boolean;
  showOutline: boolean;
  externalPreviews: boolean;
};

function parseSettings(input: unknown): ReaderSettings {
  if (input && typeof input === "object") {
    const { textSize, format, treeFilter, showIgnored, showFrontmatter, showOutline, externalPreviews = false } = input as Record<string, unknown>;
    if ((textSize === "standard" || textSize === "large" || textSize === "larger")
        && (format === "rendered" || format === "source")
        && (treeFilter === "all" || treeFilter === "changed")
        && typeof showIgnored === "boolean" && typeof showFrontmatter === "boolean" && typeof showOutline === "boolean"
        && typeof externalPreviews === "boolean") {
      return { textSize, format, treeFilter, showIgnored, showFrontmatter, showOutline, externalPreviews };
    }
  }
  throw new HttpError(400, "設定項目の値を確認してください。", "reader_settings");
}

export class Settings {
  private updates: Promise<unknown> = Promise.resolve();

  private constructor(private readonly file: string, private value: ReaderSettings) {}

  static async load(file: string) {
    let value: ReaderSettings = defaults;
    try { value = parseSettings(JSON.parse(await readFile(file, "utf8"))); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOENT")) {
        throw error;
      }
    }
    return new Settings(file, value);
  }

  get() { return this.value; }

  update(input: unknown) {
    const value = parseSettings(input);
    const work = this.updates.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = this.file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temporary, this.file);
      } finally { await rm(temporary, { force: true }); }
      this.value = value;
      return value;
    });
    this.updates = work.catch(() => {});
    return work;
  }
}
