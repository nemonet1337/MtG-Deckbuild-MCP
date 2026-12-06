import { WorkerTransport } from "agents/mcp";
import { JSONRPCMessageSchema, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "./server.js";
import { BodyTooLarge } from "./services/http.js";
import { KVDeckStore } from "./services/kvDeckStore.js";
import { ScryfallTransport } from "./services/scryfall.js";
import { handleOAuth, oauthConfig } from "./worker/oauth.js";
import { authenticatePortal } from "./worker/portal.js";
import {
  AS_METADATA, AUTH_PATH, Env, HEAVY_TOOLS, MCP_PATH, PORTAL_PATH, REGISTRATION_PATH, RESOURCE_METADATA,
  STAGED_PATH, TOKEN_PATH, boundedBody, digest, limited, mediaType, originAllowed, secureResponse
} from "./worker/security.js";

export { ScryfallGateway } from "./worker/scryfallGateway.js";

const MAX_MCP_BODY = 64 * 1024;
const MCP_ALLOW = "POST, OPTIONS";
const METADATA_ALLOW = "GET, HEAD, OPTIONS";
const OAUTH_PATHS = new Set([AS_METADATA, AUTH_PATH, TOKEN_PATH, REGISTRATION_PATH,
  RESOURCE_METADATA, RESOURCE_METADATA + MCP_PATH, RESOURCE_METADATA + STAGED_PATH]);

function corsMethods(path: string): string | undefined {
  if ([MCP_PATH, STAGED_PATH, PORTAL_PATH, TOKEN_PATH, REGISTRATION_PATH].includes(path)) return MCP_ALLOW;
  if (OAUTH_PATHS.has(path) && path !== AUTH_PATH) return METADATA_ALLOW;
  return undefined;
}

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

function scryfallTransport(env: Env, ctx: ExecutionContext, origin: string): ScryfallTransport {
  const gateway = env.SCRYFALL.getByName("scryfall-v1");
  return async (url, body) => {
    const random = new URL(url).pathname === "/cards/random";
    if (random) return gateway.fetch(url);
    const hash = await digest(JSON.stringify([url, body]));
    const key = new Request(`${origin}/_cache/scryfall/v1/${hash}`);
    const cached = await caches.default.match(key).catch(() => undefined);
    if (cached) return cached;
    const response = await gateway.fetch(url, { method: body === undefined ? "GET" : "POST", body });
    if (response.ok) {
      const cacheable = new Response(response.clone().body, {
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" }
      });
      ctx.waitUntil(caches.default.put(key, cacheable).catch(() => {}));
    }
    return response;
  };
}

interface McpPrincipal {
  key: string;
  deckOwner?: string;
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext, principal?: McpPrincipal): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: MCP_ALLOW } });
  }
  if (mediaType(request) !== "application/json") {
    return rpcError(415, -32600, "Content-Type must be application/json");
  }
  const version = request.headers.get("MCP-Protocol-Version");
  if (version !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return rpcError(400, -32600, "Unsupported MCP protocol version");
  }

  const key = principal?.key ?? await digest(request.headers.get("CF-Connecting-IP") ?? "unknown");
  const quota = principal ? env.USER_LIMIT : env.PUBLIC_LIMIT;
  if (!(await quota.limit({ key: `mcp:${key}` })).success) return limited();

  const body = await boundedBody(request, MAX_MCP_BODY);
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return rpcError(400, -32700, "Invalid JSON");
  }
  const parsed = JSONRPCMessageSchema.safeParse(message);
  if (!parsed.success) return rpcError(400, -32600, "Invalid JSON-RPC message");

  if ("method" in parsed.data && parsed.data.method === "tools/call") {
    const name = parsed.data.params?.name;
    if (typeof name === "string" && HEAVY_TOOLS.has(name) &&
      !(await env.TOOL_LIMIT.limit({ key: `tool:${key}:${name}` })).success) return limited();
  }

  const url = new URL(request.url);
  const server = createServer({
    deckStore: principal?.deckOwner && env.DECKS ? new KVDeckStore(env.DECKS) : null,
    deckOwner: principal?.deckOwner,
    scryfallTransport: scryfallTransport(env, ctx, url.origin)
  });
  const transport = new WorkerTransport({ enableJsonResponse: true });
  const headers = new Headers({ "Content-Type": "application/json", Accept: request.headers.get("Accept") ?? "" });
  if (version !== null) headers.set("MCP-Protocol-Version", version);
  const sanitized = new Request(url, { method: "POST", headers });
  await server.connect(transport);
  try {
    return await transport.handleRequest(sanitized, { parsedBody: parsed.data });
  } finally {
    await server.close();
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const mcp = path === MCP_PATH || path === STAGED_PATH || path === PORTAL_PATH;
  if (path === "/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    return new Response(request.method === "HEAD" ? null : "MtG Deckbuild MCP server. Connect your MCP client to /mcp.",
      { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (!mcp && !OAUTH_PATHS.has(path)) return new Response("Not found", { status: 404 });
  if (mcp && url.search) return new Response("Unexpected query parameters", { status: 400 });

  const portalMode = env.MCP_PORTAL_MODE ?? "off";
  if (!["off", "staged", "enforced"].includes(portalMode)) return new Response(null, { status: 503 });
  if (path === PORTAL_PATH || portalMode === "enforced") {
    if (portalMode === "off" || (path !== MCP_PATH && path !== PORTAL_PATH)) {
      return new Response("Not found", { status: 404 });
    }
    const service = await authenticatePortal(request, env);
    if (typeof service !== "string") return service;
    return handleMcp(request, env, ctx, { key: service });
  }

  const mode = env.OAUTH_MODE ?? "legacy";
  if (mode !== "staged" && mode !== "enforced" && mode !== "legacy") return new Response(null, { status: 503 });

  const legacy = path === MCP_PATH && mode !== "enforced";
  const allow = corsMethods(path);
  const preflight = () => {
    const method = request.headers.get("Access-Control-Request-Method");
    return method === null || allow?.split(", ").includes(method)
      ? new Response(null, { status: 204 })
      : new Response(null, { status: 405, headers: { Allow: allow ?? "" } });
  };
  if (legacy && request.method === "OPTIONS") return preflight();
  if (legacy) return handleMcp(request, env, ctx);
  if (mode === "legacy" || (mode === "staged" && path === RESOURCE_METADATA + MCP_PATH)) {
    return new Response("Not found", { status: 404 });
  }
  const config = oauthConfig(env);
  if (!config) return new Response("OAuth is unavailable", { status: 503 });
  if (request.method === "OPTIONS" && allow && url.origin === config.issuer) return preflight();
  return handleOAuth(request, env, ctx, config, (req, bindings, execution, owner) =>
    handleMcp(req, bindings, execution, { key: owner, deckOwner: owner })
  );
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const allow = corsMethods(path);
    if (allow && !originAllowed(request, env)) {
      return secureResponse(new Response("Forbidden origin", { status: 403 }));
    }
    const origin = allow ? request.headers.get("Origin") : undefined;
    try {
      return secureResponse(await route(request, env, ctx), origin, request.method === "OPTIONS" ? allow : undefined);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return secureResponse(rpcError(413, -32600, "Request body is too large"), origin);
      }
      console.error("Worker request failed");
      return secureResponse(rpcError(503, -32603, "Service unavailable"), origin);
    }
  }
} satisfies ExportedHandler<Env>;
