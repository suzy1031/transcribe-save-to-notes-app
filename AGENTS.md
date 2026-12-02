# エージェント向け指示

## セッション開始時

作業を始める前に、次のディレクトリにある Markdown（`.md`）をすべて読む。

`/Users/ks/Library/Mobile Documents/iCloud~md~obsidian/Documents/ks-vault/mistakes/transcribe-save-to-notes-app`

ここには、このリポジトリについての次の記録がある。

- 過去のセッションでの間違い
- ユーザーの意図どおりに修正できなかったときのドキュメント

ファイルが無い、または読めないときは、その旨を把握したうえで作業を続ける。記録に書いていない内容を推測で補わない。

読んだ内容は、同じ誤りを繰り返さないための制約として扱う。実装・修正・調査の判断に反映する。

## 障害・バグ・誤りの調査・修正完了時

本番/CI エラー、Lambda・パイプライン障害、テスト失敗、またはエージェントの誤りを調査・修正した際は、作業を完了して報告（またはコミット・PR 作成）する前に、**必ず `mistake-obsidian-repo-report` スキルを適用して** Obsidian の `mistakes/transcribe-save-to-notes-app/` に障害報告ノートを保存する。
