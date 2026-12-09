import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  APIError,
  AuthenticationError,
  ConfigurationError,
  GrepvineClient,
  type GrepvineClientOptions,
  RetryPolicy,
  TransportError,
} from "../src/index.js";
import { apiError, fakeClient, json } from "./fake.js";

const SECRET = "gvs_0123456789abcdefghij";
const organization = { id: "o1", name: "acme", role: "owner" };

afterEach(() => {
  vi.useRealTimers();
});

/** A service that exchanges SECRET for numbered tokens and answers other requests. */
function agent(options: GrepvineClientOptions = {}) {
  // delays: milliseconds before answering each next data request, in arrival
  // order. exchanges: the next answers of the token endpoint.
  const state = {
    tokens: 0,
    refuse: "",
    refuseAll: false,
    delays: [] as number[],
    exchangeDelay: 0,
    exchanges: [] as Response[],
    lifetime: 900,
    refusal: undefined as (() => Response) | undefined,
    // answers: the next answers to data requests; sentAt: when each arrived.
    answers: [] as (Response | (() => Response | Promise<Response>))[],
    sentAt: [] as number[],
    exchangeRedirects: [] as RequestRedirect[],
  };
  const { client, requests } = fakeClient(
    async (request) => {
      if (new URL(request.url).pathname === "/oauth/token") {
        expect(
          Object.fromEntries(new URLSearchParams(await request.text())),
        ).toEqual({ grant_type: "client_credentials", client_secret: SECRET });
        state.exchangeRedirects.push(request.redirect);
        const next = state.exchanges.shift();
        if (next) return next;
        if (state.exchangeDelay) {
          await new Promise((resolve) =>
            setTimeout(resolve, state.exchangeDelay),
          );
        }
        state.tokens += 1;
        return json({
          access_token: `gvt_${state.tokens}`,
          token_type: "Bearer",
          expires_in: state.lifetime,
          scope: "search read",
        });
      }
      state.sentAt.push(Date.now());
      const delay = state.delays.shift() ?? 0;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (
        state.refuseAll ||
        request.headers.get("Authorization") === state.refuse
      ) {
        return state.refusal?.() ?? apiError(401, "unauthenticated");
      }
      const answer = state.answers.shift();
      if (typeof answer === "function") return answer();
      return answer ?? json(organization);
    },
    { apiKey: undefined, agentSecret: SECRET, ...options },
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

const invalidClient = () =>
  json(
    {
      error: "invalid_client",
      error_description: "the agent secret is not valid",
    },
    { status: 401 },
  );

it("keeps the current token when renewing it fails", async () => {
  // As botocore does in its advisory window: requests waiting for a renewal
  // that failed go on with the current token while more than a minute of its
  // lifetime is left, and the next request exchanges again.
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, bearers, get } = agent();
  await get();
  vi.advanceTimersByTime(721_000);
  state.exchanges = [invalidClient()];
  await Promise.all([get(), get(), get()]);
  await get();
  expect(state.tokens).toBe(2);
  expect(await bearers()).toEqual([
    ...Array(4).fill("Bearer gvt_1"),
    "Bearer gvt_2",
  ]);
});

it("keeps the token without trying after two failed renewals", async () => {
  // Two renewals in a row failed: the current token is sent without another
  // exchange until its last minute, when one more is tried.
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, requests, bearers, get } = agent();
  const exchanges = () =>
    requests.filter((r) => r.url.endsWith("/oauth/token")).length;
  await get();
  vi.advanceTimersByTime(721_000);
  state.exchanges = [invalidClient(), invalidClient()];
  for (let i = 0; i < 4; i++) await get();
  expect(exchanges()).toBe(3);
  vi.advanceTimersByTime(120_000); // 841 seconds: less than a minute left
  await get();
  expect(exchanges()).toBe(4);
  expect(await bearers()).toEqual([
    ...Array(5).fill("Bearer gvt_1"),
    "Bearer gvt_2",
  ]);
});

it("renews early in one attempt, without waiting after a 429", async () => {
  // While the token can be kept, renewing it is one attempt with no wait
  // after a 429; each request is signed once, as it is sent.
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, requests, bearers, get } = agent();
  const exchanges = () =>
    requests.filter((r) => r.url.endsWith("/oauth/token")).length;
  await get();
  vi.advanceTimersByTime(721_000);
  state.exchanges = [
    apiError(503, "unavailable"),
    apiError(429, "rate_limited", { "Retry-After": "30" }),
  ];
  await within(1_000, get());
  expect(exchanges()).toBe(2);
  await within(1_000, get());
  expect(exchanges()).toBe(3);
  expect(await bearers()).toEqual(Array(3).fill("Bearer gvt_1"));
});

/**
 * `request`, kept reachable until the test ends: fetch keeps the request it
 * sends, but a fake's request that only waits for its abort is otherwise held
 * by nothing, and its signal could be collected before the abort reaches it.
 */
const pending: Request[] = [];
function held(request: Request): Request {
  pending.push(request);
  return request;
}

/** A service whose token endpoint answers only when the request is aborted. */
function hangingExchange() {
  return fakeClient(
    (request) => {
      if (new URL(request.url).pathname === "/oauth/token" && hung.on) {
        // The clock runs on while the exchange hangs, to its time limit.
        const start = Date.now();
        const began = performance.now();
        return new Promise<Response>((_, reject) =>
          held(request).signal.addEventListener("abort", () => {
            vi.setSystemTime(start + (performance.now() - began));
            reject(request.signal.reason);
          }),
        );
      }
      if (new URL(request.url).pathname === "/oauth/token") {
        return json({ access_token: "gvt_1", expires_in: 900 });
      }
      return json(organization);
    },
    { apiKey: undefined, agentSecret: SECRET, timeout: 100 },
  );
}
const hung = { on: false };

it("limits an early renewal to the time the token can be kept", async () => {
  // Shortly before the token's last minute, with 100 ms per attempt, a token
  // endpoint that never answers is given up at the time limit, and the
  // request goes with the token, also when that limit ends in the last minute.
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const before of [150, 50]) {
    hung.on = false;
    const { client, requests } = hangingExchange();
    const get = () => client.organizations.get({ organization: "acme" });
    await get();
    vi.advanceTimersByTime(840_000 - before);
    hung.on = true;
    await within(2_000, get());
    const data = requests.filter((r) => !r.url.endsWith("/oauth/token"));
    expect(data.map((r) => r.headers.get("Authorization"))).toEqual([
      "Bearer gvt_1",
      "Bearer gvt_1",
    ]);
    expect(requests.length - data.length).toBe(2);
  }
});

it("exchanges in full when an early renewal fails well past its limit", async () => {
  // A failure more than half a minute into the token's last minute is
  // followed by an exchange with retries, instead of being thrown.
  vi.useFakeTimers({ toFake: ["Date"] });
  let exchanges = 0;
  const { client, requests } = fakeClient(
    (request) => {
      if (new URL(request.url).pathname !== "/oauth/token") {
        return json(organization);
      }
      exchanges += 1;
      if (exchanges === 2) {
        return new Promise<Response>((_, reject) =>
          held(request).signal.addEventListener("abort", () => {
            vi.advanceTimersByTime(30_150);
            reject(request.signal.reason);
          }),
        );
      }
      return json({ access_token: `gvt_${exchanges}`, expires_in: 900 });
    },
    { apiKey: undefined, agentSecret: SECRET },
  );
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  vi.advanceTimersByTime(840_000 - 150);
  await within(2_000, get());
  const data = requests.filter((r) => !r.url.endsWith("/oauth/token"));
  expect(data.map((r) => r.headers.get("Authorization"))).toEqual([
    "Bearer gvt_1",
    "Bearer gvt_3",
  ]);
});

it("exchanges in full when a refusal drops the token during an early renewal", async () => {
  // A request in flight with the token is refused while another request's
  // early renewal runs; that renewal's 429 then leads to an exchange with
  // retries, which both requests share.
  vi.useFakeTimers({ toFake: ["Date"] });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let exchanges = 0;
  let refuseNext = false;
  const { client } = fakeClient(
    async (request) => {
      if (new URL(request.url).pathname === "/oauth/token") {
        exchanges += 1;
        if (exchanges === 2) {
          await pause(60);
          return apiError(429, "rate_limited");
        }
        return json({ access_token: `gvt_${exchanges}`, expires_in: 900 });
      }
      if (
        refuseNext &&
        request.headers.get("Authorization") === "Bearer gvt_1"
      ) {
        refuseNext = false;
        await pause(20);
        return apiError(401, "unauthenticated");
      }
      return json(organization);
    },
    { apiKey: undefined, agentSecret: SECRET },
  );
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  refuseNext = true;
  const refused = get();
  await pause(5);
  vi.advanceTimersByTime(721_000);
  await within(2_000, Promise.all([refused, get()]));
  expect(exchanges).toBe(3);
});

it("counts a token's lifetime from the attempt that got it", async () => {
  // The first attempt of the exchange takes 100 seconds and fails; the token
  // of the second is renewed 720 seconds after that one was sent.
  vi.useFakeTimers({ toFake: ["Date"] });
  let exchanges = 0;
  const { client } = fakeClient(
    (request) => {
      if (new URL(request.url).pathname !== "/oauth/token") {
        return json(organization);
      }
      exchanges += 1;
      if (exchanges === 1) {
        vi.advanceTimersByTime(100_000);
        return apiError(503, "unavailable");
      }
      return json({ access_token: `gvt_${exchanges}`, expires_in: 900 });
    },
    { apiKey: undefined, agentSecret: SECRET },
  );
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  vi.advanceTimersByTime(719_000);
  await get();
  expect(exchanges).toBe(2);
  vi.advanceTimersByTime(1_000);
  await get();
  expect(exchanges).toBe(3);
});

it("keeps the token after a 401 from where a redirect led", async () => {
  // fetch followed a redirect to another origin, which got no token: its 401
  // refuses none, so nothing is exchanged again or resent.
  const { state, client, bearers } = agent();
  const elsewhere = () => {
    const response = apiError(401, "unauthenticated");
    Object.defineProperty(response, "redirected", { value: true });
    Object.defineProperty(response, "url", { value: "http://other.test/x" });
    return response;
  };
  state.answers = [json(organization), elsewhere];
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  await expect(get()).rejects.toBeInstanceOf(AuthenticationError);
  expect(state.tokens).toBe(1);
  expect(await bearers()).toEqual(["Bearer gvt_1", "Bearer gvt_1"]);
});

it("renews early with a fractional lifetime", async () => {
  // The time limit of an early renewal is whole milliseconds.
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, requests, get } = agent();
  state.lifetime = 900.0005;
  await get();
  vi.advanceTimersByTime(800_000); // 40,000.5 ms before the last minute
  await get();
  expect(requests.filter((r) => r.url.endsWith("/oauth/token"))).toHaveLength(
    2,
  );
  expect(state.tokens).toBe(2);
});

it("counts a token's lifetime from when its exchange was sent", async () => {
  // The answer takes 20 seconds: the token is renewed 720 seconds after the
  // exchange was sent, not after its answer arrived.
  vi.useFakeTimers({ toFake: ["Date"] });
  let tokens = 0;
  const { client } = fakeClient(
    (request) => {
      if (new URL(request.url).pathname === "/oauth/token") {
        vi.advanceTimersByTime(20_000);
        tokens += 1;
        return json({ access_token: `gvt_${tokens}`, expires_in: 900 });
      }
      return json(organization);
    },
    { apiKey: undefined, agentSecret: SECRET },
  );
  const get = () => client.organizations.get({ organization: "acme" });
  await get();
  vi.advanceTimersByTime(700_000);
  await get();
  expect(tokens).toBe(2);
});

it("throws a failed renewal in the token's last minute", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, bearers, get } = agent();
  await get();
  vi.advanceTimersByTime(841_000);
  state.exchanges = [invalidClient()];
  await expect(get()).rejects.toThrow(AuthenticationError);
  expect(await bearers()).toEqual(["Bearer gvt_1"]);
});

it("does not keep a refused token when renewing it fails", async () => {
  const { state, bearers, get } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  state.exchanges = [invalidClient()];
  const error = await get().catch((e) => e);
  expect(error).toBeInstanceOf(AuthenticationError);
  expect(error.code).toBe("invalid_client");
  expect(await bearers()).toEqual(["Bearer gvt_1", "Bearer gvt_1"]);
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

it.each([
  { access_token: "gvt_x", token_type: "Bearer" },
  { access_token: "gvt_x", expires_in: 0 },
  { access_token: "gvt_x", expires_in: -5 },
  { access_token: "gvt_x", expires_in: "900" },
  { access_token: "gvt_x", expires_in: null },
  { expires_in: 900 },
  { access_token: "", expires_in: 900 },
])("makes a token answer without a valid expiry an error: %j", async (body) => {
  const { state, bearers, get } = agent();
  state.exchanges = [json(body, { headers: { "X-Request-Id": "r1" } })];
  const error = await get().then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(APIError);
  expect((error as APIError).code).toBe("invalid_token_response");
  expect((error as APIError).requestId).toBe("r1");
  await get();
  expect(await bearers()).toEqual(["Bearer gvt_1"]); // nothing sent before a valid exchange
});

it("stops waiting for an exchange when the request is cancelled", async () => {
  const { state, client, bearers, get } = agent();
  state.exchangeDelay = 300;
  const controller = new AbortController();
  const started = Date.now();
  const cancelled = client.account.me({ signal: controller.signal });
  const waiting = get();
  setTimeout(() => controller.abort(new Error("stop")), 30);
  await expect(cancelled).rejects.toThrow("stop");
  expect(Date.now() - started).toBeLessThan(250);
  await expect(waiting).resolves.toEqual(organization);
  expect(state.tokens).toBe(1);
  expect(await bearers()).toEqual(["Bearer gvt_1"]);
});

it("resends a refused request with the same body", async () => {
  // One attempt: a resend does not count as one, and a consumed body could not
  // be hidden by a retry.
  const { state, client, requests, get } = agent({
    retry: new RetryPolicy({ maxAttempts: 1 }),
  });
  await get();
  state.refuse = "Bearer gvt_1";
  await client.indexes.create({
    organization: "acme",
    name: "docs",
    tags: { team: "a" },
  });
  const sent = requests.filter(
    (r) => r.method === "POST" && !r.url.endsWith("/oauth/token"),
  );
  expect(sent.map((r) => r.headers.get("Authorization"))).toEqual([
    "Bearer gvt_1",
    "Bearer gvt_2",
  ]);
  expect(await Promise.all(sent.map((r) => r.clone().json()))).toEqual(
    Array(2).fill({ name: "docs", tags: { team: "a" } }),
  );
});

it("starts no exchange for a request cancelled after a refusal", async () => {
  // The request is cancelled while the refusal's body is being discarded.
  const controller = new AbortController();
  const { state, client, get } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  state.refusal = () =>
    new Response(
      new ReadableStream({
        cancel: () => controller.abort(new Error("stop")),
      }),
      { status: 401 },
    );
  state.exchanges = [
    json(
      { error: "invalid_client", error_description: "revoked" },
      { status: 401 },
    ),
  ];
  await expect(
    client.account.me({ signal: controller.signal }),
  ).rejects.toThrow("stop");
  expect(state.exchanges).toHaveLength(1); // the secret was not exchanged again
});

it("does not count waiting for a throttled exchange against the attempt", async () => {
  // The token reaches its last minute while a request waits to retry, and the
  // exchange for its retry is told to wait 400 ms; each attempt has 200 ms.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const { state, get } = agent({
    timeout: 200,
    retry: new RetryPolicy({
      maxAttempts: 2,
      backoff: [0],
      defaultRetryAfter: 400,
      retryAfterJitter: 0,
    }),
  });
  await get();
  state.answers = [
    () => {
      vi.setSystemTime(Date.now() + 841_000);
      state.exchanges = [apiError(429, "rate_limited")];
      return apiError(503, "unavailable");
    },
  ];
  await expect(get()).resolves.toEqual(organization);
  expect(state.tokens).toBe(2);
});

it("signs a request with the current token however many tokens later", async () => {
  // While a request waits to retry, the client moves on through nine tokens
  // and the service stops taking the first: the retry goes out with the latest.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const { state, bearers, get } = agent();
  await get();
  state.answers = [
    async () => {
      for (let n = 0; n < 9; n++) {
        vi.setSystemTime(Date.now() + 720_000);
        await get();
      }
      state.refuse = "Bearer gvt_1";
      return apiError(503, "unavailable");
    },
  ];
  await expect(get()).resolves.toEqual(organization);
  expect((await bearers()).at(-1)).toBe("Bearer gvt_10");
});

it("renews a short token at half its lifetime", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { state, get } = agent();
  state.lifetime = 120;
  await get();
  vi.advanceTimersByTime(59_000);
  await get();
  expect(state.tokens).toBe(1);
  vi.advanceTimersByTime(1_000);
  await get();
  expect(state.tokens).toBe(2);
});

it("signs a request sent with a fetch given to one call", async () => {
  const { client } = agent();
  const seen: (string | null)[] = [];
  const own: typeof fetch = async (input, init) => {
    seen.push(new Request(input, init).headers.get("Authorization"));
    return json(organization);
  };
  await client.organizations.get({ organization: "acme" }, { fetch: own });
  expect(seen).toEqual(["Bearer gvt_1"]);
});

it("does not count a resend after a refusal as an attempt", async () => {
  // Refused, then a 503: two attempts still reach the answer.
  const { state, get } = agent({ retry: new RetryPolicy({ maxAttempts: 2 }) });
  await get();
  state.refuse = "Bearer gvt_1";
  state.answers = [apiError(503, "unavailable")];
  await expect(get()).resolves.toEqual(organization);
  expect(state.tokens).toBe(2);
});

it("waits out a pause that began while a resend waited for its token", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const { state, get } = agent({
    retry: new RetryPolicy({ retryAfterJitter: 0 }),
  });
  const first = get();
  await vi.advanceTimersByTimeAsync(0);
  await first;
  // At 1 s, X is sent and answered 429 at 1.3 s. At 1.1 s, Y is refused and
  // waits 1 s for a new token for its resend; the pause began meanwhile.
  vi.setSystemTime(1_000);
  state.delays = [300];
  state.answers = [
    apiError(401, "unauthenticated"),
    apiError(429, "rate_limited", { "Retry-After": "30" }),
  ];
  const x = get();
  await vi.advanceTimersByTimeAsync(100);
  state.exchangeDelay = 1_000;
  const y = get();
  await vi.advanceTimersByTimeAsync(40_000);
  await Promise.all([x, y]);
  // first; X at 1 s; Y at 1.1 s; then both only once the pause ends at 31.3 s.
  expect(state.sentAt.slice(1)).toEqual([1_000, 1_100, 31_300, 31_300]);
});

it("drops a token refused on a call with its own fetch", async () => {
  const { state, client, bearers, get } = agent();
  await get();
  const refusing: typeof fetch = async () => apiError(401, "unauthenticated");
  await expect(
    client.organizations.get({ organization: "acme" }, { fetch: refusing }),
  ).rejects.toBeInstanceOf(AuthenticationError);
  await get();
  expect(state.tokens).toBe(2);
  expect(await bearers()).toEqual(["Bearer gvt_1", "Bearer gvt_2"]);
});

it("keeps a caller's own Authorization header", async () => {
  const { state, client, requests } = agent();
  await client.account.login(
    { identifier: "ada", password: "pw" },
    { headers: { Authorization: "Basic YWRhOnB3" } },
  );
  const login = requests.filter((r) => r.url.endsWith("/auth/login"));
  expect(login.map((r) => r.headers.get("Authorization"))).toEqual([
    "Basic YWRhOnB3",
  ]);
  expect(state.tokens).toBe(0);
});

it("reports a redirect of the token endpoint without following it", async () => {
  const { state, get } = agent();
  state.exchanges = [
    new Response(null, {
      status: 307,
      headers: { Location: "http://elsewhere.test/oauth/token" },
    }),
  ];
  await expect(get()).rejects.toThrow(/redirect/);
  expect(state.exchangeRedirects).toEqual(["manual"]); // asked once, not followed
});

it("resends after a refusal of a replaced token, then of the current one", async () => {
  // Refused for a token another request already replaced, then for the current
  // one, which was revoked meanwhile: the request still gets a fresh token.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const { state, bearers, get } = agent();
  await get();
  state.answers = [
    async () => {
      vi.setSystemTime(Date.now() + 720_000);
      await get(); // renews to gvt_2
      state.refuse = "Bearer gvt_2";
      return apiError(401, "unauthenticated");
    },
  ];
  await expect(get()).resolves.toEqual(organization);
  expect((await bearers()).slice(-3)).toEqual([
    "Bearer gvt_2",
    "Bearer gvt_2",
    "Bearer gvt_3",
  ]);
});

it("renews a token that fell due during a pause before sending", async () => {
  // As the test above for a pause during a resend's exchange, with a token
  // that falls due before the pause ends: the resend goes with a newer one.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  const { state, bearers, get } = agent({
    retry: new RetryPolicy({ retryAfterJitter: 0 }),
  });
  const first = get();
  await vi.advanceTimersByTimeAsync(0);
  await first;
  vi.setSystemTime(1_000);
  state.delays = [300];
  state.answers = [
    apiError(401, "unauthenticated"),
    apiError(429, "rate_limited", { "Retry-After": "30" }),
  ];
  const x = get();
  await vi.advanceTimersByTimeAsync(100);
  state.exchangeDelay = 1_000;
  state.lifetime = 40; // the resend's token is due 20 s later, before 31.3 s
  const y = get();
  await vi.advanceTimersByTimeAsync(60_000);
  await Promise.all([x, y]);
  expect((await bearers()).slice(-2)).toEqual(["Bearer gvt_3", "Bearer gvt_3"]);
});

it("sends a request refused with an API key once", async () => {
  const { client, requests } = fakeClient(() =>
    apiError(401, "unauthenticated"),
  );
  await expect(
    client.indexes.get({ organization: "acme", index: "docs" }),
  ).rejects.toBeInstanceOf(AuthenticationError);
  expect(requests).toHaveLength(1);
});

it("reports a token answer cut off as a transport error", async () => {
  const { state, get } = agent();
  state.exchanges = [
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"access_'));
          controller.error(new Error("connection reset"));
        },
      }),
      { status: 200 },
    ),
  ];
  await expect(get()).rejects.toBeInstanceOf(TransportError);
});

/** `promise`, or a failure after `ms`: a test of something that must not hang. */
function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms),
    ),
  ]);
}

it("does not wait for a refusal's body when a fetch kept an unread clone", async () => {
  // Cancelling one branch of a cloned body settles only when the other branch
  // is done too; the resend must not wait for that.
  const { state, get } = agent();
  const kept: Response[] = [];
  await get();
  state.refuse = "Bearer gvt_1";
  state.refusal = () => {
    const refusal = apiError(401, "unauthenticated");
    kept.push(refusal.clone());
    return refusal;
  };
  await expect(within(1_000, get())).resolves.toEqual(organization);
  state.answers = [
    () => {
      const failure = apiError(503, "unavailable");
      kept.push(failure.clone());
      return failure;
    },
  ];
  await expect(within(1_000, get())).resolves.toEqual(organization);
  expect(kept).toHaveLength(2);
});

it("leaves Authorization alone on an operation without a bearer token", async () => {
  // No header value marks a request as the agent's: one that matches no
  // token is sent as given.
  const { state, client, requests } = agent();
  await client.account.login(
    { identifier: "ada", password: "pw" },
    { headers: { Authorization: "Bearer agent" } },
  );
  const login = requests.filter((r) => r.url.endsWith("/auth/login"));
  expect(login.map((r) => r.headers.get("Authorization"))).toEqual([
    "Bearer agent",
  ]);
  expect(state.tokens).toBe(0);
});

it("leaves a caller's own Authorization alone whatever its value", async () => {
  // Even a token this client issued earlier, given by the caller, is theirs:
  // it is not replaced, and its refusal is not resent.
  const { state, client, requests, get, bearers } = agent();
  await get();
  state.refuse = "Bearer gvt_1";
  await expect(
    client.account.login(
      { identifier: "ada", password: "pw" },
      { headers: { Authorization: "Bearer gvt_1" } },
    ),
  ).rejects.toBeInstanceOf(AuthenticationError);
  const login = requests.filter((r) => r.url.endsWith("/auth/login"));
  expect(login.map((r) => r.headers.get("Authorization"))).toEqual([
    "Bearer gvt_1",
  ]);
  // The refusal of the caller's request does not drop the client's token.
  state.refuse = "";
  await get();
  expect(state.tokens).toBe(1);
  expect((await bearers()).at(-1)).toBe("Bearer gvt_1");
});

it("signs an operation that takes a bearer token over a header given to the call", async () => {
  // As with an API key, the client's credentials apply to every operation that
  // takes a bearer token; a header given to one call, whatever its value, is
  // replaced, and a refusal is resent with a new token.
  const { state, client, bearers } = agent();
  for (const value of ["Bearer agent", "Bearer gvk_caller"]) {
    await client.indexes.get(
      { organization: "acme", index: "docs" },
      { headers: { Authorization: value } },
    );
  }
  state.refuse = "Bearer gvt_1";
  await client.indexes.get(
    { organization: "acme", index: "docs" },
    { headers: { Authorization: "Bearer agent" } },
  );
  expect(await bearers()).toEqual([
    "Bearer gvt_1",
    "Bearer gvt_1",
    "Bearer gvt_1",
    "Bearer gvt_2",
  ]);
  expect(state.tokens).toBe(2);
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
