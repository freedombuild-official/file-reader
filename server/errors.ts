export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = "reader_request",
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function filesystemCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function changed(): HttpError {
  return new HttpError(409, "ファイルまたは作業場所が変わりました。最新版を確認してください。", "reader_edit_changed");
}

export function missing(): HttpError {
  return new HttpError(404, "ファイルまたはフォルダーが見つかりません。", "reader_not_found");
}
