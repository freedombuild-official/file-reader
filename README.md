# File Reader

File Reader opens local folders and Git worktrees in your browser. Read Markdown and HTML, inspect a file or a commit diff, and edit the original while you have the document open.

## Run locally

File Reader runs on its own. Use Node.js 22.13.0 through 26.x, pnpm 10.27.0 and a desktop browser. Git on your PATH enables worktrees, history, ignore rules and change markers.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open the loopback URL printed in your terminal. Choose **フォルダーを開く…** in the repository dropdown above the file tree, then select a folder in the system dialog on the same computer. Canceling returns you to the current document and any unsaved draft. Run these commands in Terminal on macOS or PowerShell on Windows. Stop the local server from the same terminal with Ctrl+C.

## Read and edit

- The controls below the repository dropdown switch worktrees, reload the repository, manage HTTP Delivery and create files. The rightmost button collapses the tree and resets its scroll position.
- Git change marks appear in the left gutter. Scroll horizontally to read long names. As you scroll down, ancestor directories stay at the top of the tree. Select **履歴** to open a commit and inspect its changed files.
- Right-click a tree item or document tab, or use a two-finger tap on macOS, to copy its absolute or relative path. The menu can also create a file inside a directory or open a file in a new tab. **保存場所を表示** selects the item in Finder on macOS or File Explorer on Windows.
- Clicking a file in the tree opens it in a preview tab. Select a document tab to reveal its file in the tree, or double-click to toggle its pin. Pinned tabs and unsaved drafts stay available while you browse other files.
- Use Rendered for Markdown, HTML and media previews, or Source for the original text. Run starts the saved HTML in a separate read-only local origin. Its relative assets come from the selected worktree.
- A changed document has a Git button in its toolbar. It opens that file's diff against the current worktree's HEAD. **文書に戻る** returns to the document and any unsaved draft.
- Use the copy icon to copy the whole saved text file. The menu icon at the far right of the document toolbar opens and closes file information and the table of contents.
- Editor supports UTF-8 text up to 4 MiB. **新規ファイル…** chooses a destination and opens a draft. Save with the **保存** button, Command+S on macOS or Ctrl+S on Windows.
- Saving preserves the existing UTF-8 BOM and LF or CRLF convention and preserves file permissions on macOS. An external change keeps the draft available in **最新版と比較**. New directories and files are created on the first save.
- Folder selections, tabs and drafts live in the running session. The file boundary excludes symbolic links, junctions and protected entries such as Git metadata and common credential files.

In Rendered Markdown, an absolute path or a path starting with `~/` can open a file in a folder you have already opened or one of its linked worktrees. On Windows, use a drive letter for absolute paths. A link such as `/docs/guide.md` can also refer to the current worktree's root. Use `#heading` to jump to a heading in the destination document. For a folder outside the current session, File Reader keeps the current document open and prompts you to use **フォルダーを開く…**.

## HTTP Delivery

The arrow in the document toolbar opens the saved file in another local browser tab. Rendered Markdown includes local images. Rendered HTML runs in an isolated, read-only frame. Delivery from Source serves the original text.

Use the globe icon above the tree to see expiration times, reopen a delivery or stop it. The server supports up to five active deliveries of up to 64 MiB each. HTML execution and Markdown rendering support up to 4 MiB. Larger Markdown files open as plain text. A delivery expires after five minutes, when you stop it or when its source file changes.

## Settings

The gear in the header opens settings for text size, the initial view, Markdown front matter, the file information panel, the file tree filter and Git-ignored files. Select **適用** to apply and save preferences for the next launch.

## Verify

```sh
pnpm test
pnpm test:browser
```

The test suites build temporary folders, a local Git repository and a linked worktree. The browser suite uses installed Chrome or Edge. If the executable is in a different location, set FILE_READER_BROWSER to its absolute path. The same commands can be run on Windows. Windows hands-on verification is deferred.

To exercise the native folder picker on macOS, run `FILE_READER_NATIVE_PICKER=1 pnpm test:browser`. In the first dialog, select the test folder printed in the terminal. Cancel the next dialog when prompted.

## License

File Reader is distributed under the [Apache License 2.0](LICENSE). See the [copyright notices](NOTICE) and [source origins and bundled licenses](SOURCE-ORIGINS.md).
