/**
 * Sage OAuth 2.0: the authorize URL, the code exchange, refresh, and the token
 * file under .data/ (gitignored). The `sage:auth` script is a thin wrapper
 * around this; in the satellite the same job is a route calling the same code.
 *
 * Facts from Sage's docs this file relies on: access tokens live 300 seconds,
 * the authorization code is single use and lives 60 seconds, and a refresh
 * returns a NEW refresh token (the old one stops working), so the new pair is
 * written to disk before anything else uses it.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const AUTHORIZE_URL = "https://www.sageone.com/oauth2/auth/central";
export const TOKEN_URL = "https://oauth.accounting.sage.com/token";
export const TOKEN_PATH = path.join(process.cwd(), ".data", "sage-tokens.json");

const TOKEN_TIMEOUT_MS = 15_000;
/** Refresh when less than this is left, so a token never expires mid-sync. */
const REFRESH_MARGIN_MS = 60_000;

export class SageAuthError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "SageAuthError";
  }
}

export interface SageOAuthConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

export interface SageTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp when the access token stops working. */
  expiresAt: string;
  /** ISO timestamp when the refresh token stops working, when Sage says. */
  refreshExpiresAt?: string;
  scope?: string;
}

export function oauthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SageOAuthConfig {
  const clientId = env.SAGE_CLIENT_ID?.trim();
  const clientSecret = env.SAGE_CLIENT_SECRET?.trim();
  const callbackUrl = env.SAGE_CALLBACK_URL?.trim();
  if (!clientId || !clientSecret || !callbackUrl) {
    throw new SageAuthError("SAGE_CLIENT_ID, SAGE_CLIENT_SECRET and SAGE_CALLBACK_URL must all be set in .env");
  }
  return { clientId, clientSecret, callbackUrl };
}

/** Read-only scope: the connector never writes to Sage, so it never asks to. */
export function authorizeUrl(config: SageOAuthConfig, state: string): string {
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("filter", "apiv3.1");
  u.searchParams.set("client_id", config.clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", config.callbackUrl);
  u.searchParams.set("scope", "readonly");
  u.searchParams.set("country", "gb");
  u.searchParams.set("state", state);
  return u.toString();
}

interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postToken(form: Record<string, string>): Promise<SageTokens> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error && err.name === "TimeoutError" ? `no answer within ${TOKEN_TIMEOUT_MS / 1000}s` : String(err);
    throw new SageAuthError(`Could not reach Sage's token endpoint: ${why}`);
  }
  let body: RawTokenResponse = {};
  try {
    body = (await res.json()) as RawTokenResponse;
  } catch {
    // fall through: the status line below is the useful part
  }
  if (!res.ok || !body.access_token || !body.refresh_token || typeof body.expires_in !== "number") {
    // Never echo tokens or the code; Sage's error words are safe to show.
    const why = body.error ? `${body.error}${body.error_description ? `: ${body.error_description}` : ""}` : "no tokens in the response";
    throw new SageAuthError(`Sage's token endpoint answered HTTP ${res.status} (${why})`, res.status);
  }
  const now = Date.now();
  const tokens: SageTokens = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: new Date(now + body.expires_in * 1000).toISOString(),
  };
  if (typeof body.refresh_token_expires_in === "number") {
    tokens.refreshExpiresAt = new Date(now + body.refresh_token_expires_in * 1000).toISOString();
  }
  if (body.scope) tokens.scope = body.scope;
  return tokens;
}

export function exchangeCode(config: SageOAuthConfig, code: string): Promise<SageTokens> {
  return postToken({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.callbackUrl,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
}

export function refreshTokens(config: SageOAuthConfig, refreshToken: string): Promise<SageTokens> {
  return postToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
}

export async function readTokens(file = TOKEN_PATH): Promise<SageTokens | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as SageTokens;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SageAuthError(`${file} is not readable JSON; run npm run sage:auth again`);
  }
}

/** Temp file and rename, so a crash never leaves half a token file. */
export async function writeTokens(tokens: SageTokens, file = TOKEN_PATH): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(tokens, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
}

let refreshInFlight: Promise<SageTokens> | null = null;

/**
 * A usable access token, refreshing first if it is close to expiry. Concurrent
 * callers share one refresh: the refresh token is single use, so two parallel
 * refreshes would leave one of them holding a dead token.
 */
export async function getAccessToken(config: SageOAuthConfig, file = TOKEN_PATH): Promise<string> {
  const tokens = await readTokens(file);
  if (!tokens) throw new SageAuthError("No Sage tokens on file. Run npm run sage:auth once.");
  if (Date.parse(tokens.expiresAt) - Date.now() > REFRESH_MARGIN_MS) return tokens.accessToken;
  refreshInFlight ??= (async () => {
    try {
      const next = await refreshTokens(config, tokens.refreshToken);
      await writeTokens(next, file);
      return next;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new SageAuthError(`Could not refresh the Sage token (${why}). Run npm run sage:auth again.`);
    } finally {
      refreshInFlight = null;
    }
  })();
  return (await refreshInFlight).accessToken;
}
