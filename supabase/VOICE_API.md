# 音声登録 API（隔離検証）

`supabase/functions/voice-registration` は既存の Google ログインと、個人用 Site からの依頼を別々に認証する。既存在庫を読み出す・編集する・削除する経路はない。新しい在庫の追加は下書きの確定だけ。画面上の確認と、サーバーによる認証・認可は別で、発話そのものや「はい」を署名しているわけではない。

## ローカルの検証

リポジトリのルートで実行する。

```sh
node --test tests/voice-registration.test.mjs
deno check --no-config --no-remote --no-lock supabase/functions/voice-registration/index.ts
```

Node テストは同じリクエストハンドラーに架空の Auth と RPC 応答を注入する。ネットワーク、実際のユーザー、環境変数、秘密、課金リソースは使用しない。実 DB の制約や Google ログイン実機の確認とは区別する。本番コードにテスト認証の分岐はない。

## 設定と境界

既定は無効。Supabase が提供する `SUPABASE_URL` と `SUPABASE_PUBLISHABLE_KEYS.default` を使用。サービスロールも Google のシークレットも不要。以下は Edge 専用で、Vite へ秘密を渡さない。

- `VOICE_ENABLED=true`、`VOICE_APP_ORIGIN` は許可するアプリの単一 HTTPS origin（末尾スラッシュ・パスなし）。
- `VOICE_SITE_SECRET` は Site サーバーと Edge 間だけの署名鍵、`VOICE_EDGE_PROOF` は Edge → DB 専用の別の鍵。各々独立したランダム 32 バイトの小文字 64 桁 16 進表現を環境別に使用。DB 側には proof の UTF-8 文字列の SHA-256 のみを登録する。未設定・同一鍵では開始しない。
- `verify_jwt=false` は Google JWT を持たない Site 経路を併設するため。ブラウザの JWT を [Supabase Auth](https://supabase.com/docs/guides/functions/auth-headers) で検証し、同じ JWT で DB 側でも本人を決定する。Site 経路では署名・nonce・有効な追加権限を確認する。受信ヘッダーを一括転送しない。DB が全 RPC で Edge 専用証明を確認し、公開キーだけの直接実行を拒否する。
- 連携解除はログイン中のアカウントの操作。別のアカウントへの切り替え・ログアウトは解除ではない。計画停止時は先に解除し、障害時は Edge を停止して DB 側の許可も失効させる。秘密・コード・食品名・生の応答をログに出さない。

## 契約

公開ルートは `/functions/v1/voice-registration` ＋ 下表のパス。POST は UTF-8 JSON、16 KiB 以下。レスポンスは `no-store`。各クライアントは `apikey` に公開キーを使う。エラー応答は `{error:{code,message}}`。不明な障害・タイムアウトで確定成否を推測しない。

| 呼出元 | メソッドとパス | 入力 | 成功時に返す項目 |
|---|---|---|---|
| Web | GET /connection | なし | enabled, connected, connectedAt, expiresAt |
| Web | POST /pairing/authorize | challenge, state | code, expiresAt, state |
| Web | POST /connection/revoke | 空オブジェクト | revoked |
| Site | POST /pairing/exchange | code, verifier | grantId, token, expiresAt（サーバー内限定） |
| Site | POST /drafts | requestId, items | draftId, expiresAt, items |
| Site | POST /drafts/{draftId}/recover | requestId | draftId, requestId, expiresAt, items |
| Site | POST /drafts/{draftId}/commit | 空オブジェクト | receiptId, requestId, count, revision, replayed, reminderUpdated |

Web は許可した Origin と本人の Bearer JWT 必須。Site はブラウザの Origin や Authorization を送らない。初回の state と verifier はそれぞれ独立した 64 桁の小文字 16 進乱数。challenge は verifier 文字列の UTF-8 SHA-256 の小文字 16 進表現。取引を開始したブラウザ、所有者、state、固定の戻り先を Site と Web で照合する。code は 5 分で失効し、一度だけ交換できる。発行後の token は Site が保護し、チャットにもツール結果にも返さない。

Site は exchange 以外で `x-tabedoki-grant` に token を送る。毎回 `x-voice-timestamp` に Unix 秒（許容差 60 秒）、`x-voice-nonce` にランダムな小文字 16 進 32 桁を設定。次の 7 行を LF で連結し、末尾改行なしの UTF-8 とする。署名は `VOICE_SITE_SECRET` を 32 バイトにデコードした鍵による HMAC-SHA256。小文字 16 進表現を `x-voice-signature` に設定する。

```text
v1
POST
上表のパス（例 /drafts）
timestamp
nonce
token（交換時は空行）
送信する生の本文バイト列の SHA-256（小文字 16 進）
```

requestId と draftId は小文字 UUID v4。items は 1〜20 件の絶対日付を確定済みの食品で、FoodForm から initialQuantity を除いたもの。新しい下書きで前の未確定分を失効させる。再確認は同じ本人・連携・draftId・requestId に対応する未確定で有効な下書きが対象。在庫の版も照合し、期限を延ばさず内容だけ返す。再確認では確定しない。同じ下書きの確定再送には、同じ draftId と新しい nonce・署名を使う。別の下書きに置き換えて自動再登録しない。下書き時と在庫の版が変わった場合は再確認する。 別 requestId でも確定から 90 秒以内に同じ一括登録を検知した場合、`409 possible_duplicate` で保留する。
