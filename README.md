# みんだめ v5.4

言い訳を事前に予測し、その状態でもできそうな最初の一歩を決め、翌日に予測と実際を振り返るWebアプリです。

## v5.4の改善

- 毎日の言い訳候補は、本人が登録したカードだけを表示
- 「言い訳 → 一歩」を「〇〇な日でも、△△ならできるかも」という文章で表示
- 小さく具体的な一歩を入力する案内を追加
- 踏み出せた一歩に、実行できた日の言い訳内訳を表示
- みんなの記録にも、言い訳と最初の一歩を一文で表示
- リアクション表示を「👣 踏み出せそう」に変更
- 既存のFirebaseコレクション participantsV4 / publicPostsV4 を継続利用

## デモモード

`src/App.jsx` の `const DEMO_MODE=true;` を `false` にすると、本番用の1日1回制限になります。

## Firebase 反映手順（Xチーム移行・インデックス・Rules）

1. バックアップを取得する（`powershell -ExecutionPolicy Bypass -File .\export_firestore.ps1` または `npm run export`）
2. 移行スクリプトを dry-run で確認する（`powershell -ExecutionPolicy Bypass -File .\migrate_existing_to_x.ps1`）
3. 対象件数と内容を確認後、本番へ移行を適用する（`powershell -ExecutionPolicy Bypass -File .\migrate_existing_to_x.ps1 -Apply`）
4. Firestore 複合インデックス（`publicPostsV4`: `communityId` ASC / `isVisible` ASC / `createdAt` DESC）を作成する
5. `firestore.rules` を Firebase Console（または `firebase deploy --only firestore:rules`）で反映する

## serviceAccountKey.json の安全管理

`serviceAccountKey.json` は管理用の秘密鍵です。クライアントコード（`src/`）からは一切参照・import せず、`.gitignore` により Git 管理対象から除外しています。

### GitHub へ push 済みか確認する手順

```powershell
# 1. 現在 tracked されていないこと（出力が空なら未追跡）
git ls-files serviceAccountKey.json

# 2. 過去の全コミット履歴にも含まれていないこと（出力が空なら履歴なし）
git log --all --stat -- serviceAccountKey.json
```

併せて GitHub のリポジトリ画面でも `serviceAccountKey.json` が存在しないことを確認してください。

### 万一 push 済みだった場合の手動対応

1. Firebase Console（プロジェクト設定 → サービスアカウント）または Google Cloud Console（IAM と管理 → サービスアカウント → 対象のキー）から該当キーを **削除／無効化** し、新しい秘密鍵を再発行する
2. 必要に応じて Git 履歴からファイルを除去する（`git filter-repo` 等）
3. 新しい `serviceAccountKey.json` をローカルにのみ配置し、絶対にコミットしない
