/**
 * The Sage HTTP client. Auth headers, timeouts, retries, pagination and typed
 * errors. Returns raw Sage shapes and nothing else; meaning lives in
 * normalize.ts.
 *
 * A list is only returned when every page arrived and agreed with itself: a
 * repeated id, a missing $items array, or a count that does not match Sage's
 * own $total fails the whole pull, so runSync keeps the previous snapshot
 * instead of storing a partial one.
 */

import { getAccessToken, oauthConfigFromEnv, SageAuthError, type SageOAuthConfig } from "./auth";
import type { SageBusiness, SageList } from "./raw/types";

export type SageErrorKind = "config" | "auth" | "http" | "rate_limit" | "network" | "timeout" | "shape";

export class SageError extends Error {
  constructor(
    public readonly kind: SageErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "SageError";
  }
}

export interface SageConfig {
  baseUrl: string;
  businessId: string;
  pageSize: number;
  oauth: SageOAuthConfig;
}

export interface SageClientDeps {
  fetch?: typeof fetch;
  /** Returns a usable access token. Defaults to the token file and refresh in auth.ts. */
  token?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_URL = "https://api.accounting.sage.com/v3.1";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 4; // one try and three retries
const BACKOFF_MS = [1_000, 3_000, 9_000];
const MAX_RETRY_AFTER_MS = 30_000;
/** A safety stop, far above any real trial business. A loop of $next links is a bug, not data. */
const MAX_PAGES = 500;

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SageConfig {
  let oauth: SageOAuthConfig;
  try {
    oauth = oauthConfigFromEnv(env);
  } catch (err) {
    throw new SageError("config", err instanceof Error ? err.message : String(err));
  }
  const businessId = env.SAGE_BUSINESS_ID?.trim() ?? "";
  // Sage answers a malformed business id with a bare HTTP 500, which reads as
  // "Sage is down". Catch the common paste mistake (id plus name) here instead.
  if (!/^[0-9a-f]{32}$/.test(businessId)) {
    throw new SageError("config", `SAGE_BUSINESS_ID must be the 32-character id that npm run sage:auth prints, found "${businessId}"`);
  }
  // Blank means "not set", as .env.example ships it, so it takes the default.
  const rawPageSize = env.SAGE_PAGE_SIZE?.trim();
  const pageSize = rawPageSize ? Number(rawPageSize) : 200;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new SageError("config", `SAGE_PAGE_SIZE must be a whole number from 1 to 200, found "${env.SAGE_PAGE_SIZE}"`);
  }
  const baseUrl = (env.SAGE_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return { baseUrl, businessId, pageSize, oauth };
}

export class SageClient {
  private readonly fetchFn: typeof fetch;
  private readonly token: () => Promise<string>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: SageConfig,
    deps: SageClientDeps = {},
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.token = deps.token ?? (() => getAccessToken(config.oauth));
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** "/contacts?page=2" or a full URL -> a full URL under the API base. */
  private resolve(pathOrUrl: string, query: Record<string, string> = {}): URL {
    const u = /^https?:\/\//.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(`${this.config.baseUrl}/${pathOrUrl.replace(/^\/+/, "")}`);
    for (const [k, v] of Object.entries(query)) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    return u;
  }

  /** One GET with retries on 429, 5xx, timeouts and network errors. Never retries 4xx. */
  async get<T>(pathOrUrl: string, query: Record<string, string> = {}, opts: { business?: boolean } = {}): Promise<T> {
    const url = this.resolve(pathOrUrl, query);
    const where = url.pathname.replace(/^.*\/v3\.1/, "");
    let last: SageError | undefined;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let token: string;
      try {
        token = await this.token();
      } catch (err) {
        throw new SageError("auth", err instanceof SageAuthError ? err.message : String(err));
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
      if (opts.business !== false) headers["X-Business"] = this.config.businessId;

      let res: Response;
      try {
        res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (err) {
        last =
          err instanceof Error && err.name === "TimeoutError"
            ? new SageError("timeout", `Sage did not answer ${where} within ${REQUEST_TIMEOUT_MS / 1000}s`)
            : new SageError("network", `Could not reach Sage for ${where}: ${err instanceof Error ? err.message : String(err)}`);
        if (attempt < MAX_ATTEMPTS) await this.sleep(BACKOFF_MS[attempt - 1]);
        continue;
      }

      if (res.ok) {
        try {
          return (await res.json()) as T;
        } catch {
          throw new SageError("shape", `Sage answered ${where} with something that is not JSON`);
        }
      }

      const detail = await errorDetail(res);
      if (res.status === 401 || res.status === 403) {
        throw new SageError("auth", `Sage refused ${where} (HTTP ${res.status}${detail}). Check SAGE_BUSINESS_ID, or run npm run sage:auth again.`, res.status);
      }
      if (res.status === 429 || res.status >= 500) {
        last = new SageError(res.status === 429 ? "rate_limit" : "http", `Sage answered ${where} with HTTP ${res.status}${detail}`, res.status);
        if (attempt < MAX_ATTEMPTS) await this.sleep(retryDelay(res, attempt));
        continue;
      }
      throw new SageError("http", `Sage answered ${where} with HTTP ${res.status}${detail}`, res.status);
    }
    throw new SageError(last?.kind ?? "http", `${last?.message ?? "Sage request failed"}, after ${MAX_ATTEMPTS} attempts`, last?.status);
  }

  /** Every page of a list endpoint, checked for repeats and completeness. */
  async list<T extends { id: string }>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const fullQuery = { attributes: "all", items_per_page: String(this.config.pageSize), ...query };
    const seen = new Set<string>();
    const out: T[] = [];
    let next: string | null = path;
    let total: number | undefined;
    for (let page = 1; next; page++) {
      if (page > MAX_PAGES) throw new SageError("shape", `${path} kept returning a next page after ${MAX_PAGES} pages`);
      const body: SageList<T> = await this.get<SageList<T>>(next, fullQuery);
      if (!body || !Array.isArray(body.$items)) {
        throw new SageError("shape", `${path} page ${page} has no $items array`);
      }
      for (const item of body.$items) {
        if (!item || typeof item.id !== "string" || !item.id) {
          throw new SageError("shape", `${path} page ${page} has an item without an id`);
        }
        if (seen.has(item.id)) {
          // Records shifted between pages while we read, or Sage repeated one.
          // Either way this is not a clean snapshot.
          throw new SageError("shape", `${path} returned id ${item.id} twice (page ${page}); the list changed while it was read`);
        }
        seen.add(item.id);
        out.push(item);
      }
      if (typeof body.$total === "number") total = body.$total;
      next = body.$next ?? null;
    }
    if (total !== undefined && total !== out.length) {
      throw new SageError("shape", `${path} said $total ${total} but ${out.length} records arrived; the list changed while it was read`);
    }
    return out;
  }

  /** GET /businesses: the one call that does not take X-Business. */
  async businesses(): Promise<SageBusiness[]> {
    const body = await this.get<SageBusiness[] | SageList<SageBusiness>>("businesses", {}, { business: false });
    return Array.isArray(body) ? body : (body.$items ?? []);
  }
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as unknown;
    const first = Array.isArray(body) ? body[0] : body;
    const code = (first as { $dataCode?: string })?.$dataCode;
    const message = (first as { $message?: string })?.$message;
    return code || message ? `: ${[code, message].filter(Boolean).join(" ")}` : "";
  } catch {
    return "";
  }
}

function retryDelay(res: Response, attempt: number): number {
  const header = res.headers.get("retry-after");
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  return BACKOFF_MS[attempt - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
}

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
