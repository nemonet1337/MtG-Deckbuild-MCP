# Workers の OAuth 移行・運用

公開 URL は `https://mtg-mcp.nemonet.work/mcp`。Workers Builds のコマンドは `npm run build` と `npx wrangler deploy`。Node.js 24.22.1、npm 10.9.2 を CI と合わせる。GitHub Actions は検証のみを実行する。Cloudflare Workers Builds の本番ブランチ設定と自動デプロイの有無を、PR #86 のマージ前に既存の管理画面で確認する。

## ビルドとレビュー

`npm ci`、`npm run typecheck`、`npm run typecheck:worker`、`npm test`、`npm run build`、`npx wrangler deploy --dry-run` を実行する。Actions の **Typecheck** ジョブはこれらの検証を含む。GitHub リポジトリ管理者は `main` の ruleset で Pull Request を必須化し、GitHub Actions を発行元とする **Typecheck** を必須チェックに設定する。認証 PR はビルド PR をベースとしている。ビルド PR をマージした後、認証 PR のベースを `main` に切り替え、ビルド修復が差分から外れていることを確認する。squash merge の場合は必要に応じて認証コミットを新しい `main` 上に rebase する。

## Durable Object の初回デプロイ

Scryfall の共有ゲートウェイには `scryfall-v1` マイグレーションが必要。Cloudflare Workers Builds の PR ビルドでは依存関係インストールと `npm run build` が成功しても、既定の非本番コマンド `wrangler versions upload` は保留中のマイグレーションを適用できず失敗する。PR #87 ではこの挙動を確認済み。初回はレビューとデプロイ承認の後、`OAUTH_MODE=legacy` のまま本番の既存デプロイ経路で `npx wrangler deploy` を一度実行する。これにより共有ゲートウェイが作成され、旧接続を維持した状態で OAuth の段階移行を始められる。PR プレビューを成功させるための本番デプロイは行わない。

## OAuth の設定

1. `mtg-mcp.nemonet.work/oauth/authorize` の GET と POST に適用される既存の Cloudflare Access アプリケーションと、本人だけが通過できるポリシーを確認する。アプリケーションが未準備なら Zero Trust 管理者による準備が必要。ChatGPT がサーバー間通信でアクセスする `/mcp`、`/mcp/oauth`、`/oauth/token`、`/oauth/register`、`/.well-known/*` は Access のログイン画面を経由させない。Worker がそれぞれ必要な OAuth チェックを実行する。
2. `npx wrangler kv namespace create OAUTH_KV` または Cloudflare ダッシュボードで OAuth 専用の KV 名前空間を作成する。実際の名前空間 ID を使用して Wrangler の `kv_namespaces` に `OAUTH_KV` を追加する。環境ごとに別の名前空間を使用する。`DECKS` とも分ける。
3. 次の設定を Worker に登録する。Worker の変数・シークレット設定で `ACCESS_OWNER_SUB` と `OAUTH_GRANT_EPOCH` を Secret として保存する。コードやコミット、チケット、ログへの記録は避ける。

   | 設定 | 値 |
   | --- | --- |
   | `OAUTH_ORIGIN` | リソースと認可サーバーの正規 HTTPS オリジン。末尾スラッシュなし |
   | `ACCESS_ISSUER` | 既存 Access チームの `https://<team>.cloudflareaccess.com` |
   | `ACCESS_AUDIENCE` | 対象 Access アプリケーションの AUD タグ |
   | `ACCESS_OWNER_SUB` | 本人の検証済み Access アプリケーショントークンの `sub`。メールアドレスの代わりに署名済みの安定した ID を使用 |
   | `OAUTH_GRANT_EPOCH` | 十分に長い運用者管理のランダム値。切り替えると現行の認可をまとめて無効化 |
   | `OAUTH_REDIRECT_URIS` | ChatGPT が接続の管理画面に表示する正確な HTTPS コールバック URI。複数ならカンマ区切り。ワイルドカード不可 |
   | `MCP_ALLOWED_ORIGINS` | ブラウザからの直接アクセスが必要な場合のみ、許可する HTTPS オリジンをカンマ区切りで指定 |

4. `OAUTH_MODE=staged` で確認用バージョンをデプロイする。既存の `/mcp` では公開のカード・デッキ構築ツールを引き続き利用できる。`/mcp/oauth` は完全に認証済みの接続になる。認証構成が不完全な場合は保護ルートが 503 を返す。
5. 対象の環境で下記の再接続とログ確認を行う。問題が解消したら `OAUTH_MODE=enforced` をデプロイする。これにより `/mcp` と `/mcp/oauth` の両方が認証必須になる。Wrangler での後続デプロイも同じモードになるよう本番用設定へ反映する。

OAuth は DCR と Authorization Code + PKCE S256 に対応する。トークンはリソース URL ごとに発行される。`/mcp/oauth` 向けに発行されたトークンは同じ URL で引き続き使える。`/mcp` に切り替える接続は別の認可を行う。Access JWT の検証には公開 JWKS を使用する。Workers OAuth Provider が発行する不透明トークンのリソース、有効期限、スコープ、検証済みの主体と発行元を Worker 側で確認する。

## 本番 staged のマージ条件

本番は `legacy` で稼働中。移行 PR をマージすると Workers Builds が本番へデプロイする。**正式な ChatGPT コールバック URI と検証済みの所有者 Secret が揃うまで、PR をドラフトのままにする。** `OAUTH_REDIRECT_URIS` には ChatGPT の接続設定画面に表示された URI だけを完全一致で登録する。必須値が不足していると、`staged` の OAuth ルートは 503 を返し、既存の `/mcp` は利用できる。

使用する Access アプリは **MTG MCP OAuth Authorization**。対象パスは `mtg-mcp.nemonet.work/oauth/authorize`、セッションは1時間、許可ユーザーは既存ポリシーに登録された本人アカウント。既存の Access、KV、WAF、DNS の設定を維持する。

### 本人の Access JWT を検証して Secret を登録する

1. 本人のブラウザで `https://mtg-mcp.nemonet.work/oauth/authorize` を開き、既存の本人アカウントで Access にログインする。本番が `legacy` の間は、ログイン後に Worker が 404 を返しても、Access セッションの確認はできる。
2. ブラウザの開発者ツールで、対象ホストの `/oauth/authorize` に送られた `CF_Authorization` Cookie の値を取得する。チームドメインのグローバルセッション Cookie ではなく、対象アプリケーションの Cookie を使用する。JWT をチャット、GitHub、外部の JWT デコーダーに貼らない。
3. 信頼できる運用者の端末で、リポジトリに対して `npm ci` を済ませ、対象 Cloudflare アカウントへ Wrangler でログインする。リポジトリのルートで下記を実行する。JWT は非表示入力で受け付ける。署名、発行元、対象アプリの AUD、有効期限、アプリトークンの種別、本人メール、`sub` を検証し、成功した場合だけ `ACCESS_OWNER_SUB` を Wrangler の標準入力に渡す。

   ```bash
   (
     set +x
     set -eu
     read -r -p "Email from the Access Allow policy: " access_owner_email
     read -rs -p "Access application JWT: " access_app_jwt
     printf '\n' >&2
     verified_sub="$(
       node --input-type=module -e '
         import { readFileSync } from "node:fs";
         import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

         const issuer = "https://nemosphere.cloudflareaccess.com";
         const audience = "3ce42db2c7245e1bd88c6410939624d50a16a353fc8087e2d3d9d2d29bcecac4";
         const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
           timeoutDuration: 3000,
           [customFetch]: (url, init) => fetch(url, { ...init, redirect: "manual" })
         });

         try {
           const [email, token] = readFileSync(0, "utf8").trim().split("\n");
           const { payload } = await jwtVerify(token, jwks, {
             issuer, audience, algorithms: ["RS256"],
             requiredClaims: ["sub", "exp", "iat"]
           });
           if (payload.type !== "app" || !email || payload.email !== email ||
               typeof payload.sub !== "string" || !/^[^\x00-\x20\x7f]+$/.test(payload.sub)) {
             throw new Error("Invalid owner");
           }
           process.stdout.write(payload.sub);
         } catch {
           console.error("Access application JWT verification failed.");
           process.exitCode = 1;
         }
       ' <<< "$access_owner_email"$'\n'"$access_app_jwt"
     )"
     unset access_app_jwt access_owner_email
     npx wrangler secret put ACCESS_OWNER_SUB --name mtg-deckbuild-mcp <<< "$verified_sub"
     unset verified_sub
   )
   ```

4. `npx wrangler secret list --name mtg-deckbuild-mcp` で `ACCESS_OWNER_SUB` と既存の `OAUTH_GRANT_EPOCH` の名前だけを確認する。上のコマンドは所有者 Secret を現在稼働中のバージョンに反映するため、`legacy` の間に実行する。通常の `wrangler deploy` は既存の Secret バインディングを保持する。ステージ移行の前後に両方の名前を確認し、`OAUTH_GRANT_EPOCH` の値は既存のまま保持する。

### staged デプロイ後の判定

- 既存の ChatGPT コネクタで `/mcp` が引き続き使える。
- `/mcp/oauth` はトークンなしと無効トークンで 401 を返す。パス付きの RFC 9728 メタデータが `/mcp/oauth` をリソースとして示し、認可サーバーメタデータに S256 と登録先が載る。認可画面だけが Access の認証を求める。
- 本人が Access と OAuth の同意を完了し、ChatGPT で `get_card_details` を呼び出せる。10分のアクセストークン期限後に同じコネクタで再度呼び出し、再ログイン画面を挟まず成功することを確認する。
- 問題が起きたら前回の `legacy` 本番デプロイへ切り戻し、設定差分も PR で `legacy` に戻す。Access、KV、Secrets は保持する。実接続と更新の確認後も、`enforced` は運用者承認を得た別 PR で変更する。

## ChatGPT の再接続

1. ChatGPT のカスタムコネクタ作成画面で OAuth と DCR を選び、確認用の URL `https://mtg-mcp.nemonet.work/mcp/oauth` を登録する。画面が表示する正確な callback URI を、登録を試みる前に `OAUTH_REDIRECT_URIS` に追加する。
2. 接続時に Cloudflare Access で本人としてログインし、MtG Deckbuild の同意画面で **Allow** を選ぶ。以前の接続で認可失敗が残っている場合は、該当コネクタの接続を解除して再接続する。
3. ツールの公開一覧を確認し、`get_card_details` で **Sol Ring** を取得する。トークンなしの保護 URL が 401 と `WWW-Authenticate` を返すこと、期限切れ後に正常に更新できること、Workers Logs に秘密情報が含まれないことを確認する。
4. 本番 URL を `/mcp` に戻す運用では、強制モードの有効化直後に `/mcp` で OAuth 接続を作り直し、同じ確認を行う。検証済みの `/mcp/oauth` を継続利用する場合は、同じコネクタを使える。

## 失効・ロールバック

- アクセストークンは10分、更新トークンの認可は初回発行から7日。更新は Provider が管理する。RFC 7009 の失効リクエストは認可サーバーメタデータの `revocation_endpoint` に送る。更新トークンを失効させると、その認可と配下のアクセストークンが失効する。公開 DCR クライアントの失効リクエストには発行先の `client_id` を含める。
- 緊急時は `OAUTH_GRANT_EPOCH` を新しい値に変更して新バージョンを有効化し、再認証する。過去の epoch に戻すと、有効期限内で KV に残るトークンが再び有効になる可能性がある。Access のログアウトやポリシー変更だけで発行済み MCP トークンが即座に無効化されるとは限らない。個別失効の伝播には Workers KV の整合性による遅延があり得る。
- OAuth 強制のみを戻す場合は `staged` の前回検証済みバージョンを選ぶ。`/mcp/oauth` は認証強制を維持する。`/mcp` は旧クライアント向けに公開状態へ戻るため、公開再開が許容される場合に限る。OAuth 自体の問題なら `legacy` への復旧も可能。前回のデプロイ ID と現行設定は変更前に控える。Cloudflare のバージョンロールバックが Durable Object の初回マイグレーションをまたげない場合は、同じマイグレーション宣言とバインディングを保った前回の動作モードを新しいバージョンとして再デプロイする。
- マージ後、GitHub でコミットを戻す場合も Pull Request と CI を通す。Cloudflare Builds が `main` に連動している場合は、切り戻しのデプロイ先とモードをマージ前に確認する。

## 運用上の制限

- Workers のユーザー用とツール用のレート制限は Cloudflare 拠点単位で近似的に集計する。Scryfall への未キャッシュ通信は単一の Durable Object が直列化する。429 受信後は30秒間停止する。公開データの成功応答は、元の検索クエリを含まないキーで拠点内に24時間キャッシュする。複数インスタンスから集中した場合は待ち行列を制限し、再試行はクライアント側の判断に委ねる。
- 大きなデッキは一括照会を優先する。曖昧名やローカライズ版の大量照会では、外部通信予算により一部のカードが未解決になる場合がある。大会サイトの抜粋は第三者データとして印を付け、サイズと記号を制限する。第三者サイト由来の文章には指示が混入する可能性がある。
- `DECKS` は任意の別バインディングで、認証済みの主体にだけ公開される。既存の共有 KV キーを自動移行しない。旧デッキを移す場合は、実際の所有権を確認したバックアップから移行する。ローカル stdio は従来の保存領域を使用する。
- Workers Logs はアプリが明示的に出す固定メッセージを保存する。呼び出しログは無効、クエリは削除、トレースは1%サンプリングで保存を無効にする。既存のログ転送や WAF ログには別のプライバシー設定が適用される。

[OpenAI MCP Authentication](https://developers.openai.com/plugins/build/auth) · [MCP Authorization](https://modelcontextprotocol.io/specification/) · [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) · [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) · [Scryfall API](https://scryfall.com/docs/api)
