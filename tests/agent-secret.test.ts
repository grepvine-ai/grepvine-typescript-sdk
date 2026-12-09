import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  ConfigurationError,
  GrepvineClient,
  RetryPolicy,
} from "../src/index.js";
import { apiError, fakeClient, json } from "./fake.js";

const SECRET = "gvs_0123456789abcdefghij";
const organization = { id: "o1", name: "acme", role: "owner" };

afterEach(() => {
  vi.useRealTimers();
});

/** A service that exchanges SECRET for numbered tokens and answers other requests. */
function agent() {
  // delays: milliseconds before answering each next data request, in arrival order.
  const state = {
    tokens: 0,
    refuse: "",
    refuseAll: false,
    delays: [] as number[],
  };
  const { client, requests } = fakeClient(
    async (request) => {
      if (new URL(request.url).pathname === "/oauth/token") {
        expect(
          Object.fromEntries(new URLSearchParams(await request.text())),
        ).toEqual({ grant_type: "client_credentials", client_secret: SECRET });
        state.tokens += 1;
        return json({
          access_token: `gvt_${state.tokens}`,
          token_type: "Bearer",
          expires_in: 900,
          scope: "search read",
        });
      }
      const delay = state.delays.shift() ?? 0;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (
        state.refuseAll ||
        request.headers.get("Authorization") === state.refuse
      ) {
        return apiError(401, "unauthenticated");
      }
      return json(organization);
    },
    { apiKey: undefined, agentSecret: SECRET },
  );
  /** The bearer each data request carried; the secret never leaves the token endpoint. */
  const bearers = async () => {
    const data = requests.filter((r) => !r.url.endsWith("/oauth/token"));
    for (const request of data) {
      const seen = `${request.url} ${JSON.stringify([...request.headers])} ${await request.clone().text()}`;
      expect(seen).not.toContain(SECRET);
    }
    return data.map((r) => r.headers.get("Authorization"));
  };
  const get = () => client.indexes.get({ organization: "acme", index: "docs" });
  return { state, client, requests, bearers, get };
}

it("exchanges once and renews shortly before expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, requests, bearers, get } = agent();
  await get();
  await get();
  vi.advanceTimersByTime(719_000);
  await get();
  vi.advanceTimersByTime(1_000);
  await get();
  expect(requests[0].url).toBe("http://grepvine.test/oauth/token");
  expect(requests[0].headers.has("Authorization")).toBe(false);
  expect(state.tokens).toBe(2);
  expect(await bearers()).toEqual([
    ...Array(3).fill("Bearer gvt_1"),
    "Bearer gvt_2",
  ]);
});

it("exchanges a refused token again and resends the request once", async () => {
  const { state, bearers, get } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  await get();
  state.refuse = "Bearer gvt_2";
  state.refuseAll = true;
  await expect(get()).rejects.toThrow(AuthenticationError);
  state.refuseAll = false;
  await get();
  expect(state.tokens).toBe(4);
  expect(await bearers()).toEqual([
    "Bearer gvt_1",
    "Bearer gvt_1",
    "Bearer gvt_2",
    "Bearer gvt_2",
    "Bearer gvt_3",
    "Bearer gvt_4",
  ]);
});

/**
 * A service whose tokens live 900 seconds and are refused from then on, with
 * `answer` deciding each data request that carries a live token.
 */
function expiring(answer: (attempt: number) => Response | Promise<Response>) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 });
  const expiry = new Map<string, number>();
  const seen: [number, string, number][] = [];
  let attempts = 0;
  const { client } = fakeClient(
    async (request) => {
      if (new URL(request.url).pathname === "/oauth/token") {
        const token = `gvt_${expiry.size + 1}`;
        expiry.set(`Bearer ${token}`, Date.now() + 900_000);
        return json({ access_token: token, expires_in: 900 });
      }
      const bearer = request.headers.get("Authorization") ?? "";
      const response =
        Date.now() >= (expiry.get(bearer) ?? 0)
          ? apiError(401, "unauthenticated")
          : await answer(++attempts);
      seen.push([Date.now() / 1000, bearer, response.status]);
      return response;
    },
    {
      apiKey: undefined,
      agentSecret: SECRET,
      retry: new RetryPolicy({ retryAfterJitter: 0 }),
    },
  );
  return { client, seen };
}

it("renews the token of a request held back by 429s", async () => {
  const { client, seen } = expiring((attempt) =>
    attempt === 2 || attempt === 3
      ? apiError(429, "rate_limited", { "Retry-After": "31" })
      : json(organization),
  );
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  vi.setSystemTime(719_000);
  const late = get();
  await vi.advanceTimersByTimeAsync(62_000);
  await expect(late).resolves.toEqual(organization);
  expect(seen).toEqual([
    [0, "Bearer gvt_1", 200],
    [719, "Bearer gvt_1", 429],
    [750, "Bearer gvt_2", 429],
    [781, "Bearer gvt_2", 200],
  ]);
});

it("renews the token of a request retried after slow 5xx answers", async () => {
  const { client, seen } = expiring(async (attempt) => {
    if (attempt === 1) return json(organization);
    await new Promise((resolve) => setTimeout(resolve, 31_000));
    return attempt === 4 ? json(organization) : apiError(503, "unavailable");
  });
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  vi.setSystemTime(719_000);
  const late = get();
  await vi.advanceTimersByTimeAsync(100_000);
  await expect(late).resolves.toEqual(organization);
  expect(seen.map(([, bearer, status]) => [bearer, status])).toEqual([
    ["Bearer gvt_1", 200],
    ["Bearer gvt_1", 503],
    ["Bearer gvt_2", 503],
    ["Bearer gvt_2", 200],
  ]);
});

it("makes an invalid secret an authentication error", async () => {
  const { client } = fakeClient(
    () =>
      json(
        {
          error: "invalid_client",
          error_description: "the agent secret is not valid",
        },
        { status: 401 },
      ),
    { apiKey: undefined, agentSecret: SECRET },
  );
  const error = await client.organizations
    .get({ organization: "acme" })
    .catch((e) => e);
  expect(error).toBeInstanceOf(AuthenticationError);
  expect([error.code, error.message]).toEqual([
    "invalid_client",
    "the agent secret is not valid",
  ]);
});

it("lets concurrent requests share one exchange", async () => {
  const { state, bearers, get } = agent();
  await Promise.all(Array.from({ length: 8 }, get));
  expect(state.tokens).toBe(1);
  expect(await bearers()).toEqual(Array(8).fill("Bearer gvt_1"));
});

it("lets concurrent requests share one renewal", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, bearers, get } = agent();
  await get();
  vi.advanceTimersByTime(720_000);
  await Promise.all(Array.from({ length: 8 }, get));
  expect(state.tokens).toBe(2);
  expect(await bearers()).toEqual([
    "Bearer gvt_1",
    ...Array(8).fill("Bearer gvt_2"),
  ]);
});

it("lets requests refused together share one exchange", async () => {
  const { state, bearers, get } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  await Promise.all(Array.from({ length: 8 }, get));
  expect(state.tokens).toBe(2);
  expect((await bearers()).filter((b) => b === "Bearer gvt_2")).toHaveLength(8);
});

it("keeps the new token when a replaced one is refused late", async () => {
  // Both requests carry gvt_1. The fast one is refused, renews to gvt_2 and
  // succeeds; the slow one is refused only afterwards, and must not drop gvt_2
  // and exchange again.
  const { state, bearers, get } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  state.delays = [200, 10];
  await Promise.all([get(), get()]);
  expect(state.tokens).toBe(2);
  expect(await bearers()).toEqual(
    [1, 1, 1, 2, 2].map((n) => `Bearer gvt_${n}`),
  );
});

it("takes the secret from the environment over a key in the file", () => {
  const path = join(homedir(), ".grepvine/config.yaml");
  mkdirSync(join(homedir(), ".grepvine"));
  writeFileSync(path, "api_key: gvk_file\n");
  chmodSync(path, 0o600);
  vi.stubEnv("GREPVINE_AGENT_SECRET", SECRET);
  const { settings } = new GrepvineClient();
  expect([settings.apiKey, settings.agentSecret]).toEqual([undefined, SECRET]);
  expect(JSON.stringify(settings)).not.toContain(SECRET);
});

it("refuses a source that sets both an API key and an agent secret", () => {
  expect(
    () => new GrepvineClient({ apiKey: "gvk_x", agentSecret: SECRET }),
  ).toThrow(/not both/);
  const path = join(homedir(), "both.yaml");
  writeFileSync(path, `api_key: gvk_file\nagent_secret: ${SECRET}\n`);
  chmodSync(path, 0o600);
  expect(() => GrepvineClient.fromConfig(path)).toThrow(ConfigurationError);
});
