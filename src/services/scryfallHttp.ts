import { USER_AGENT } from "../config.js";
import { allowedHttps, readBody } from "./http.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SCRYFALL_HOSTS = new Set(["api.scryfall.com"]);
export const SCRYFALL_TIMEOUT_MS = 4_000;
export const SCRYFALL_INTERVAL_MS = 525;

export function validScryfallRequest(url: URL, method: string): boolean {
  if (!allowedHttps(url, SCRYFALL_HOSTS)) return false;
  if (method === "POST") return url.pathname === "/cards/collection" && !url.search;
  return method === "GET" && ["/cards/search", "/cards/named", "/cards/random", "/cards/autocomplete"].includes(url.pathname);
}

export async function fetchScryfall(url: string, body?: string): Promise<Response> {
  const method = body === undefined ? "GET" : "POST";
  if (!validScryfallRequest(new URL(url), method)) return new Response(null, { status: 502 });

  try {
    const response = await fetch(url, {
      method,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(SCRYFALL_TIMEOUT_MS),
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" })
      }
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status >= 400 ? response.status : 502 });
    }
    const bytes = await readBody(response.body, MAX_RESPONSE_BYTES);
    return new Response(bytes, {
      headers: { "Content-Type": "application/json", "Content-Length": String(bytes.byteLength) }
    });
  } catch (error) {
    return new Response(null, {
      status: error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? 504 : 502
    });
  }
}
