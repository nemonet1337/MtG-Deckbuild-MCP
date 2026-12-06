# MtG-Deckbuild-MCP

[English](README.md)

Scryfall のカードデータを使い、Magic: The Gathering のデッキを構築・分析する MCP サーバーです。日本語のカード名での検索、フォーマットや予算に合わせた提案、既存デッキリストの分析ができます。リポジトリをフォークして、手元の端末や自分の Cloudflare アカウントで運用できます。

## 起動方法を選ぶ

| 構成 | MCP クライアントの接続先 | 用途 |
| --- | --- | --- |
| [Node.js でローカル起動・セルフホスト](#nodejs-と-stdio-で起動) | stdio で起動する `node` プロセス | デスクトップの MCP クライアント、個人デッキの JSON 保存 |
| [自分の Cloudflare Worker](#自分の-cloudflare-アカウントにデプロイ) | Worker の HTTPS `/mcp` | リモートクライアントからの直接接続。Worker 内蔵 OAuth を選択可能 |
| [自分の Cloudflare MCP Server Portal](#自分の-cloudflare-mcp-server-portal-に接続) | Portal の HTTPS `/mcp` | 利用者は Cloudflare Access、Portal から Worker へは専用 Service Token で認証 |

Node.js 版は stdio で通信します。このリポジトリの Streamable HTTP サーバーは Cloudflare Workers 上で動作します。

## フォークとインストール

GitHub でこのリポジトリをフォークし、`YOUR_GITHUB_USER` をフォーク先の所有者名に置き換えます。CI では Node.js `24.22.1` と npm `10.9.2` を使っています。

```bash
git clone https://github.com/YOUR_GITHUB_USER/MtG-Deckbuild-MCP.git
cd MtG-Deckbuild-MCP
npm ci
```

## Node.js と stdio で起動

```bash
npm run build
```

MCP クライアントの stdio 設定に追加します。MCP プロセスを起動するマシン上での、ビルド成果物への絶対パスを指定してください。

```json
{
  "mcpServers": {
    "mtg-deckbuild": {
      "command": "node",
      "args": ["/path/to/MtG-Deckbuild-MCP/dist/index.js"]
    }
  }
}
```

プロセスはクライアントが起動します。`node` が見つからない場合は、Node.js 実行ファイルの絶対パスを指定します。デッキは、起動ユーザーのホームディレクトリ配下の `~/.mtg-deckbuild-mcp/decks/` に保存されます。

## 自分の Cloudflare アカウントにデプロイ

[`wrangler.oss.jsonc`](wrangler.oss.jsonc) を使います。フォーク先の Cloudflare Builds で実行する場合も、Wrangler に `--config wrangler.oss.jsonc` を渡してください。

1. `name` に自分の Worker 名を設定し、3つのレート制限バインディングにアカウント内で未使用の異なる `namespace_id` を指定します。
2. 公開デプロイでは、管理しているゾーンのホスト名を `routes` に追加します。`SCRYFALL` の Durable Object バインディングとマイグレーションも使用します。

   ```json
   {
     "routes": [
       { "pattern": "mtg-mcp.example.com", "custom_domain": true }
     ]
   }
   ```

3. エンドポイントを公開する前に認証方式を決めます。直接接続で内蔵 OAuth を使う場合は、[独立 OAuth の手順](docs/worker-rollout.md)に沿って Access アプリ、OAuth 用 KV、コールバック URL、Workers Secrets を設定します。新規で公開する場合は、デプロイ前に `OAUTH_MODE=enforced` を指定します。Portal を使う場合は[次の Portal 手順](#自分の-cloudflare-mcp-server-portal-に接続)へ進みます。テンプレートの初期値 `OAUTH_MODE=legacy` では `/mcp` に認証なしで接続できるため、ローカル開発や管理下での段階移行に使います。
4. 自分の Cloudflare アカウントにログインし、設定を検証してデプロイします。

   ```bash
   npx wrangler login
   npm run build
   npx wrangler deploy --config wrangler.oss.jsonc --dry-run
   npx wrangler deploy --config wrangler.oss.jsonc
   ```

直接接続では、Streamable HTTP 対応クライアントに自分の Worker URL（例 `https://mtg-mcp.example.com/mcp`）を登録します。独立 OAuth の段階移行中は `/mcp/oauth` で認証付き接続を試せます。任意の `DECKS` KV バインディングを設定すると、独立 OAuth 経路で個人デッキを保存できます。

### Worker をローカルで確認する

OSS 向け設定で起動します。legacy モードでは、別のターミナルで以下を実行すると MCP の初期化結果が返ります。

```bash
npx wrangler dev --config wrangler.oss.jsonc
```

```bash
curl -fsS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-check","version":"1"}}}'
```

## 自分の Cloudflare MCP Server Portal に接続

自分のアカウントに Portal 用と上流 Worker 用のホスト名を用意します。以下では `mcp.example.com` と `mtg-mcp.example.com` を使います。利用者は Portal にログインし、Portal は専用 Access Service Token で Worker に接続します。

1. 上流パス用の Access アプリを用意し、Portal 専用の Service Token を許可する **Service Auth** ポリシーを設定します。新規運用では `/mcp` を保護します。既に直接接続がある場合は、試験中は `/mcp/portal` だけを保護します。
2. 自分のアカウントの値を `wrangler.oss.jsonc` の `vars` に追加します。

   | 変数 | 値 |
   | --- | --- |
   | `MCP_PORTAL_MODE` | Portal 専用で新規運用する場合は `enforced`。既存の `/mcp` を残して試す場合は `staged`。 |
   | `PORTAL_UPSTREAM_ORIGIN` | 自分の Worker のオリジン。例 `https://mtg-mcp.example.com`。末尾スラッシュは省略。 |
   | `PORTAL_ACCESS_ISSUER` | 自分の Access チームのオリジン。例 `https://your-team.cloudflareaccess.com`。 |
   | `PORTAL_ACCESS_AUDIENCE` | **上流側 Access アプリ**の AUD タグ |
   | `PORTAL_ACCESS_CLIENT_IDS` | 許可する Access Service Token の Client ID。ローテーション時は複数 ID をカンマ区切りで指定可能。 |

3. Worker をデプロイし、Cloudflare に上流 MCP サーバーを登録します。URL は enforced なら `https://mtg-mcp.example.com/mcp`、staged なら `https://mtg-mcp.example.com/mcp/portal` です。API で登録する場合、認証方式 `bearer` のカスタムヘッダーとして `CF-Access-Client-Id` と `CF-Access-Client-Secret` を設定できます。Secret は Portal の上流認証情報として管理します。 [Cloudflare の上流認証 API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/ai_controls/subresources/mcp/subresources/servers/methods/create/)
4. Portal に上流サーバーを追加し、Portal とサーバーの Allow ポリシーで利用者を許可します。上流の表示が **Ready** になったら、MCP クライアントから `https://mcp.example.com/mcp` に接続し、Access にログインします。ツール一覧を取得し、`get_card_details` に `{"name":"Sol Ring"}` を渡して取得できることを確認します。 [Cloudflare MCP Server Portals](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/)
5. 既存接続の移行では、試験成功まで直接接続を維持します。成功したら上流 Access アプリに同じ AUD で `/mcp` を追加し、`enforced` に切り替え、Portal の上流 URL も `/mcp` に変更します。直接接続に戻す場合は、Worker のモードと `/mcp` に適用される Access ポリシーの両方を元に戻します。

Worker は Access の署名付きアプリケーション JWT を検証し、発行元、上流アプリの audience、有効期限、許可された Service Token の Client ID を確認します。Portal モードの利用者認証は Cloudflare Access が担当し、Worker 内蔵の OAuth Provider、OAuth KV、コールバック URI の設定なしで動作します。 [Access アプリケーショントークンの仕様](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)

## ツールと使用例

| ツール | 用途 |
| --- | --- |
| `search_cards` | Scryfall のテキスト、フォーマット、色、ギミックでカードを検索 |
| `get_card_details` | カード名を解決し、ルールテキスト・リーガリティ・価格・画像 URL を取得 |
| `recommend_cards` | デッキ方針に応じたカードをカテゴリ別に提案 |
| `build_deck` | フォーマット、色、戦略、予算に合わせてデッキを構築 |
| `analyze_deck` | 枚数、カード名の解決、リーガリティ、シングルトンを確認 |
| `find_tournament_decks` | 大会結果の出典と取得できた抜粋を返す |
| `deck_wizard` | 不足している希望条件を質問し、回答をもとにデッキを構築 |
| `suggest_budget_alternatives` | 安価な代替候補と概算節約額を提案 |

stdio と、`DECKS` KV をバインドした独立 OAuth では、`save_deck`、`list_decks`、`get_deck`、`update_deck`、`delete_deck` も利用できます。Portal 経由ではサービス主体を共有し、上表の8ツールを公開します。

**日本語版のカードを取得する**には `get_card_details` を使います。翻訳されたカード名でも検索でき、`lang` で希望する印刷言語を指定できます。画像サイズや面の指定には `imageVersion` と `face` を使います。

```json
{ "name": "太陽の指輪", "lang": "ja", "imageVersion": "large" }
```

**統率者デッキを構築する**には `build_deck` を使います。

```json
{
  "format": "commander",
  "colors": ["G", "U"],
  "strategy": "Simic landfall ramp",
  "mechanics": ["landfall", "ramp", "draw"],
  "commander": "Aesi, Tyrant of Gyre Strait",
  "budget": "mid",
  "powerLevel": "focused"
}
```

対話形式で構築する場合は `deck_wizard` に `{}` を渡し、返された `state` に回答を反映して再度呼び出します。`format` と `colors` が揃ったら、`finalize: true` ですぐに構築を依頼できます。

## 開発とデータの出典

```bash
npm test
npm run build
npx wrangler deploy --config wrangler.oss.jsonc --dry-run
```

Scryfall への通信にはタイムアウト、リクエスト制限、キャッシュが適用されます。Workers では Durable Object が Scryfall への通信を調整し、リクエストやツールのレート制限も適用されます。大会の参照先は MTGDecks、MTGGoldfish、MTGTop8 です。生成デッキは構築のたたき台です。大会に参加する前に、最新の禁止カードと大会規定を確認してください。 [Scryfall API](https://scryfall.com/docs/api)

[ライセンス](LICENSE)
