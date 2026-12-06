import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response } from "miniflare";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { unstable_getMiniflareWorkerOptions } from "wrangler";
import { toolSchemaSignatures } from "./schema.mjs";

const ORIGIN = "https://mtg.example.test";
const ACCESS_ISSUER = "https://test-team.cloudflareaccess.com";
const ACCESS_AUD = "test-audience";
const OWNER = "test-owner";
const REDIRECT = "https://chatgpt.com/connector/oauth/test";
const RESOURCE = ORIGIN + "/mcp/oauth";
const SECRET = "test-bearer-marker-never-log";
const DECK = "3 Confidential card list marker";
const ACCEPT = "application/json, text/event-stream";
const VERSION = "2025-11-25";
const PORTAL_AUD = "test-portal-upstream-audience";
const PORTAL_CLIENT = "test-portal-client.access";
const PORTAL_CONFIG = {
  PORTAL_UPSTREAM_ORIGIN: ORIGIN,
  PORTAL_ACCESS_ISSUER: ACCESS_ISSUER,
  PORTAL_ACCESS_AUDIENCE: PORTAL_AUD,
  PORTAL_ACCESS_CLIENT_IDS: PORTAL_CLIENT
};
const VERIFY = "a".repeat(43);
const logs = [];
const outbound = [];
let tempDirectory;
let mf;
let pair;
let oauthClient;
let accessToken;
let runtimeOptions;

class TestLog extends Log {
  log(message) { logs.push(message); }
}

async function login(subject = OWNER, expiration = "5m", issuer = ACCESS_ISSUER, audience = ACCESS_AUD) {
  return new SignJWT({ type: "app" }).setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(issuer).setAudience(audience).setSubject(subject).setIssuedAt()
    .setExpirationTime(expiration).sign(pair.privateKey);
}

function request(path, options) {
  return mf.dispatchFetch(ORIGIN + path, { redirect: "manual", ...options });
}

function post(path, data, headers = {}, type = "application/json") {
  return request(path, {
    method: "POST",
    headers: { "Content-Type": type, ...headers },
    body: type === "application/json" ? JSON.stringify(data) : new URLSearchParams(data)
  });
}

function rpc(method, params, { token, path = "/mcp/oauth", headers = {}, id = 1 } = {}) {
  return post(path, { jsonrpc: "2.0", id, method, params }, {
    Accept: ACCEPT,
    ...(token && { Authorization: `Bearer ${token}` }),
    ...headers
  });
}

async function authUrl({ resource = RESOURCE, verifier = VERIFY, method = "S256" } = {}) {
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  return "/oauth/authorize?" + new URLSearchParams({
    client_id: oauthClient.client_id, redirect_uri: REDIRECT, response_type: "code",
    state: "test-state", scope: "mcp:use offline_access", resource,
    code_challenge: challenge, code_challenge_method: method
  });
}

async function authorize({ subject, expiration, issuer, audience, ...options } = {}) {
  const assertion = await login(subject, expiration, issuer, audience);
  return request(await authUrl(options), { headers: { "Cf-Access-Jwt-Assertion": assertion } });
}

async function getCode(options) {
  const response = await authorize(options);
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  const handle = /name="handle" value="([^"]+)"/.exec(html)[1];
  const cookie = response.headers.get("Set-Cookie").split(";")[0];
  const data = { handle, decision: "allow" };
  const assertion = await login();
  const headers = { Cookie: cookie, "Cf-Access-Jwt-Assertion": assertion };
  assert.equal((await post("/oauth/authorize", data, { "Cf-Access-Jwt-Assertion": assertion },
    "application/x-www-form-urlencoded")).status, 400);
  const approved = await post("/oauth/authorize", data, headers, "application/x-www-form-urlencoded");
  assert.equal(approved.status, 303, await approved.text());
  const redirect = new URL(approved.headers.get("Location"));
  assert.equal(redirect.origin + redirect.pathname, REDIRECT);
  assert.equal(redirect.searchParams.get("state"), "test-state");
  assert.equal(redirect.searchParams.get("iss"), ORIGIN);
  return redirect.searchParams.get("code");
}

function tokenPost(data) {
  return post("/oauth/token", { client_id: oauthClient.client_id, ...data }, {}, "application/x-www-form-urlencoded");
}

function exchange(code, extra) {
  return tokenPost({
    grant_type: "authorization_code", code, redirect_uri: REDIRECT,
    code_verifier: VERIFY, resource: RESOURCE, ...extra
  });
}

async function issue() {
  const response = await exchange(await getCode());
  assert.equal(response.status, 200);
  return response.json();
}

before(async () => {
  tempDirectory = await mkdtemp(join(tmpdir(), "mtg-worker-test-"));
  execFileSync(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--outdir", tempDirectory], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(tempDirectory, "wrangler.log") }
  });
  pair = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(pair.publicKey), kid: "test", alg: "RS256", use: "sig" };
  const { workerOptions } = unstable_getMiniflareWorkerOptions("wrangler.jsonc");
  runtimeOptions = (mode, extraBindings = {}) => convertV4MiniflareOptions({
    log: new TestLog(LogLevel.VERBOSE),
    handleStructuredLogs: (entry) => logs.push(JSON.stringify(entry)),
    workers: [{
      name: "mtg",
      compatibilityDate: workerOptions.compatibilityDate,
      compatibilityFlags: workerOptions.compatibilityFlags,
      durableObjects: workerOptions.durableObjects,
      modulesRoot: tempDirectory,
      modules: [{ type: "ESModule", path: join(tempDirectory, "worker.js") }],
      bindings: {
        ...(mode && {
          OAUTH_MODE: mode, OAUTH_ORIGIN: ORIGIN, OAUTH_GRANT_EPOCH: "test-epoch",
          ACCESS_ISSUER, ACCESS_AUDIENCE: ACCESS_AUD, ACCESS_OWNER_SUB: OWNER,
          OAUTH_REDIRECT_URIS: REDIRECT
        }),
        MCP_ALLOWED_ORIGINS: "https://allowed.example.test",
        ...extraBindings
      },
      kvNamespaces: { ...(mode && { OAUTH_KV: "test-oauth" }), DECKS: "test-decks" },
      ratelimits: {
        ...workerOptions.ratelimits,
        USER_LIMIT: { ...workerOptions.ratelimits.USER_LIMIT, simple: { limit: 40, period: 60 } },
        TOOL_LIMIT: { ...workerOptions.ratelimits.TOOL_LIMIT, simple: { limit: 2, period: 60 } }
      },
      outboundService: async (req) => {
        const url = new URL(req.url);
        outbound.push({ url, at: Date.now(), authorization: req.headers.get("Authorization") });
        if (url.href === ACCESS_ISSUER + "/cdn-cgi/access/certs") return Response.json({ keys: [jwk] });
        if (url.host === "api.scryfall.com") {
          const name = url.searchParams.get("fuzzy");
          if (name === "Timeout test") await new Promise((resolveWait) => setTimeout(resolveWait, 4500));
          if (name === SECRET) return new Response(`internal upstream value ${SECRET}`, { status: 502 });
          if (name === "Redirect test") return new Response(null, { status: 302, headers: { Location: "https://invalid.example.test/" } });
          return Response.json({ name, lang: "en", type_line: "Artifact", oracle_text: "Test fixture card" });
        }
        return new Response("Unexpected upstream", { status: 502 });
      }
    }]
  });
  mf = new Miniflare(runtimeOptions("enforced"));
  await mf.ready;
}, { timeout: 30_000 });

after(async () => {
  await mf?.dispose();
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
});

test("OAuth discovery, DCR, owner restriction, PKCE, resource binding and token exchange", async () => {
  const missing = await rpc("tools/list");
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("WWW-Authenticate"), /resource_metadata="https:\/\/mtg\.example\.test\/\.well-known\/oauth-protected-resource\/mcp\/oauth"/);
  const metadata = await request("/.well-known/oauth-protected-resource/mcp/oauth");
  assert.equal(metadata.status, 200);
  assert.deepEqual((await metadata.json()).authorization_servers, [ORIGIN]);
  assert.equal((await (await request("/.well-known/oauth-protected-resource")).json()).resource, ORIGIN + "/mcp");
  const server = await (await request("/.well-known/oauth-authorization-server")).json();
  assert.equal(server.issuer, ORIGIN);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.equal(server.registration_endpoint, ORIGIN + "/oauth/register");
  assert.equal(server.revocation_endpoint, ORIGIN + "/oauth/token");
  assert.equal((await post("/oauth/register", { redirect_uris: ["https://wrong.example.test/"] })).status, 400);
  const registration = await post("/oauth/register", {
    client_name: "ChatGPT test", token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], redirect_uris: [REDIRECT], response_types: ["code"]
  });
  oauthClient = await registration.json();
  assert.equal(registration.status, 201, JSON.stringify(oauthClient));
  assert.equal((await request(await authUrl())).status, 401);
  assert.equal((await authorize({ subject: "another-person" })).status, 403);
  assert.equal((await authorize({ expiration: "1s ago" })).status, 401);
  assert.equal((await authorize({ audience: "other-audience" })).status, 401);
  assert.equal((await authorize({ issuer: "https://other-team.cloudflareaccess.com" })).status, 401);
  assert.equal((await authorize({ method: "plain" })).status, 400);
  assert.equal((await authorize({ resource: "https://other.example.test/mcp" })).status, 400);
  const code = await getCode();
  assert.equal((await exchange(code, { code_verifier: "b".repeat(43) })).status, 400);
  assert.equal((await exchange(code, { resource: ORIGIN + "/mcp" })).status, 400);
  const response = await exchange(code);
  assert.equal(response.status, 200, JSON.stringify(response.headers));
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  const tokens = await response.json();
  assert.equal(tokens.resource, RESOURCE);
  assert.equal(tokens.expires_in, 600);
  assert.ok(tokens.refresh_token);
  assert.equal((await exchange(code)).status, 400);
  accessToken = (await issue()).access_token;
  assert.equal((await rpc("tools/list", undefined, { token: accessToken, path: "/mcp" })).status, 401);
});

test("MCP initialize, tool schemas, calls, and existing stdio entry point", async () => {
  const res = await rpc("initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "integration", version: "1" } }, { token: accessToken });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("MCP-Session-Id"), null);
  assert.equal((await res.json()).result.protocolVersion, VERSION);
  const headers = { Accept: ACCEPT, Authorization: `Bearer ${accessToken}`, "MCP-Protocol-Version": VERSION };
  assert.equal((await post("/mcp/oauth", { jsonrpc: "2.0", method: "notifications/initialized" }, headers)).status, 202);

  const expected = JSON.parse(await readFile(new URL("./tool-schemas.json", import.meta.url)));
  const listing = await rpc("tools/list", {}, { token: accessToken });
  assert.equal(listing.headers.get("Cache-Control"), "no-store");
  const { result } = await listing.json();
  assert.deepEqual(toolSchemaSignatures(result.tools), expected);
  assert.ok(result.tools.every(({ inputSchema }) => inputSchema.additionalProperties === false));

  const call = (name, args) => rpc("tools/call", { name, arguments: args }, { token: accessToken });
  const detail = await (await call("get_card_details", { name: "Sol Ring" })).json();
  assert.match(detail.result.content[0].text, /Sol Ring/);
  assert.equal((await (await call("get_card_details", { name: "Sol Ring", extra: true })).json()).result.isError, true);
  assert.equal((await (await call("analyze_deck", { format: "modern", decklist: "999 Island" })).json()).result.isError, true);
  assert.equal((await (await call("missing_tool", {})).json()).result.isError, true);
  assert.equal((await (await rpc("unknown/method", {}, { token: accessToken })).json()).error.code, -32601);
  assert.equal((await (await call("get_deck", { id: "../secret" })).json()).result.isError, true);

  const saved = await (await call("save_deck", { name: "Private", format: "modern", decklist: DECK })).json();
  const deckId = JSON.parse(saved.result.content[0].text).deck.id;
  const storage = await mf.getKVNamespace("DECKS");
  assert.equal((await storage.list({ prefix: "deck:default:" })).keys.length, 0);
  assert.equal((await storage.list({ prefix: "deck:" })).keys.length, 1);
  assert.equal((await rpc("tools/call", { name: "get_deck", arguments: { id: deckId } })).status, 401);
  assert.match((await (await call("get_deck", { id: deckId })).text()), /Confidential card list marker/);

  const client = new Client({ name: "stdio-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--import", "tsx", "src/index.ts"], stderr: "pipe"
    }));
    assert.deepEqual(toolSchemaSignatures((await client.listTools()).tools), expected);
  } finally {
    await client.close();
  }
});

test("HTTP transport rejects wrong origin, methods, media types, oversized streams and invalid JSON-RPC", async () => {
  assert.equal((await rpc("tools/list", {}, { token: accessToken, headers: { Origin: "https://bad.example.test" } })).status, 403);
  const origin = "https://allowed.example.test";
  const preflight = await request("/mcp/oauth", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
  const metadata = await request("/.well-known/oauth-authorization-server", { headers: { Origin: origin } });
  assert.equal(metadata.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal((await request("/mcp/oauth", { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } })).status, 405);
  assert.equal((await request("/mcp/oauth/other")).status, 404);
  assert.equal((await post("/mcp/oauth", {}, { Authorization: `Bearer ${accessToken}` }, "text/plain")).status, 415);
  assert.equal((await rpc("ping", {}, { token: accessToken, headers: { "MCP-Protocol-Version": "1960-01-01" } })).status, 400);
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: ACCEPT, "Content-Type": "application/json" };
  assert.equal((await request("/mcp/oauth", { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await post("/mcp/oauth", [{ jsonrpc: "2.0", id: 1, method: "tools/list" }], headers)).status, 400);
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(65_537));
    controller.close();
  } });
  assert.equal((await request("/mcp/oauth", { method: "POST", headers, body: stream, duplex: "half" })).status, 413);
});

test("expired, invalid, under-scoped, refreshed, and revoked access tokens", async () => {
  assert.equal((await rpc("ping", {}, { token: SECRET })).status, 401);
  const kv = await mf.getKVNamespace("OAUTH_KV");
  const beforeKeys = new Set((await kv.list({ prefix: "token:" })).keys.map(({ name }) => name));
  const tokens = await issue();
  const { name: key } = (await kv.list({ prefix: "token:" })).keys.find(({ name }) => !beforeKeys.has(name));
  const record = await kv.get(key, "json");
  await kv.put(key, JSON.stringify({ ...record, scope: ["offline_access"] }));
  const denied = await rpc("ping", {}, { token: tokens.access_token });
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("WWW-Authenticate"), /insufficient_scope/);
  await kv.put(key, JSON.stringify({ ...record, expiresAt: 1 }));
  assert.equal((await rpc("ping", {}, { token: tokens.access_token })).status, 401);

  const refreshed = await tokenPost({ grant_type: "refresh_token", resource: RESOURCE, refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  const { access_token: valid, refresh_token: refresh } = await refreshed.json();
  assert.equal((await rpc("ping", {}, { token: valid })).status, 200);
  const revoked = await tokenPost({ token: refresh, token_type_hint: "refresh_token" });
  assert.equal(revoked.status, 200);
  assert.equal((await rpc("ping", {}, { token: valid })).status, 401);
});

test("outbound timeouts and redirects are bounded and secrets do not enter errors or logs", async () => {
  accessToken = (await issue()).access_token;
  const call = (name) => rpc("tools/call", { name: "get_card_details", arguments: { name } }, { token: accessToken });
  const concurrent = await Promise.all([call("Parallel card one"), call("Parallel card two")]);
  for (const response of concurrent) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.isError, undefined);
  }
  const starts = outbound.filter(({ url }) => url.searchParams.get("fuzzy")?.startsWith("Parallel card"));
  assert.equal(starts.length, 2);
  assert.ok(starts[1].at - starts[0].at >= 500);
  await (await call("Parallel card one")).text();
  assert.equal(outbound.filter(({ url }) => url.searchParams.get("fuzzy") === "Parallel card one").length, 1);

  const started = Date.now();
  const timeout = await (await call("Timeout test")).json();
  assert.match(timeout.result.content[0].text, /timed out/i);
  assert.ok(Date.now() - started < 6500);
  assert.equal((await (await call("Redirect test")).json()).result.isError, true);
  assert.equal(outbound.some(({ url }) => url.hostname === "invalid.example.test"), false);
  const error = await (await call(SECRET)).text();
  assert.ok(!error.includes(SECRET));
  assert.ok(outbound.every(({ authorization }) => authorization === null));
  for (const secret of [SECRET, DECK, accessToken]) assert.ok(!logs.join("\n").includes(secret));
});

test("authenticated per-user and heavy-tool limits return 429 and Retry-After", async () => {
  for (let i = 0; i < 2; i++) {
    assert.equal((await rpc("tools/call", { name: "deck_wizard", arguments: {} }, { token: accessToken })).status, 200);
  }
  const limited = await rpc("tools/call", { name: "deck_wizard", arguments: {} }, { token: accessToken });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.equal((await rpc("ping", {}, { token: accessToken })).status, 200);
  const registration = await post("/oauth/register", {
    client_name: "Second test client", token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], redirect_uris: [REDIRECT], response_types: ["code"]
  });
  assert.equal(registration.status, 201);
  oauthClient = await registration.json();
  const another = await issue();
  // Saturate one token and probe with the other. A rate window can roll over
  // during the burst or between the two requests, so allow for that boundary.
  let secondStatus;
  for (let attempt = 0; attempt < 3; attempt++) {
    let firstStatus;
    for (let i = 0; i < 81; i++) {
      firstStatus = (await rpc("ping", {}, { token: accessToken })).status;
      if (firstStatus === 429) break;
      assert.equal(firstStatus, 200);
    }
    assert.equal(firstStatus, 429);
    secondStatus = (await rpc("ping", {}, { token: another.access_token })).status;
    if (secondStatus === 429) break;
    assert.equal(secondStatus, 200);
  }
  assert.equal(secondStatus, 429);
});

test("staged deployment keeps legacy MCP usable and storage reserved for the protected route", async () => {
  await mf.setOptions(runtimeOptions("staged"));
  const publicList = await rpc("tools/list", {}, { path: "/mcp" });
  assert.equal(publicList.status, 200);
  const { result } = await publicList.json();
  assert.equal(result.tools.length, 8);
  assert.equal((await rpc("tools/list")).status, 401);
  assert.equal((await request("/.well-known/oauth-protected-resource/mcp")).status, 404);
  assert.equal((await (await request("/.well-known/oauth-protected-resource")).json()).resource, RESOURCE);
});

function serviceAssertion({
  commonName = PORTAL_CLIENT, subject = "", issuer = ACCESS_ISSUER, audience = PORTAL_AUD,
  expires = "5m", type = "app", key = pair.privateKey
} = {}) {
  return new SignJWT({ type, common_name: commonName })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(issuer).setAudience([audience]).setSubject(subject).setIssuedAt().setExpirationTime(expires)
    .sign(key);
}

function portalRpc(method, params, assertion, path = "/mcp/portal") {
  const headers = assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {};
  return rpc(method, params, { path, headers });
}

test("Portal staging authenticates only the allowed Access service and keeps existing MCP available", async () => {
  await mf.setOptions(runtimeOptions(undefined, { MCP_PORTAL_MODE: "staged", ...PORTAL_CONFIG }));
  const assertion = await serviceAssertion();

  assert.equal((await portalRpc("ping", {}, null, "/mcp")).status, 200);
  assert.equal((await portalRpc("ping")).status, 401);
  assert.equal((await rpc("ping", {}, {
    path: "/mcp/portal", headers: { "CF-Access-Client-Id": PORTAL_CLIENT, "CF-Access-Client-Secret": SECRET }
  })).status, 401);

  const forged = await generateKeyPair("RS256");
  for (const claims of [
    { key: forged.privateKey }, { audience: ACCESS_AUD }, { issuer: "https://wrong.cloudflareaccess.com" },
    { expires: "1s ago" }, { type: "org" }
  ]) {
    assert.equal((await portalRpc("ping", {}, await serviceAssertion(claims))).status, 401);
  }
  for (const claims of [{ commonName: "other-service.access" }, { subject: OWNER }]) {
    assert.equal((await portalRpc("ping", {}, await serviceAssertion(claims))).status, 403);
  }

  const response = await portalRpc("initialize", {
    protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "portal-test", version: "1" }
  }, assertion);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("MCP-Session-Id"), null);
  assert.equal((await response.json()).result.protocolVersion, VERSION);
  const portalTools = (await (await portalRpc("tools/list", {}, assertion)).json()).result.tools;
  const legacyTools = (await (await portalRpc("tools/list", {}, null, "/mcp")).json()).result.tools;
  assert.deepEqual(portalTools, legacyTools);
  assert.equal(portalTools.length, 8);

  const details = await portalRpc("tools/call", {
    name: "get_card_details", arguments: { name: "Sol Ring" }
  }, assertion);
  assert.match((await details.json()).result.content[0].text, /Sol Ring/);
  let retryAfter;
  // One rate window can roll over during the burst.
  for (let i = 0; i < 5; i++) {
    const response = await portalRpc("tools/call", { name: "deck_wizard", arguments: {} }, assertion);
    if (response.status === 429) {
      retryAfter = response.headers.get("Retry-After");
      break;
    }
    assert.equal(response.status, 200);
  }
  assert.equal(retryAfter, "60");
  assert.ok(!logs.join("\n").includes(assertion));
});

test("Portal enforcement closes the direct route without enabling standalone OAuth", async () => {
  await mf.setOptions(runtimeOptions(undefined, { MCP_PORTAL_MODE: "staged" }));
  assert.equal((await portalRpc("ping", {}, null, "/mcp")).status, 200);
  assert.equal((await portalRpc("ping")).status, 503);

  await mf.setOptions(runtimeOptions("enforced", { MCP_PORTAL_MODE: "enforced", ...PORTAL_CONFIG }));
  assert.equal((await portalRpc("ping", {}, null, "/mcp")).status, 401);
  assert.equal((await portalRpc("ping", {}, await serviceAssertion(), "/mcp")).status, 200);
  assert.equal((await portalRpc("ping", {}, await serviceAssertion())).status, 200);
  assert.equal((await request("/.well-known/oauth-authorization-server")).status, 404);
  assert.equal((await request("/mcp/oauth")).status, 404);
  assert.equal((await request("/oauth/token")).status, 404);
});
