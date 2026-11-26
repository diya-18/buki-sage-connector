/**
 * npm run sage:auth — the one-time Sage sign-in.
 *
 * Listens on SAGE_CALLBACK_URL, prints Sage's authorize URL, exchanges the code
 * the moment it arrives (it expires in 60 seconds), saves the tokens under
 * .data/, and lists the businesses this user can see so SAGE_BUSINESS_ID can be
 * copied into .env. All the OAuth work is in src/data/canonical/sage/auth.ts.
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { loadDotEnv } from "../scripts/env.mjs";
import { authorizeUrl, exchangeCode, oauthConfigFromEnv, TOKEN_PATH, writeTokens } from "./data/canonical/sage/auth";

loadDotEnv();

const API_BASE = "https://api.accounting.sage.com/v3.1";
const WAIT_MS = 5 * 60_000;

interface RawBusiness {
  id: string;
  name?: string;
  displayed_as?: string;
}

async function listBusinesses(accessToken: string): Promise<RawBusiness[]> {
  const res = await fetch(`${API_BASE}/businesses`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GET /businesses answered HTTP ${res.status}`);
  const body = (await res.json()) as RawBusiness[] | { $items?: RawBusiness[] };
  return Array.isArray(body) ? body : (body.$items ?? []);
}

function page(title: string, text: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:40em;margin:3em auto"><h1>${title}</h1><p>${text}</p><p>You can close this tab and go back to the terminal.</p>`;
}

async function main(): Promise<void> {
  const config = oauthConfigFromEnv();
  const callback = new URL(config.callbackUrl);
  if (!["localhost", "127.0.0.1"].includes(callback.hostname)) {
    throw new Error(`SAGE_CALLBACK_URL must point at localhost for this script, not ${callback.hostname}`);
  }
  const port = Number(callback.port || 80);
  const state = randomBytes(16).toString("hex");

  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("No callback from Sage within 5 minutes. Run npm run sage:auth again."));
    }, WAIT_MS);

    const finish = (err?: Error) => {
      clearTimeout(timer);
      server.close();
      err ? reject(err) : resolve();
    };

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", config.callbackUrl);
      if (url.pathname !== callback.pathname) {
        res.writeHead(404).end();
        return;
      }
      const html = (status: number, title: string, text: string) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page(title, text));
      };
      const error = url.searchParams.get("error");
      if (error) {
        html(400, "Sage said no", `Sage returned <code>${error}</code>.`);
        return finish(new Error(`Sage returned error=${error} ${url.searchParams.get("error_description") ?? ""}`.trim()));
      }
      if (url.searchParams.get("state") !== state) {
        html(400, "Wrong state", "This callback is not from the sign-in this script started.");
        return finish(new Error("The callback's state did not match. Start again."));
      }
      const code = url.searchParams.get("code");
      if (!code) {
        html(400, "No code", "Sage's callback carried no code.");
        return finish(new Error("Sage's callback carried no code"));
      }
      try {
        const tokens = await exchangeCode(config, code);
        await writeTokens(tokens);
        html(200, "Connected to Sage", "Tokens saved.");
        console.log(`\nTokens saved to ${TOKEN_PATH} (gitignored). Scope: ${tokens.scope ?? "not stated"}.`);
        const businesses = await listBusinesses(tokens.accessToken);
        if (!businesses.length) {
          console.log("This Sage user can see no businesses. Sign in as a user of your trial business.");
        } else {
          console.log("\nBusinesses this user can see. Put one id in .env as SAGE_BUSINESS_ID:");
          for (const b of businesses) console.log(`  ${b.id}  ${b.name ?? b.displayed_as ?? "(no name)"}`);
        }
        finish();
      } catch (err) {
        html(500, "Exchange failed", "See the terminal.");
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    server.on("error", (err) => finish(new Error(`Could not listen on port ${port}: ${err.message}`)));
    server.listen(port, callback.hostname, () => {
      console.log(`Listening on ${config.callbackUrl}`);
      console.log("\nOpen this URL and sign in as a user of your Sage TRIAL BUSINESS (not your App Registry login):\n");
      console.log(authorizeUrl(config, state));
      console.log("\nWaiting for Sage to send you back here...");
    });
  });

  await done;
}

main().catch((err) => {
  console.error(`sage:auth failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
