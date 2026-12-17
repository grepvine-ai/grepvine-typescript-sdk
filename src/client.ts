import { createClient } from "./generated/client/index.js";
import { GrepvineApi } from "./generated/sdk.gen.js";
import {
  DEFAULT_ENDPOINT,
  Settings,
  readFile,
  resolve,
  environment,
} from "./config.js";
import {
  APIError,
  ConfigurationError,
  TransportError,
  mapError,
} from "./errors.js";
import { DeviceLogin, Documents, Indexes, Search } from "./resources.js";
import {
  RetryPolicy,
  type SendOptions,
  discard,
  retryingFetch,
} from "./retry.js";

/**
 * Options of {@link GrepvineClient}. Every one is optional.
 */
export interface GrepvineClientOptions {
  /** The API key, sent as a bearer token. */
  apiKey?: string;
  /**
   * An agent secret (`gvs_...`), for working as an agent alone instead of
   * with an API key. The client exchanges it for a short-lived token, renews
   * the token before it expires, and sends only the token with requests.
   */
  agentSecret?: string;
  /** The API endpoint, with or without `/v1`. Default `https://api.grepvine.ai`. */
  endpoint?: string;
  /** The default organization, kept in {@link GrepvineClient.settings}. */
  organization?: string;
  /**
   * Whether to read the `GREPVINE_*` environment variables and the
   * configuration file for the settings the options leave out. Default `true`.
   */
  trustEnv?: boolean;
  /**
   * The time limit of each attempt of a request, in milliseconds. Default
   * 60,000. With an agent secret, an attempt may first wait for its token to
   * be exchanged, which has the same limit per attempt.
   */
  timeout?: number;
  /** How failed requests are retried. */
  retry?: RetryPolicy;
  /** The `fetch` to send requests with. Default `globalThis.fetch`. */
  fetch?: typeof fetch;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DOCUMENTS = "/organizations/{organization}/indexes/{index}/objects";

function normalizeEndpoint(raw: string): string {
  const endpoint = raw.trim().replace(/\/+$/, "");
  const url = URL.parse(endpoint);
  if (!url || !/^https?:$/.test(url.protocol) || /[?#]/.test(endpoint)) {
    throw new ConfigurationError(
      `endpoint ${JSON.stringify(raw)} must be an http or https URL without a query, such as ${DEFAULT_ENDPOINT}`,
    );
  }
  return endpoint.endsWith("/v1") ? endpoint : `${endpoint}/v1`;
}

type AgentToken = ReturnType<typeof agentToken>;

/**
 * A token exchanged for an agent secret, exchanged again when less than three
 * minutes of its lifetime are left or after the service refused it. The secret
 * goes only to the token endpoint, and concurrent requests wait for one
 * exchange.
 */
function agentToken(
  secret: string,
  endpoint: string,
  send: (request: Request, options?: SendOptions) => Promise<Response>,
) {
  const url = `${endpoint.replace(/\/v1$/, "")}/oauth/token`;
  let token = "";
  // The requests this client chose to sign with the agent token, so that a
  // caller's own Authorization, whatever its value, is never taken for ours.
  const signed = new WeakSet<Request>();
  // A token is renewed once less than three minutes (or, for a token of under
  // six minutes, half its lifetime) are left. Every attempt of a request, retries
  // included, asks again, so no attempt goes out with a token that ran out
  // while the request waited.
  let renewAt = 0;
  // A token the service has not refused can be kept until a minute before it
  // expires, as botocore keeps credentials whose refresh failed in its
  // advisory window: a renewal that fails then leaves it in use (see `renew`).
  // The next request that finds the token due exchanges again.
  let keepUntil = 0;
  // Renewals that failed in a row, since the last exchange that succeeded.
  // After two, the current token is used without trying again until it can no
  // longer be kept, so that an outage of the token endpoint does not make every
  // request wait for an exchange that fails.
  let failures = 0;
  let pending: Promise<string> | undefined;
  // While the current token can be kept, renewing it is one attempt, with no
  // wait after a 429, limited to the time left before it can no longer be
  // kept: a failure then leaves it in use. Otherwise the exchange is retried
  // like any other request.
  // `left`: milliseconds the current token can still be kept, for an early
  // renewal in one attempt limited to them; undefined for one with retries.
  const exchange = async (left?: number) => {
    // When the attempt that got the answer was sent: the token's times count
    // from there, not from before earlier attempts and pauses.
    let sentAt = Date.now();
    const response = await send(
      new Request(url, {
        method: "POST",
        // The secret goes to the token endpoint only, never where it redirects.
        redirect: "manual",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_secret: secret,
        }),
      }),
      {
        once:
          left === undefined
            ? undefined
            : { timeout: Math.max(1, Math.floor(left)) },
        onAttempt: (at) => (sentAt = at),
      },
    );
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      discard(response);
      throw new TransportError(
        "the token endpoint answered with a redirect, which is not followed so that the secret goes nowhere else; check the endpoint",
      );
    }
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      throw mapError(response.status, response.headers, body);
    }
    let body:
      { access_token?: unknown; expires_in?: unknown } | null | undefined;
    try {
      body = (await response.json()) as typeof body;
    } catch (error) {
      // An answer that is not JSON is reported below; one cut off is not.
      if (!(error instanceof SyntaxError)) {
        throw new TransportError(
          `the token answer could not be read: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    const fresh: unknown = body?.access_token;
    const lifetime =
      typeof body?.expires_in === "number" ? body.expires_in : Number.NaN;
    if (
      typeof fresh !== "string" ||
      !fresh ||
      !(lifetime > 0 && lifetime < Infinity)
    ) {
      throw new APIError({
        statusCode: response.status,
        code: "invalid_token_response",
        reason: "http",
        message:
          "the token answer has no access_token or a valid expires_in; retry",
        requestId: response.headers.get("x-request-id") ?? undefined,
      });
    }
    // Counted from the send, so that a slow answer does not shift the token's
    // times past the service's.
    token = fresh;
    renewAt = sentAt + Math.max(lifetime - 180, lifetime / 2) * 1000;
    keepUntil = sentAt + (lifetime - 60) * 1000;
    failures = 0;
    return token;
  };
  // A failed exchange leaves the current token in use while it can be kept;
  // an early renewal's time limit ends there, so its failure keeps the token
  // for half a minute more. One that fails later, or after a refusal dropped
  // the token meanwhile, is followed at once by an exchange with retries.
  const renew = async (): Promise<string> => {
    const left = keepUntil - Date.now();
    const once = left > 0;
    try {
      return await exchange(once ? left : undefined);
    } catch (error) {
      failures += 1;
      if (keepUntil && Date.now() < keepUntil + (once ? 30_000 : 0)) {
        return token;
      }
      if (!once) throw error;
    }
    return exchange();
  };
  // Requests waiting for the same exchange share its outcome, the fallback
  // to the current token included.
  const get = (): Promise<string> =>
    Date.now() < renewAt || (failures >= 2 && Date.now() < keepUntil)
      ? Promise.resolve(token)
      : (pending ??= renew().finally(() => (pending = undefined)));
  return {
    /**
     * Take `request` as one to sign with the agent token, on every attempt.
     * The client takes each request of an operation authenticated with a
     * bearer token, unless a login session authenticates it instead.
     */
    claim: (request: Request): void => {
      signed.add(request);
    },
    /**
     * Whether this client took `request` to sign. Asked once per request as
     * it enters the retries; every attempt of a request that is ours is then
     * signed, however many tokens later.
     */
    owns: (request: Request): boolean => signed.has(request),
    /**
     * Sign a request this client owns with the current token, renewing it
     * first when it is due. A cancelled request stops waiting for an exchange
     * in progress, which goes on for the requests still waiting.
     */
    sign: async (request: Request, signal: AbortSignal): Promise<void> => {
      const bearer = await untilAborted(get, signal);
      request.headers.set("Authorization", `Bearer ${bearer}`);
    },
    /**
     * The service refused the token `request` carries: exchange again on the
     * next attempt, unless another request already replaced that token. A
     * request with other credentials carries no token of ours. Returns whether
     * the refused token was the current one.
     */
    refused: (request: Request): boolean => {
      if (
        !token ||
        request.headers.get("Authorization") !== `Bearer ${token}`
      ) {
        return false;
      }
      renewAt = 0;
      keepUntil = 0; // never the fallback of a failed renewal
      return true;
    },
  };
}

/** Whether an operation's security accepts a bearer token. */
function takesBearer(
  security: readonly { type?: string; scheme?: string }[] | undefined,
): boolean {
  return !!security?.some((s) => s.type === "http" && s.scheme === "bearer");
}

/**
 * The promise `start` returns, or the abort of `signal` if that comes first.
 * `start` is not called once `signal` is aborted, so no work is left behind
 * with nobody to handle its failure.
 */
function untilAborted<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const promise = start();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Give every method its own `this`, so that a method can be passed on, as in
 * `paginate(client.indexes.listPage, ...)`. Nested resources are bound when
 * first read.
 */
function bindMethods<T extends object>(target: T): T {
  const seen = new Set(Object.getOwnPropertyNames(target));
  for (
    let proto = Object.getPrototypeOf(target);
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const [name, descriptor] of Object.entries(
      Object.getOwnPropertyDescriptors(proto),
    )) {
      if (name === "constructor" || seen.has(name)) continue;
      seen.add(name);
      const { value, get } = descriptor;
      if (typeof value === "function") {
        Object.defineProperty(target, name, { value: value.bind(target) });
      } else if (get) {
        let resource: object | undefined;
        Object.defineProperty(target, name, {
          get: () => (resource ??= bindMethods(get.call(target))),
        });
      }
    }
  }
  return target;
}

/**
 * A Grepvine client: every API operation is a method of one of its
 * resources.
 *
 * `new GrepvineClient()` is configured like `gv`: each of `apiKey`,
 * `agentSecret`, `endpoint` and `organization` is taken from its option, else
 * from its environment variable (`GREPVINE_API_KEY`, `GREPVINE_AGENT_SECRET`,
 * `GREPVINE_API_ENDPOINT`, `GREPVINE_ORGANIZATION`), else from the
 * configuration file (`$GREPVINE_CONFIG`, else `~/.grepvine/config.yaml` when
 * it exists), else from its default. The API key and the agent secret both
 * come from the first of those sources that sets either; a source that sets
 * both is an error. {@link GrepvineClient.fromEnv} and
 * {@link GrepvineClient.fromConfig} make a client from one of those sources
 * alone, and `trustEnv: false` one from its options alone. Environment
 * variables and files are read only in Node.js.
 *
 * Failed requests are retried according to `retry`, and an error answer is
 * thrown as an {@link APIError} subclass.
 *
 * ```ts
 * import { GrepvineClient } from "@grepvine/sdk";
 *
 * const client = new GrepvineClient({ apiKey: "gvk_..." });
 * for await (const org of client.organizations.list()) {
 *   console.log(org.name, org.role);
 * }
 * ```
 *
 * After {@link Account.login}, the client sends the session's cookie (in
 * Node.js) and CSRF token instead of the API key or agent token until
 * {@link Account.logout}.
 */
export class GrepvineClient extends GrepvineApi {
  /** The API endpoint requests go to, ending in `/v1`. */
  readonly endpoint: string;
  /** The settings the client uses. */
  readonly settings: Settings;
  #indexes?: Indexes;
  #documents?: Documents;
  #deviceLogin?: DeviceLogin;
  #search?: Search;

  constructor(options: GrepvineClientOptions = {}) {
    const settings = resolve(
      {
        apiKey: options.apiKey,
        agentSecret: options.agentSecret,
        endpoint: options.endpoint,
        organization: options.organization,
      },
      options.trustEnv ?? true,
    );
    const endpoint = normalizeEndpoint(settings.endpoint);
    const timeout = options.timeout ?? 60_000;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError("timeout must be a positive number of milliseconds");
    }
    const session = { cookies: [] as string[], csrfToken: "" };
    const { apiKey, agentSecret } = settings;
    let agent: AgentToken | undefined;
    // Each attempt, retries included, is signed as it is sent, so that it
    // carries a token that is still good then, and a request refused for its
    // token is sent once more with a new one.
    const send = retryingFetch(
      options.fetch ?? globalThis.fetch,
      options.retry ?? new RetryPolicy(),
      timeout,
      () => agent,
    );
    if (agentSecret) agent = agentToken(agentSecret, endpoint, send);
    const client = createClient({
      baseUrl: endpoint,
      throwOnError: true,
      responseStyle: "data",
      fetch: send as typeof fetch,
      // In a browser without credentials, the browser keeps the session cookie.
      credentials: apiKey || agentSecret ? undefined : "include",
      // An agent token is set by the request interceptor instead, and by the
      // client's fetch again for each attempt, with the token current then.
      auth: (auth) =>
        auth.scheme !== "bearer" || session.cookies.length || agent
          ? undefined
          : apiKey,
      // A string body (NDJSON) is sent as it is; anything else as JSON.
      bodySerializer: (body) =>
        typeof body === "string" ? body : JSON.stringify(body),
    });

    // An operation that takes a JSON body needs one even when every field is
    // left out; without a field set, the request would otherwise go bodiless.
    for (const method of ["post", "patch"] as const) {
      const call = client[method];
      client[method] = ((opts: Parameters<typeof call>[0]) =>
        call(
          opts.body === undefined &&
            new Headers(opts.headers as HeadersInit).get("Content-Type") ===
              "application/json"
            ? { ...opts, body: {} }
            : opts,
        )) as typeof call;
    }

    client.interceptors.request.use(async (request, opts) => {
      // An operation that takes a bearer token gets the agent token, as it
      // would the API key, replacing a header given to the call. The client's
      // fetch signs each attempt as it is sent; a fetch given to one call gets
      // the request signed here, once.
      if (agent && !session.cookies.length && takesBearer(opts.security)) {
        agent.claim(request);
        if (opts.fetch !== send) await agent.sign(request, request.signal);
      }
      if (session.cookies.length) {
        request.headers.set("Cookie", session.cookies.join("; "));
      }
      if (SAFE_METHODS.has(request.method)) return request;
      if (session.csrfToken) {
        request.headers.set("X-Csrf-Token", session.csrfToken);
      }
      // Document writes take an idempotency key, set once here so that every
      // retry carries the same one. Other routes do not accept the header.
      if (
        opts.url.startsWith(DOCUMENTS) &&
        !request.headers.has("Idempotency-Key")
      ) {
        request.headers.set(
          "Idempotency-Key",
          crypto.randomUUID().replaceAll("-", ""),
        );
      }
      return request;
    });

    client.interceptors.response.use((response, request, opts) => {
      // A refusal through the client's fetch was handled there; one through a
      // fetch given to one call drops the token here, for the next request.
      // A request the client did not sign carries no token of ours.
      if (response.status === 401 && agent?.owns(request))
        agent.refused(request);
      if (response.ok && opts.url === "/auth/login") {
        session.csrfToken = response.headers.get("x-csrf-token") ?? "";
        session.cookies = response.headers
          .getSetCookie()
          .map((cookie) => cookie.split(";", 1)[0].trim())
          .filter(Boolean);
      } else if (response.ok && opts.url === "/auth/logout") {
        session.cookies = [];
        session.csrfToken = "";
      }
      return response;
    });

    client.interceptors.error.use((error, response) =>
      response && !response.ok
        ? mapError(response.status, response.headers, error)
        : error,
    );

    super({ client });
    this.endpoint = endpoint;
    this.settings = settings;
    bindMethods(this);
  }

  /**
   * A client whose settings come only from `GREPVINE_API_KEY`,
   * `GREPVINE_AGENT_SECRET`, `GREPVINE_API_ENDPOINT` and
   * `GREPVINE_ORGANIZATION`; no configuration file is read. A variable that
   * is not set leaves its setting at its default.
   */
  static fromEnv(
    options: Pick<GrepvineClientOptions, "timeout" | "retry" | "fetch"> = {},
  ): GrepvineClient {
    return new GrepvineClient({
      ...options,
      ...environment(),
      trustEnv: false,
    });
  }

  /**
   * A client whose settings come only from the configuration file at `path`,
   * in the format `gv` writes (a leading `~` is the home directory); no
   * `GREPVINE_*` variable is read. Node.js only.
   *
   * Throws {@link ConfigurationError} when the file does not exist, other
   * users can read it, it is not a mapping of settings, or it sets both an
   * API key and an agent secret.
   */
  static fromConfig(
    path: string,
    options: Pick<GrepvineClientOptions, "timeout" | "retry" | "fetch"> = {},
  ): GrepvineClient {
    return new GrepvineClient({
      ...options,
      ...readFile(path),
      trustEnv: false,
    });
  }

  /** Indexes of an organization. */
  override get indexes(): Indexes {
    return (this.#indexes ??= new Indexes({ client: this.client }));
  }

  /** The documents of an index. */
  override get documents(): Documents {
    return (this.#documents ??= new Documents({ client: this.client }));
  }

  /** Searching an index. */
  override get search(): Search {
    return (this.#search ??= new Search({ client: this.client }));
  }

  /** Logging in devices by approval. */
  override get deviceLogin(): DeviceLogin {
    return (this.#deviceLogin ??= new DeviceLogin({ client: this.client }));
  }
}
