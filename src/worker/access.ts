import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function isAccessIssuer(issuer: string): boolean {
  return /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer);
}

export async function verifyAccessApplicationToken(request: Request, issuer: string, audience: string) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || token.length > 8192 || !isAccessIssuer(issuer)) return null;

  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
      timeoutDuration: 3000,
      [customFetch]: (url, init) => fetch(url, { ...init, redirect: "manual" })
    });
    keySets.set(issuer, keys);
  }

  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat"]
    });
    return payload.type === "app" ? payload : null;
  } catch {
    return null;
  }
}
