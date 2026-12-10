import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HttpError } from "./errors.js";

const run = promisify(execFile);

const macDialog = `
ObjC.import("AppKit");
function run() {
    var selected;
    try {
        var app = $.NSApplication.sharedApplication;
        app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
        var panel = $.NSOpenPanel.openPanel;
        panel.title = "フォルダーを開く";
        panel.message = "File Reader で表示するフォルダーを選択してください。";
        panel.prompt = "開く";
        panel.canChooseDirectories = true;
        panel.canChooseFiles = false;
        panel.allowsMultipleSelection = false;
        panel.canCreateDirectories = false;
        panel.resolvesAliases = false;
        panel.treatsFilePackagesAsDirectories = true;
        app.activateIgnoringOtherApps(true);
        panel.orderFrontRegardless;
        selected = panel.runModal === $.NSModalResponseOK ? ObjC.unwrap(panel.URL.path) : null;
    } catch (error) {
        selected = false;
    }
    var result = $.NSString.stringWithString(JSON.stringify(selected)).dataUsingEncoding($.NSUTF8StringEncoding);
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(result);
}
`;

const windowsDialog = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
try {
    $dialog.Description = 'Choose a folder to open in File Reader'
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        ConvertTo-Json -InputObject $dialog.SelectedPath -Compress
    } else {
        'null'
    }
} finally {
    $dialog.Dispose()
}
`;

async function pickOnMac(signal: AbortSignal) {
  // A named applet owns the panel and exits with the selection on its private stdout pipe.
  const directory = await mkdtemp(path.join(os.tmpdir(), "file-reader-picker-"));
  try {
    const app = path.join(directory, "File Reader Folder Picker.app");
    await run("/usr/bin/osacompile", ["-l", "JavaScript", "-o", app, "-e", macDialog], { signal });
    await run("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", "app.filereader.folderpicker",
      path.join(app, "Contents", "Info.plist")], { signal });
    await run("/usr/bin/codesign", ["--force", "--sign", "-", app], { signal });
    const result = await run(path.join(app, "Contents", "MacOS", "applet"), [], { signal, encoding: "utf8", maxBuffer: 32_768 });
    return result.stdout;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function pickOnWindows(signal: AbortSignal) {
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root)) {
    throw new HttpError(503, "Windows のシステムフォルダーを確認できません。", "reader_folder_picker");
  }
  const program = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", windowsDialog];
  const result = await run(program, args, { signal, encoding: "utf8", windowsHide: true, maxBuffer: 32_768 });
  return result.stdout;
}

export async function chooseNativeFolder(signal: AbortSignal): Promise<string | null> {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new HttpError(501, "この OS ではフォルダー選択ダイアログを使用できません。", "reader_folder_picker");
  }
  const name = process.platform === "darwin" ? "macOS" : "Windows";
  let output: string;
  try {
    output = process.platform === "darwin" ? await pickOnMac(signal) : await pickOnWindows(signal);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new HttpError(503, name + " のフォルダー選択を起動するシステムプログラムが見つかりません。", "reader_folder_picker");
    }
    if (code === "EPERM" || code === "EACCES") {
      throw new HttpError(403, name + " のフォルダー選択を起動する権限を確認してください。", "reader_folder_picker");
    }
    throw new HttpError(503, name + " のフォルダー選択ダイアログを起動できませんでした。", "reader_folder_picker");
  }
  let selected: unknown;
  try { selected = JSON.parse(output); }
  catch { /* The picker must return a path or a cancellation. */ }
  if (selected === false) throw new HttpError(503, name + " のフォルダー選択画面を表示できませんでした。", "reader_folder_picker");
  if (selected === null || (typeof selected === "string" && selected.length > 0)) return selected;
  throw new HttpError(502, name + " のフォルダー選択結果を読み取れませんでした。", "reader_folder_picker");
}
