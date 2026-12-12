# 移植元と同梱ライセンス

- File Reader と同梱の KHA 由来コードは Apache License 2.0 で配布します。[ライセンス本文](LICENSE) · [著作者表示](NOTICE)
- KHA Local Reader の Renderer、Editor、Git 履歴と変更箇所の表示、文書スタイルと一部のアイコンは Core のコミット `32259c1d5f96bc3b3992d60531fd657be3512a49` から移植しました。同じ版の Reader を基に、ツールバー、設定画面、HTTP Delivery、ツリーの親ディレクトリ追従、操作メニュー、タブ固定と OS 標準のフォルダー選択を単体のローカル Web アプリに実装しました。
- KHA File Reader のタブとツリーの連動、文書ツールバーの Git ボタン、Markdown リンク解決の画面側の処理は Core のコミット `676a8a2b9c74765fed8d3b30163b803dfe054b0d` を基に移植・変更しました。フォルダーと作業版の照合は File Reader の Node.js サーバーで行います。
- KHA File Reader の外部リンク判定、画像・投稿・動画の描画と関連試験は Core のコミット `9d3415359dde842b8051a1041907565e03eee40c` を基に移植・変更しました。公開 HTTPS の取得制限と HTTP Delivery の参照照合は同じ版の Python 実装を参考に Node.js と TypeScript で実装しました。外部サービスのプレーヤーや投稿データは同梱していません。
- 旧 Local Reader App のコミット `62de9f62e9996a7d98b432e1c290d25d440bf90f` を基に、ファイルハンドルの照合と Windows のファイル ID の扱い、Git の状態・無視規則の取得方法を移植しました。元の Apache License 2.0 と著作者表示を同梱しています。 [旧 Local Reader App](https://github.com/freedombuild-official/local-reader-app) · [ライセンス](licenses/local-reader-app-APACHE-2.0.txt) · [NOTICE](licenses/local-reader-app-NOTICE.txt)
- 同梱の CodeMirror バンドルと markdown-it は KHA と同じ版です。 [CodeMirror と関連依存の表示](licenses/codemirror.txt) · [markdown-it のライセンス](licenses/markdown-it.txt)
- HTML 解析には [parse5 8.1.1](https://github.com/inikulin/parse5)（[MIT](licenses/parse5.txt)）と、その依存である [entities 9.0.0](https://github.com/fb55/entities)（[BSD-2-Clause](licenses/entities.txt)）を使用します。実行時の依存は `pnpm-lock.yaml` に固定しています。
- TypeScript、Node.js の型定義とその依存はビルド・開発用です。版と整合性情報を `pnpm-lock.yaml` で固定しています。
