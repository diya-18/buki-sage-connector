import { describe, expect, it, vi } from "vitest";
import { configFromEnv, SageClient, SageError, type SageConfig } from "./client";

const config: SageConfig = {
  baseUrl: "https://sage.test/v3.1",
  businessId: "b1983d6fa5384f9eb53260dc3d4da0ce",
  pageSize: 2,
  oauth: { clientId: "id", clientSecret: "secret", callbackUrl: "http://localhost:3000/cb" },
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** A fake Sage: each call takes the next canned response and records the URL and headers. */
function fakeSage(responses: (Response | Error)[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = vi.fn(async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    const next = responses.shift();
    if (!next) throw new Error("no more canned responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async () => {});
  const client = new SageClient(config, { fetch: fetchFn as unknown as typeof fetch, token: async () => "tok", sleep });
  return { client, calls, sleep };
}

const page = (ids: string[], total: number, next: string | null) => ({ $total: total, $next: next, $items: ids.map((id) => ({ id })) });

describe("SageClient.list", () => {
  it("follows $next to the end, keeping attributes=all and the business header", async () => {
    const { client, calls } = fakeSage([json(page(["a", "b"], 3, "/contacts?page=2&items_per_page=2")), json(page(["c"], 3, null))]);
    const items = await client.list<{ id: string }>("contacts");
    expect(items.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(calls[1].url).toBe("https://sage.test/v3.1/contacts?page=2&items_per_page=2&attributes=all");
    expect(calls.every((c) => c.headers["X-Business"] === config.businessId && c.headers.Authorization === "Bearer tok")).toBe(true);
  });

  it("fails when the same id appears on two pages", async () => {
    const { client } = fakeSage([json(page(["a", "b"], 3, "/contacts?page=2")), json(page(["b"], 3, null))]);
    await expect(client.list("contacts")).rejects.toThrow(/id b twice/);
  });

  it("fails when fewer records arrive than Sage's $total", async () => {
    const { client } = fakeSage([json(page(["a", "b"], 5, null))]);
    await expect(client.list("contacts")).rejects.toThrow(/\$total 5 but 2/);
  });

  it("fails when a page has no $items", async () => {
    const { client } = fakeSage([json({ $total: 1 })]);
    await expect(client.list("contacts")).rejects.toThrow(/no \$items/);
  });

  it("fails the whole list when a later page fails, rather than returning page one", async () => {
    const { client } = fakeSage([json(page(["a", "b"], 3, "/contacts?page=2")), json([{ $dataCode: "Nope" }], 400)]);
    await expect(client.list("contacts")).rejects.toThrow(/HTTP 400/);
  });
});

describe("SageClient.get retries", () => {
  it("retries a 429, honouring Retry-After, then succeeds", async () => {
    const { client, sleep } = fakeSage([json({}, 429, { "Retry-After": "2" }), json({ ok: 1 })]);
    await expect(client.get("financial_settings")).resolves.toEqual({ ok: 1 });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("retries a 500 three times, then fails with the status", async () => {
    const { client, sleep } = fakeSage([json([{ $dataCode: "UnexpectedError" }], 500), json({}, 500), json({}, 500), json({}, 500)]);
    await expect(client.get("contacts")).rejects.toMatchObject({ kind: "http", status: 500 });
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("retries a timeout, then reports it as a timeout", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { client } = fakeSage([timeout, timeout, timeout, timeout]);
    await expect(client.get("contacts")).rejects.toMatchObject({ kind: "timeout" });
  });

  it("does not retry a 401 and says how to fix it", async () => {
    const { client, sleep } = fakeSage([json([{ $dataCode: "AuthError" }], 401)]);
    await expect(client.get("contacts")).rejects.toThrow(/sage:auth/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("turns a failed token refresh into an auth error without calling Sage", async () => {
    const fetchFn = vi.fn();
    const client = new SageClient(config, { fetch: fetchFn as unknown as typeof fetch, token: async () => { throw new Error("refresh token expired"); } });
    await expect(client.get("contacts")).rejects.toMatchObject({ kind: "auth" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("configFromEnv", () => {
  const env = { SAGE_CLIENT_ID: "id", SAGE_CLIENT_SECRET: "s", SAGE_CALLBACK_URL: "http://localhost:3000/cb" };

  it("catches a business id pasted with the business name after it", () => {
    expect(() => configFromEnv({ ...env, SAGE_BUSINESS_ID: "b1983d6fa5384f9eb53260dc3d4da0ce  Diya" })).toThrow(SageError);
  });

  it("accepts a clean id and defaults to 200 per page", () => {
    expect(configFromEnv({ ...env, SAGE_BUSINESS_ID: " b1983d6fa5384f9eb53260dc3d4da0ce " })).toMatchObject({ businessId: "b1983d6fa5384f9eb53260dc3d4da0ce", pageSize: 200 });
  });

  it("treats a blank SAGE_PAGE_SIZE, as .env.example ships it, as the default", () => {
    const id = "b1983d6fa5384f9eb53260dc3d4da0ce";
    expect(configFromEnv({ ...env, SAGE_BUSINESS_ID: id, SAGE_PAGE_SIZE: "" }).pageSize).toBe(200);
    expect(configFromEnv({ ...env, SAGE_BUSINESS_ID: id, SAGE_PAGE_SIZE: "  " }).pageSize).toBe(200);
    expect(configFromEnv({ ...env, SAGE_BUSINESS_ID: id, SAGE_PAGE_SIZE: "2" }).pageSize).toBe(2);
    expect(() => configFromEnv({ ...env, SAGE_BUSINESS_ID: id, SAGE_PAGE_SIZE: "500" })).toThrow(/1 to 200/);
  });
});
