import { DurableObject } from "cloudflare:workers";
import { readBody } from "../services/http.js";
import { fetchScryfall, SCRYFALL_INTERVAL_MS, validScryfallRequest } from "../services/scryfallHttp.js";

const MAX_PENDING = 12;
const COOLDOWN_MS = 30_000;

/** One named object for all uncached Scryfall traffic from the Worker. */
export class ScryfallGateway extends DurableObject {
  private pending = 0;
  private queue = Promise.resolve();

  async fetch(request: Request): Promise<Response> {
    if (!validScryfallRequest(new URL(request.url), request.method)) {
      return new Response(null, { status: 400 });
    }
    if (this.pending >= MAX_PENDING) return new Response(null, { status: 429 });
    this.pending++;
    const queueDeadline = Date.now() + 6_000;

    const result = this.queue.then(async () => {
      if (Date.now() >= queueDeadline) return new Response(null, { status: 429 });
      const body = request.method === "POST"
        ? new TextDecoder().decode(await readBody(request.body, 32_768))
        : undefined;
      const wait = (await this.ctx.storage.get<number>("nextAllowed") ?? 0) - Date.now();
      if (wait > SCRYFALL_INTERVAL_MS) return new Response(null, { status: 429 });
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await this.ctx.storage.put("nextAllowed", Date.now() + SCRYFALL_INTERVAL_MS);

      const response = await fetchScryfall(request.url, body);
      // Use a timestamp after the fetch to conservatively cover scheduling and restarts.
      const interval = response.status === 429 ? COOLDOWN_MS : SCRYFALL_INTERVAL_MS;
      await this.ctx.storage.put("nextAllowed", Date.now() + interval);
      return response;
    });
    this.queue = result.then(() => {}, () => {});
    try {
      return await result;
    } catch {
      return new Response(null, { status: 503 });
    } finally {
      this.pending--;
    }
  }
}
