import { allowedHttps, readBody } from "./http.js";
import { USER_AGENT } from "../config.js";
import { FORMAT_LABELS, MtgFormat } from "../types/mtg.js";

export type TournamentReference = {
  source: string;
  title: string;
  trust: "untrusted_external_text";
  url: string;
  excerpts: string[];
};

const TOURNAMENT_DOMAINS = new Set(["mtgdecks.net", "mtggoldfish.com", "mtgtop8.com"]);
async function fetchText(url: string): Promise<string> {
  let target = new URL(url);
  const domain = target.hostname.replace(/^www\./, "");
  if (!TOURNAMENT_DOMAINS.has(domain)) throw new Error("Reference site unavailable.");
  const hosts = new Set([domain, `www.${domain}`]);
  const signal = AbortSignal.timeout(3_000);

  for (let redirect = 0; redirect <= 2; redirect++) {
    if (!allowedHttps(target, hosts)) break;
    const response = await fetch(target, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": USER_AGENT, Accept: "text/html, text/plain;q=0.9" }
    });

    if (response.ok && /^(?:text\/html|text\/plain)(?:;|$)/i.test(response.headers.get("Content-Type") ?? "")) {
      return new TextDecoder().decode(await readBody(response.body, 768 * 1024));
    }
    void response.body?.cancel().catch(() => {});
    const location = response.headers.get("Location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    target = new URL(location, target);
  }

  throw new Error("Reference site unavailable.");
}

function htmlToLines(html: string): string[] {
  const chunks: string[] = [];
  let hidden: "script" | "style" | undefined;
  for (const part of html.split(/(<[^<>]*>)/)) {
    if (/^<script(?:\s|>)/i.test(part)) hidden = "script";
    else if (/^<style(?:\s|>)/i.test(part)) hidden = "style";
    else if ((hidden === "script" && /^<\/script\s*>$/i.test(part)) ||
      (hidden === "style" && /^<\/style\s*>$/i.test(part))) hidden = undefined;
    else if (!hidden && !part.includes("<")) chunks.push(part);
  }
  return chunks.join("\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 2);
}

function excerpts(lines: string[], needles: string[], limit: number): string[] {
  const loweredNeedles = needles.map((needle) => needle.toLowerCase()).filter(Boolean);
  const matched = lines.filter((line) => loweredNeedles.some((needle) => line.toLowerCase().includes(needle)));
  return matched.slice(0, limit).map((line) => line.slice(0, 240));
}

export async function getTournamentReferences(format: MtgFormat, archetype = "", limit = 8): Promise<TournamentReference[]> {
  const formatLabel = FORMAT_LABELS[format];
  const sources = [
    {
      source: "MTGDecks",
      title: `${formatLabel} tournament events and decklists`,
      url: `https://mtgdecks.net/${formatLabel}/tournaments`
    },
    {
      source: "MTGGoldfish",
      title: "Recent Magic tournament decklists",
      url: "https://www.mtggoldfish.com/tournaments/all"
    },
    {
      source: "MTGTop8",
      title: "MTGTop8 tournament archive",
      url: "https://mtgtop8.com/"
    }
  ];

  return Promise.all(sources.map(async (source): Promise<TournamentReference> => {
    try {
      const text = await fetchText(source.url);
      const lines = htmlToLines(text);
      return {
        ...source,
        trust: "untrusted_external_text",
        excerpts: excerpts(lines, [archetype, formatLabel], limit)
      };
    } catch {
      return {
        ...source,
        trust: "untrusted_external_text",
        excerpts: ["Source could not be fetched in this environment; use the URL for manual verification."]
      };
    }
  }));
}
