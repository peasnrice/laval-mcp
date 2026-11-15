import { DEFAULTS, userAgent } from "./config";
import { num, type Env } from "./env";

export class BlockedError extends Error {
  constructor(public reason: string, public url: string) {
    super(`blocked (${reason}) at ${url}`);
  }
}
export class BudgetExhausted extends Error {
  constructor() {
    super("request budget for this run is used up");
  }
}

export interface FetchResult {
  url: string;
  status: number;
  contentType: string;
  body: ArrayBuffer;
}

export interface Fetcher {
  get(url: string): Promise<FetchResult>;
  readonly requests: number;
}

const decoder = new TextDecoder();
export const asText = (r: FetchResult) => decoder.decode(r.body);

function looksLikeChallenge(status: number, headers: Headers | null, body: ArrayBuffer): boolean {
  if (headers?.get("cf-mitigated") === "challenge") return true;
  const head = decoder.decode(body.slice(0, 4000));
  // Seen live through Bright Data (2026-11-14): HTTP 200 with a self-reloading
  // "<title>One moment, please...</title>" page instead of the JSON asked for.
  if (/<title>\s*(?:One moment, please|Just a moment)\.\.\.\s*<\/title>/i.test(head)) return true;
  if (status !== 403 && status !== 503) return false;
  return /Just a moment\.\.\.|challenges\.cloudflare\.com|cf-chl-/i.test(head);
}

/**
 * Polite, budgeted fetcher. One request at a time. In direct mode requests are
 * ≥ MIN_DELAY_MS apart with an honest User-Agent. In brightdata mode requests go
 * through Bright Data's Web Unlocker (the target status is in x-brd-status-code).
 * Direct mode never retries a bot check: raises BlockedError so the crawler backs off.
 * Bright Data mode retries a challenge page once (a new unlock attempt), then backs off.
 */
export class PoliteFetcher implements Fetcher {
  requests = 0;
  private last = 0;
  private readonly mode: "direct" | "brightdata";
  private readonly minDelay: number;

  constructor(
    private env: Env,
    private budget: number,
    // Wrapped: Workers throws "Illegal invocation" when fetch is called as a method of another object.
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.mode = env.FETCH_MODE === "direct" ? "direct" : "brightdata";
    this.minDelay = num(env.MIN_DELAY_MS, DEFAULTS.minDelayMs);
    if (this.mode === "brightdata" && !env.BRIGHT_DATA_API_KEY) {
      throw new Error("FETCH_MODE=brightdata but BRIGHT_DATA_API_KEY is not set");
    }
  }

  async get(url: string): Promise<FetchResult> {
    try {
      return await this.once(url);
    } catch (e) {
      if (this.mode === "brightdata" && e instanceof BlockedError && e.reason === "bot check") return this.once(url);
      throw e;
    }
  }

  private async once(url: string): Promise<FetchResult> {
    if (this.requests >= this.budget) throw new BudgetExhausted();
    this.requests++;
    if (this.mode === "direct") {
      const wait = this.last + this.minDelay - Date.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.last = Date.now();

    let res: Response;
    try {
      const [target, init] = this.request(url);
      res = await this.fetchImpl(target, init);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new BlockedError(/timeout|abort/i.test(msg) ? "unreachable (timeout)" : `unreachable (${msg})`, url);
    }

    const status =
      this.mode === "brightdata" ? Number(res.headers.get("x-brd-status-code") || res.status) : res.status;
    if (this.mode === "brightdata" && res.status !== 200 && !res.headers.get("x-brd-status-code")) {
      // Bright Data itself refused (bad key, zone, robots) — treat as a block of this run.
      const detail = (await res.text()).slice(0, 200);
      throw new BlockedError(`brightdata ${res.status}: ${detail}`, url);
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len > DEFAULTS.maxBytes) {
      return { url, status: 413, contentType: res.headers.get("content-type") || "", body: new ArrayBuffer(0) };
    }
    const body = await res.arrayBuffer();
    if (looksLikeChallenge(status, this.mode === "direct" ? res.headers : null, body)) {
      throw new BlockedError("bot check", url);
    }
    if (status === 429 || status === 503) throw new BlockedError(`HTTP ${status}`, url);
    return { url, status, contentType: res.headers.get("content-type") || "", body };
  }

  private request(url: string): [string, RequestInit] {
    const signal = AbortSignal.timeout(DEFAULTS.fetchTimeoutMs);
    if (this.mode === "direct") {
      return [
        url,
        {
          signal,
          redirect: "follow",
          headers: { "User-Agent": userAgent(this.env.PROJECT_URL), "Accept-Language": "fr-CA,fr;q=0.9" },
        },
      ];
    }
    return [
      "https://api.brightdata.com/request",
      {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${this.env.BRIGHT_DATA_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ zone: this.env.BRIGHTDATA_ZONE || "web_unlocker", url, format: "raw" }),
      },
    ];
  }
}
