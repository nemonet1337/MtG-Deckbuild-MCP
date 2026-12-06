import {
  OAuthAuthorizationServer, OAuthError, OAuthResourceServer, insufficientScope
} from "@cloudflare/workers-oauth-provider";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import {
  AUTH_PATH, AUTH_SCOPE, AS_METADATA, Env, MCP_PATH, REGISTRATION_PATH, RESOURCE_METADATA,
  STAGED_PATH, TOKEN_PATH, boundedBody, digest, limited, mediaType
} from "./security.js";

interface GrantProps {
  issuer: string;
  epoch: string;
}

export interface OAuthConfig {
  issuer: string;
  accessIssuer: string;
  accessAudience: string;
  ownerSubject: string;
  epoch: string;
  redirects: Set<string>;
  paths: string[];
}

export function oauthConfig(env: Env): OAuthConfig | null {
  const { OAUTH_ORIGIN, ACCESS_ISSUER, ACCESS_AUDIENCE, ACCESS_OWNER_SUB, OAUTH_GRANT_EPOCH } = env;
  if (!env.OAUTH_KV || !OAUTH_ORIGIN || !ACCESS_ISSUER || !ACCESS_AUDIENCE || !ACCESS_OWNER_SUB || !OAUTH_GRANT_EPOCH) return null;
  try {
    const origin = new URL(OAUTH_ORIGIN);
    if (origin.protocol !== "https:" || OAUTH_ORIGIN !== origin.origin) return null;
    if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(ACCESS_ISSUER)) return null;
    const redirects = new Set((env.OAUTH_REDIRECT_URIS ?? "").split(",").map((uri) => uri.trim()).filter(Boolean));
    if (!redirects.size || [...redirects].some((uri) => {
      const url = new URL(uri);
      return url.protocol !== "https:" || !!(url.username || url.password || url.hash);
    })) return null;
    return {
      issuer: OAUTH_ORIGIN,
      accessIssuer: ACCESS_ISSUER,
      accessAudience: ACCESS_AUDIENCE,
      ownerSubject: ACCESS_OWNER_SUB,
      epoch: OAUTH_GRANT_EPOCH,
      redirects,
      paths: env.OAUTH_MODE === "enforced" ? [MCP_PATH, STAGED_PATH] : [STAGED_PATH]
    };
  } catch {
    return null;
  }
}

let cachedKeys: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

async function accessSubject(request: Request, config: OAuthConfig): Promise<string | null> {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt || jwt.length > 8192) return null;
  if (cachedKeys?.issuer !== config.accessIssuer) {
    cachedKeys = {
      issuer: config.accessIssuer,
      keys: createRemoteJWKSet(new URL("/cdn-cgi/access/certs", config.accessIssuer), {
        timeoutDuration: 3000,
        [customFetch]: (url, init) => fetch(url, { ...init, redirect: "manual" })
      })
    };
  }
  try {
    const { payload } = await jwtVerify(jwt, cachedKeys.keys, {
      issuer: config.accessIssuer,
      audience: config.accessAudience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat"]
    });
    return payload.type === "app" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

function oauthError(): Response {
  return Response.json({ error: "invalid_request" }, { status: 400 });
}

function createAuthorizationServer(config: OAuthConfig, owner: string) {
  return new OAuthAuthorizationServer<Env>({
    issuer: config.issuer,
    resources: config.paths.map((path) => config.issuer + path),
    authorizeEndpoint: config.issuer + AUTH_PATH,
    tokenEndpoint: config.issuer + TOKEN_PATH,
    clientRegistrationEndpoint: config.issuer + REGISTRATION_PATH,
    accessTokenTTL: 600,
    refreshTokenTTL: 7 * 24 * 60 * 60,
    scopesSupported: [AUTH_SCOPE, "offline_access"],
    clientRegistrationCallback: ({ clientMetadata }) => {
      const redirects: unknown = clientMetadata.redirect_uris;
      if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 5 ||
        redirects.some((uri) => typeof uri !== "string" || !config.redirects.has(uri))) {
        return { description: "Unregistered redirect URI." };
      }
    },
    tokenExchangeCallback: ({ userId, props }) => {
      if (userId !== owner || props?.issuer !== config.issuer || props?.epoch !== config.epoch) {
        throw new OAuthError("invalid_grant", { description: "Authorization is no longer valid." });
      }
    },
    onError: ({ status, code, headers }) => {
      // Provider descriptions can contain request-derived values.
      return Response.json({ error: code }, { status, headers });
    }
  });
}

type McpHandler = (request: Request, env: Env, ctx: ExecutionContext, owner: string) => Promise<Response>;

export async function handleOAuth(
  request: Request, env: Env, ctx: ExecutionContext, config: OAuthConfig, mcp: McpHandler
): Promise<Response> {
  const url = new URL(request.url);
  if (url.origin !== config.issuer) return new Response("Not found", { status: 404 });
  const path = url.pathname;
  const owner = await digest(JSON.stringify([config.accessIssuer, config.ownerSubject]));
  const server = createAuthorizationServer(config, owner);
  const resourcePath = path === RESOURCE_METADATA ? config.paths[0] :
    path.startsWith(RESOURCE_METADATA) ? path.slice(RESOURCE_METADATA.length) : path;

  if (config.paths.includes(resourcePath)) {
    const resource = new OAuthResourceServer<Env, GrantProps>({
      resourceMetadata: {
        resource: config.issuer + resourcePath,
        authorization_servers: [config.issuer],
        bearer_methods_supported: ["header"]
      },
      requiredScopes: [AUTH_SCOPE],
      validateToken: (bindings) => async (audience, token) => {
        if (token.length > 2048) return null;
        const validated = await server.validateToken<GrantProps>(audience, token, bindings);
        return validated?.props.issuer === config.issuer && validated.props.epoch === config.epoch ? validated : null;
      },
      handler: {
        async fetch(req, bindings, authCtx) {
          if (authCtx.auth.userId !== owner) {
            return new Response("Forbidden", { status: 403 });
          }
          if (!authCtx.auth.scope.includes(AUTH_SCOPE)) return insufficientScope(authCtx.auth, [AUTH_SCOPE]);
          return mcp(req, bindings, ctx, owner);
        }
      }
    });
    const resourceRequest = path === RESOURCE_METADATA
      ? new Request(config.issuer + RESOURCE_METADATA + resourcePath + url.search, { method: request.method })
      : request;
    return resource.fetch(resourceRequest, env, ctx);
  }
  if (path === AS_METADATA) {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    return server.fetch(request, env, ctx);
  }

  if (![AUTH_PATH, TOKEN_PATH, REGISTRATION_PATH].includes(path)) return new Response("Not found", { status: 404 });
  const allow = path === AUTH_PATH ? "GET, POST" : "POST";
  if (request.method !== "POST" && !(path === AUTH_PATH && request.method === "GET")) {
    return new Response(null, { status: 405, headers: { Allow: allow } });
  }
  const key = await digest(request.headers.get("CF-Connecting-IP") ?? "unknown");
  if (!(await env.PUBLIC_LIMIT.limit({ key: `oauth:${path}:${key}` })).success) return limited();

  if (request.method === "POST") {
    const expected = path === REGISTRATION_PATH ? "application/json" : "application/x-www-form-urlencoded";
    if (mediaType(request) !== expected) return new Response(null, { status: 415 });
    const body = await boundedBody(request, 16_384);
    request = new Request(url, { method: "POST", headers: request.headers, body });
  }

  if (path !== AUTH_PATH) return server.fetch(request, env, ctx);
  const origin = request.headers.get("Origin");
  if (request.method === "POST" && origin !== null && origin !== config.issuer) {
    return new Response("Forbidden", { status: 403 });
  }
  const subject = await accessSubject(request, config);
  if (!subject) return new Response("Sign in to Cloudflare Access", { status: 401 });
  if (subject !== config.ownerSubject) return new Response("Forbidden", { status: 403 });
  const api = server.getOAuthApi(env);

  try {
    if (request.method === "GET") {
      const auth = await api.parseAuthRequest(request);
      if (!auth.resource || !config.redirects.has(auth.redirectUri) ||
        auth.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(auth.codeChallenge ?? "") ||
        auth.scope.some((scope) => scope !== AUTH_SCOPE && scope !== "offline_access")) return oauthError();

      const { handle, headers } = await api.beginConsent(auth);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      // Only a provider-generated, URL-safe handle is interpolated into the form.
      if (!/^[\w-]+$/.test(handle)) return oauthError();
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize MtG Deckbuild</title>
        <h1>Authorize MtG Deckbuild</h1><p>Allow the registered client to use MCP tools as your account?</p>
        <form method="post" action="${AUTH_PATH}"><input type="hidden" name="handle" value="${handle}">
        <button name="decision" value="allow">Allow</button><button name="decision" value="deny">Deny</button>
        </form></html>`, { headers });
    }

    const form = new URLSearchParams(await request.text());
    const handle = form.get("handle");
    if (!handle || !/^[\w-]{1,200}$/.test(handle)) return oauthError();
    if (form.get("decision") === "deny") {
      const { headers } = await api.denyConsent(request, handle);
      return new Response(null, { status: 303, headers });
    }
    if (form.get("decision") !== "allow") return oauthError();
    const { request: approved, headers } = await api.approveConsent(request, handle);
    if (!config.redirects.has(approved.redirectUri)) return oauthError();
    const scope = approved.scope.includes("offline_access") ? [AUTH_SCOPE, "offline_access"] : [AUTH_SCOPE];
    const { redirectTo } = await api.completeAuthorization({
      request: approved,
      userId: owner,
      scope,
      metadata: {},
      props: { issuer: config.issuer, epoch: config.epoch } satisfies GrantProps
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 303, headers });
  } catch {
    return oauthError();
  }
}
