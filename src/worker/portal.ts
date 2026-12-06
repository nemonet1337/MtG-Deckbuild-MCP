import { isAccessIssuer, verifyAccessApplicationToken } from "./access.js";
import { digest, Env } from "./security.js";

export async function authenticatePortal(request: Request, env: Env): Promise<string | Response> {
  const {
    PORTAL_UPSTREAM_ORIGIN: origin,
    PORTAL_ACCESS_ISSUER: issuer,
    PORTAL_ACCESS_AUDIENCE: audience,
    PORTAL_ACCESS_CLIENT_IDS: allowedIds
  } = env;
  const clientIds = (allowedIds ?? "").split(",").map((id) => id.trim());
  const upstream = origin ? URL.parse(origin) : null;
  if (!upstream || upstream.protocol !== "https:" || upstream.origin !== origin ||
    !issuer || !isAccessIssuer(issuer) || !audience ||
    clientIds.some((id) => !/^[A-Za-z0-9_-]+\.access$/.test(id))) {
    return new Response("Portal authentication is unavailable", { status: 503 });
  }
  if (new URL(request.url).origin !== origin) return new Response("Not found", { status: 404 });

  const claims = await verifyAccessApplicationToken(request, issuer, audience);
  if (!claims) return new Response("Access application token required", { status: 401 });
  // Access represents a service token by its signed Client ID and an empty subject.
  if (claims.sub !== "" || typeof claims.common_name !== "string" || !clientIds.includes(claims.common_name)) {
    return new Response("Forbidden service identity", { status: 403 });
  }
  return digest(JSON.stringify(["portal", issuer, audience, claims.common_name]));
}
