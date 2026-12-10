import { startFileReader } from "./app.js";

const port = Number(process.env.FILE_READER_PORT ?? "0");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("FILE_READER_PORT は 0〜65535 の整数で指定してください。");
  process.exit(2);
}

try {
  const reader = await startFileReader(port);
  console.log("File Reader: " + reader.origin);
  console.log("終了: Ctrl+C");
  const close = () => void reader.close();
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
} catch {
  console.error("File Reader を起動できません。先にビルドし、ポートの利用状況を確認してください。");
  process.exitCode = 1;
}
