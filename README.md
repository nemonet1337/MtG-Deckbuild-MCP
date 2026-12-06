# MtG-Deckbuild-MCP

[日本語](README_ja.md)

An MCP server for building and analyzing Magic: The Gathering decks with Scryfall card data. It can look up localized cards, recommend cards by format and budget, and analyze an existing decklist. Fork the repository to run it locally or deploy an endpoint in your own Cloudflare account.

## Choose how to run it

| Setup | What your MCP client connects to | Use it for |
| --- | --- | --- |
| [Local or self-hosted Node.js](#run-with-nodejs-and-stdio) | A local `node` process over stdio | Desktop MCP clients and personal JSON deck storage |
| [Your own Cloudflare Worker](#deploy-a-worker-in-your-cloudflare-account) | Your Worker's HTTPS `/mcp` endpoint | Remote clients connecting directly, with optional Worker-hosted OAuth |
| [Your own Cloudflare MCP Server Portal](#connect-your-cloudflare-mcp-server-portal) | Your Portal's HTTPS `/mcp` endpoint | Cloudflare Access user sign-in and a dedicated Service Token between Portal and Worker |

The Node.js entry point speaks stdio. This repository's Streamable HTTP server runs on Cloudflare Workers.

## Fork and install

Fork this repository on GitHub, then replace `YOUR_GITHUB_USER` with the owner of your fork. CI uses Node.js `24.22.1` and npm `10.9.2`.

```bash
git clone https://github.com/YOUR_GITHUB_USER/MtG-Deckbuild-MCP.git
cd MtG-Deckbuild-MCP
npm ci
```

## Run with Node.js and stdio

```bash
npm run build
```

Add this server to your MCP client's stdio configuration. Use the absolute path to the build on the machine that launches the MCP process.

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

The client starts the process. If it cannot find `node`, use the absolute path to the Node.js executable. Decks are stored in `~/.mtg-deckbuild-mcp/decks/` under the process user's home directory.

## Deploy a Worker in your Cloudflare account

Use [`wrangler.oss.jsonc`](wrangler.oss.jsonc) as your configuration. Pass `--config wrangler.oss.jsonc` when running Wrangler, including in any Cloudflare build integration for your fork.

1. Set `name` to your Worker name. Choose three distinct, unused `namespace_id` values in your account for the rate limiter bindings.
2. For a public deployment, add your Worker hostname under `routes`. Use a hostname from a zone you manage. Keep the `SCRYFALL` Durable Object binding and its migration.

   ```json
   {
     "routes": [
       { "pattern": "mtg-mcp.example.com", "custom_domain": true }
     ]
   }
   ```

3. Choose authentication before exposing the endpoint. For direct remote use with the built-in OAuth provider, configure your Access application, OAuth KV, callback URL, and Workers Secrets using the [independent OAuth guide](docs/worker-rollout.md). For a new public deployment, set `OAUTH_MODE=enforced` before deploying. For Portal-managed access, follow the [Portal setup](#connect-your-cloudflare-mcp-server-portal). The template starts with `OAUTH_MODE=legacy`, which allows unauthenticated requests to `/mcp`. Use that mode for local development or an existing connection during a controlled migration.
4. Sign in to your own account, validate the configuration, and deploy.

   ```bash
   npx wrangler login
   npm run build
   npx wrangler deploy --config wrangler.oss.jsonc --dry-run
   npx wrangler deploy --config wrangler.oss.jsonc
   ```

For a direct remote connection, add your own Worker URL, such as `https://mtg-mcp.example.com/mcp`, to a Streamable HTTP client. With staged standalone OAuth, use `/mcp/oauth` to verify the authenticated connection. The optional `DECKS` KV binding enables personal deck storage on the independent OAuth route.

### Test the Worker locally

Start the Worker with the OSS template. In legacy mode, the following request should return the server's MCP initialization result.

```bash
npx wrangler dev --config wrangler.oss.jsonc
```

```bash
curl -fsS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-check","version":"1"}}}'
```

## Connect your Cloudflare MCP Server Portal

Use two hostnames in your account, for example `mcp.example.com` for the Portal and `mtg-mcp.example.com` for the upstream Worker. Client sign-in happens at the Portal. The Portal reaches the Worker using a dedicated Access Service Token.

1. Create an Access application for the upstream path and a **Service Auth** policy that allows the Portal's dedicated Service Token. For a new deployment, protect `/mcp`. If you already have a working direct client, protect only `/mcp/portal` while verifying the new connection.
2. Add these variables to `vars` in `wrangler.oss.jsonc` using values from your account.

   | Variable | Value |
   | --- | --- |
   | `MCP_PORTAL_MODE` | `enforced` for a new Portal-only deployment. Use `staged` to keep the existing `/mcp` available during the trial. |
   | `PORTAL_UPSTREAM_ORIGIN` | Your Worker origin, such as `https://mtg-mcp.example.com`, with no trailing slash |
   | `PORTAL_ACCESS_ISSUER` | Your Access team origin, such as `https://your-team.cloudflareaccess.com` |
   | `PORTAL_ACCESS_AUDIENCE` | AUD tag of the **upstream Access application** |
   | `PORTAL_ACCESS_CLIENT_IDS` | Client ID of the allowed Access Service Token. Separate multiple IDs with commas during rotation. |

3. Deploy the Worker. In Cloudflare, add it as an upstream MCP server at `https://mtg-mcp.example.com/mcp` for enforced mode or `https://mtg-mcp.example.com/mcp/portal` for staging. For a server registered through the API, the `bearer` auth type accepts custom headers for `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Store the secret in the Portal's upstream credentials. [Cloudflare upstream authentication](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/ai_controls/subresources/mcp/subresources/servers/methods/create/)
4. Add the server to your Portal and set the Portal and server Allow policies for your users. Once the server is **Ready**, connect your MCP client to `https://mcp.example.com/mcp`, complete Access sign-in, list the tools, and call `get_card_details` with `{"name":"Sol Ring"}`. [Cloudflare MCP Server Portals](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/)
5. If migrating an existing endpoint, keep the direct connection available until the trial succeeds. Then add `/mcp` to the upstream Access application with the same AUD, switch to `enforced`, and update the Portal's upstream URL to `/mcp`. To roll back to direct access, restore both the prior Worker mode and the previous Access policy coverage for `/mcp`.

The Worker verifies the signed Access application JWT, including issuer, upstream audience, expiry, and the allowed Service Token Client ID. Portal mode uses Cloudflare Access for user sign-in and runs without the optional Worker OAuth provider, OAuth KV, or redirect URI configuration. [Access application JWT claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)

## Tools and examples

| Tool | What it does |
| --- | --- |
| `search_cards` | Search Scryfall by text, format, colors, and mechanics |
| `get_card_details` | Resolve a card and return rules text, legality, prices, and an image URL |
| `recommend_cards` | Suggest cards for a deck plan by category |
| `build_deck` | Build a deck around a format, colors, strategy, and budget |
| `analyze_deck` | Check card counts, name resolution, legality, and singleton rules |
| `find_tournament_decks` | Return tournament references and available excerpts |
| `deck_wizard` | Ask for missing deck preferences and build from the answers |
| `suggest_budget_alternatives` | Recommend cheaper substitutes and estimate savings |

Personal deck tools are available over stdio and through independent OAuth with the `DECKS` KV binding. These are `save_deck`, `list_decks`, `get_deck`, `update_deck`, and `delete_deck`. Portal connections share a service identity and expose the eight tools above.

**Look up a Japanese printing** with `get_card_details`. Localized names are accepted, and `lang` requests a preferred printing when available. For images, use `imageVersion` and `face`.

```json
{ "name": "太陽の指輪", "lang": "ja", "imageVersion": "large" }
```

**Build a Commander deck** with `build_deck`.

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

For a guided build, call `deck_wizard` with `{}`, merge the user's answers into the returned `state`, and call it again. Once `format` and `colors` are available, `finalize: true` requests a deck immediately.

## Development and data sources

```bash
npm test
npm run build
npx wrangler deploy --config wrangler.oss.jsonc --dry-run
```

Card lookups use Scryfall with timeouts, request limits, and caching. Workers coordinate outgoing Scryfall requests through a Durable Object and apply request and tool rate limits. Tournament references come from MTGDecks, MTGGoldfish, and MTGTop8. Generated lists are starting points. Check current bans and tournament rules before playing. [Scryfall API](https://scryfall.com/docs/api)

[License](LICENSE)
