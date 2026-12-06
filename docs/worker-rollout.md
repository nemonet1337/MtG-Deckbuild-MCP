# OSS 向け Workers デプロイと独立 OAuth

`wrangler.oss.jsonc` は独立運用のテンプレート。Worker 名、独自ドメイン、Rate Limiting の名前空間 ID を自分の Cloudflare アカウントに合わせる。公開デプロイには `routes` に自分のカスタムドメインを設定する。既存の Worker に導入する場合は、その Worker の Durable Object マイグレーション履歴を維持する。個人運用の Portal 設定は別ファイルにある。 [個人運用の Portal 移行手順](worker-portal.md)

```sh
npm ci
npm test
npm run build
npx wrangler deploy --config wrangler.oss.jsonc --dry-run
```

新規 Worker ではレビュー後の初回 `wrangler deploy` で Scryfall ゲートウェイの Durable Object マイグレーションを適用する。保留中のマイグレーションの適用には `wrangler deploy` が必要。

## 独立 OAuth の設定

1. 自分の Worker の `/oauth/authorize` だけを本人がログインできる Access アプリで保護する。`/mcp`、`/mcp/oauth`、`/oauth/token`、`/oauth/register`、メタデータは Worker の OAuth 実装で処理する。
2. 自分の OAuth 用 KV 名前空間を `OAUTH_KV` としてバインドする。デッキ保存用の `DECKS` を利用する場合は別の名前空間を使う。
3. 自分の値で以下の環境変数と Secret を設定する。

   | 設定 | 値 |
   | --- | --- |
   | `OAUTH_ORIGIN` | Worker の正規 HTTPS オリジン。末尾スラッシュなし |
   | `ACCESS_ISSUER` | 自分の Access チームの `https://<team>.cloudflareaccess.com` |
   | `ACCESS_AUDIENCE` | 認可ページを保護する Access アプリの AUD |
   | `ACCESS_OWNER_SUB` | 対象アプリが発行した JWT の署名、issuer、audience、期限と本人アカウントを検証して取得した `sub`。Workers Secret |
   | `OAUTH_GRANT_EPOCH` | 認可を一括失効させるための十分に長いランダム値。Workers Secret |
   | `OAUTH_REDIRECT_URIS` | MCP クライアントの設定画面に表示された完全な HTTPS コールバック URI。複数はカンマ区切り |

4. `OAUTH_MODE=staged` で導入する。既存の `/mcp` は公開のまま、`/mcp/oauth` は OAuth 必須になる。ChatGPT の新しい接続では DCR を選び、`/mcp/oauth` の URL を登録する。Access ログインと OAuth 同意後、ツール一覧と `get_card_details` を確認し、アクセストークン期限後も再ログインを挟まずに使えることを確認する。
5. 切り替えを承認できる状態になったら `OAUTH_MODE=enforced` に変更する。`/mcp` と `/mcp/oauth` が OAuth 必須になる。トークンはリソース URL ごとに発行されるため、接続先を変更する場合は新しい URL で認可する。

独立 OAuth のアクセストークンは10分、更新用の認可は7日。個別の取り消しは認可サーバーのメタデータにある `revocation_endpoint` を使う。一括失効には新しい `OAUTH_GRANT_EPOCH` を設定する。旧 epoch を再利用すると、KV に残った未期限切れトークンが再び有効になる可能性がある。OAuth 強制だけを戻す場合は以前の `staged` 版を選ぶ。この場合、公開の `/mcp` を再開し、`/mcp/oauth` の認証を維持する。ローカル stdio のデッキは従来どおり `~/.mtg-deckbuild-mcp/decks/` を使用する。

[OpenAI の MCP 認証](https://developers.openai.com/plugins/build/auth) · [Cloudflare Access JWT の検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
