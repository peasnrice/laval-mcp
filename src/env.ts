export interface Env {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  AI: Ai;
  MCP_RATE_LIMITER?: RateLimit;

  /** "direct" (polite crawler, needs the city's permission) or "brightdata". */
  FETCH_MODE?: string;
  BRIGHTDATA_ZONE?: string;
  BRIGHT_DATA_API_KEY?: string;
  ADMIN_TOKEN?: string;
  PROJECT_URL?: string;

  MAX_REQUESTS_PER_RUN?: string;
  MAX_INDEX_PER_RUN?: string;
  SWEEP_DAYS?: string;
  DAILY_REQUEST_BUDGET?: string;
  MIN_DELAY_MS?: string;
}

export function num(v: string | undefined, fallback: number): number {
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Log an error on the request path without its message: D1/FTS errors can echo the
 * query, and the landing page promises that questions are not kept.
 */
export function logErrorName(tag: string, e: unknown) {
  console.error(tag, e instanceof Error ? e.name : typeof e);
}
