import { BodyTooLarge, readBody } from "../services/http.js";

export const AUTH_SCOPE = "mcp:use";
export const MCP_PATH = "/mcp";
export const PORTAL_PATH = "/mcp/portal";
export const STAGED_PATH = "/mcp/oauth";
export const AUTH_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/oauth/token";
export const REGISTRATION_PATH = "/oauth/register";
export const AS_METADATA = "/.well-known/oauth-authorization-server";
export const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

export const HEAVY_TOOLS = new Set([
  "recommend_cards", "build_deck", "analyze_deck", "find_tournament_decks",
  "deck_wizard", "suggest_budget_alternatives"
]);

export interface Env {
  DECKS?: KVNamespace;
  OAUTH_KV?: KVNamespace;
  MCP_PORTAL_MODE?: "off" | "staged" | "enforced";
  PORTAL_UPSTREAM_ORIGIN?: string;
  PORTAL_ACCESS_ISSUER?: string;
  PORTAL_ACCESS_AUDIENCE?: string;
  PORTAL_ACCESS_CLIENT_IDS?: string;
  OAUTH_MODE?: "legacy" | "staged" | "enforced";
  OAUTH_ORIGIN?: string;
  OAUTH_GRANT_EPOCH?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  ACCESS_OWNER_SUB?: string;
  OAUTH_REDIRECT_URIS?: string;
  MCP_ALLOWED_ORIGINS?: string;
  USER_LIMIT: RateLimit;
  TOOL_LIMIT: RateLimit;
  PUBLIC_LIMIT: RateLimit;
  SCRYFALL: DurableObjectNamespace;
}

export async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function limited(): Response {
  return new Response("Rate limit exceeded", { status: 429, headers: { "Retry-After": "60" } });
}

export function originAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return true;
  return origin === new URL(request.url).origin ||
    (env.MCP_ALLOWED_ORIGINS ?? "").split(",").some((allowed) => allowed.trim() === origin && origin.startsWith("https://"));
}

export function secureResponse(response: Response, corsOrigin?: string | null, corsMethods?: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  for (const name of [...headers.keys()]) {
    if (name.startsWith("access-control-")) headers.delete(name);
  }
  if (corsOrigin !== undefined) {
    headers.append("Vary", "Origin");
    if (corsOrigin) {
      headers.set("Access-Control-Allow-Origin", corsOrigin);
      headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Retry-After, MCP-Protocol-Version");
      if (response.status === 204 && corsMethods) {
        headers.set("Access-Control-Allow-Methods", corsMethods);
        headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id");
      }
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

export function mediaType(request: Request): string {
  return request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
}

export async function boundedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const length = request.headers.get("Content-Length");
  if (length && Number(length) > limit) throw new BodyTooLarge();
  return readBody(request.body, limit);
}
