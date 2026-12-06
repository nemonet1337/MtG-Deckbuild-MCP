# 個人運用の Cloudflare MCP Server Portal

クライアントは `https://mcp.nemonet.work/mcp` で Cloudflare Access にログインする。Portal は専用の Cloudflare Access Service Token を使い、最終的に `https://mtg-mcp.nemonet.work/mcp` へ接続する。

Portal には MCP サーバー単位の利用者 Allow ポリシーも適用する。上流側では専用の Access アプリに Service Auth ポリシーを使い、Portal 専用の Service Token を許可する。Portal の上流認証は Cloudflare API の `bearer` モードでカスタムヘッダー `CF-Access-Client-Id` と `CF-Access-Client-Secret` を渡す構成を使う。認証情報は Portal の認証情報欄で管理する。Cloudflare Access が上流に渡す署名付きアプリケーション JWT を Worker が検証する。 [MCP Server Portals](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) · [上流認証の API 仕様](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/ai_controls/subresources/mcp/subresources/servers/methods/create/)

## Worker 設定

個人運用の設定ファイルは `wrangler.jsonc`。以下の値を運用者が確認してから設定する。

| 設定 | 値 |
| --- | --- |
| `MCP_PORTAL_MODE` | `off` は既存運用、`staged` は試験用 `/mcp/portal` を追加、`enforced` は `/mcp` と `/mcp/portal` にサービス認証を要求 |
| `PORTAL_UPSTREAM_ORIGIN` | `https://mtg-mcp.nemonet.work` |
| `PORTAL_ACCESS_ISSUER` | 上流 Access アプリを管理するチームの正規 HTTPS オリジン。末尾スラッシュなし |
| `PORTAL_ACCESS_AUDIENCE` | 上流 Access アプリの AUD タグ |
| `PORTAL_ACCESS_CLIENT_IDS` | 許可する専用 Service Token の Client ID。ローテーション時はカンマ区切りで複数指定可能 |

上流の AUD は、Portal のユーザーログイン用アプリや旧 `/oauth/authorize` 用アプリの AUD と区別する。Worker は `Cf-Access-Jwt-Assertion` の RS256 署名、issuer、audience、有効期限、アプリケーショントークン種別を検証する。サービス認証では署名済みの `sub` が空文字列であり、`common_name` が許可済み Client ID と完全一致する必要がある。JWT が欠落または無効なら Worker は 401、対象外の主体には 403、必須設定が不足していれば 503 を返す。Service Token のクライアントシークレットは Worker の設定に登録しない。 [Access のアプリケーショントークン](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) · [Access Service Token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

Portal モードは Worker 独自の OAuth Provider、OAuth KV、コールバック URI、所有者 Secret を必要としない。レート制限は検証済みのサービス主体単位で共有する。Portal に接続した個々のユーザーの識別と認可は Cloudflare Access が担当する。Worker の Portal 経路は既存本番と同じ8ツールを公開する。個人用のデッキ保存ツールは stdio と独立 OAuth のユーザー別ストレージで利用できる。

## 既存接続を維持する移行

1. `MCP_PORTAL_MODE=off` のコードをレビューする。事前確認は `npm ci`、`npm test`、`npm run build`、`npx wrangler deploy --dry-run`。現行の本番デプロイ ID を控える。
2. 運用者が上流側の Access 保護を試験用の `mtg-mcp.nemonet.work/mcp/portal` に限定し、専用の Service Auth ポリシーと Portal の上流認証を用意する。検証済みの上流 AUD と Client ID を Wrangler に設定し、`MCP_PORTAL_MODE=staged` でデプロイする。既存の `/mcp` は現在の接続方法を維持する。
3. Portal に試験用上流 URL `https://mtg-mcp.nemonet.work/mcp/portal` を登録し、サーバーが Ready になることを確認する。既存の ChatGPT コネクタを残したまま、新しいコネクタを `https://mcp.nemonet.work/mcp` に接続し、Access ログイン、ツール一覧、`get_card_details` で **Sol Ring** を取得できることを確認する。試験用上流への未認証アクセスと許可外のサービス資格情報が拒否され、元のコネクタも動作することを確認する。
4. 試験成功と運用者の承認後、上流 Access アプリに最終 URL のパス `/mcp` を追加し、同じ上流 AUD が使われることを確認する。`MCP_PORTAL_MODE=enforced` を別の変更として反映し、Portal の上流 URL を `https://mtg-mcp.nemonet.work/mcp` へ切り替える。Portal からツールを再実行し、上流 URL への直接の未認証アクセスが拒否されることを確認する。切り替え中も試験用の認証済みルートを利用できる。

## 切り戻し

試験中に問題があれば、既存コネクタを使用し、必要に応じて直前の `off` 版へ戻す。本番切り替え後に直接接続へ戻す場合、Worker を検証済みの `staged` または `off` 版に戻し、運用者が `/mcp` の Access 保護範囲を旧状態へ戻す。Worker だけの切り戻しでは、Access が引き続き直接接続を拒否する。旧コネクタでツール呼び出しまで確認する。
