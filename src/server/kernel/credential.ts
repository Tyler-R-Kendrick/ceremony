/**
 * The machine step of the two flows in which a person hands over a secret they
 * have already, an API key or a username and password, as a call to a provider: one
 * harmless request with the secret, which the provider answers for its holder only.
 *
 * Only the status of an answer counts, and none of the rest is read. An answer that
 * no declared outcome describes is thrown, which the runner records as a defect. What
 * is thrown never has text from the answer or from the failure below it, since either
 * can repeat the secret.
 */
import type { apiKey, httpBasic } from "../../kernel/flows/catalog.js";
import type { Adapters } from "../../kernel/index.js";
import { allowedScheme } from "../connectors/auth/policy.js";
import { CALL_MS, LONGEST_REST_MS, restIn, within } from "./calls.js";

/** Where a provider wants the key. */
export type KeyPlacement =
  | {
      readonly in: "header";
      readonly name: string;
      /** What stands before the key, with its space, such as `Bearer `. */
      readonly prefix?: string | undefined;
    }
  | { readonly in: "query"; readonly name: string };

export interface BasicCalls {
  /**
   * The address that is asked with GET. It answers with success to a holder of a
   * good secret, and with 401 to everybody else. It has to be one with `https`.
   */
  readonly check: string;
  /** Lets `check` be one of this machine without `https`. */
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** In place of `CALL_MS`. */
  readonly limitMs?: number;
}

export interface ApiKeyCalls extends BasicCalls {
  readonly placement: KeyPlacement;
}

/**
 * The step `verify`, and the probe of the credential that is held. The probe answers
 * that it is not held where there is none or the provider refuses it, and rejects
 * where the provider does not say.
 */
export type ApiKeyAdapters = Adapters<
  typeof apiKey.facts,
  typeof apiKey.operators
>;
export type HttpBasicAdapters = Adapters<
  typeof httpBasic.facts,
  typeof httpBasic.operators
>;

type Secret = Readonly<Record<string, string>>;

/** The part of a request that has the secret. */
interface Presented {
  readonly header?: readonly [name: string, value: string];
  readonly query?: readonly [name: string, value: string];
}

/** The provider was asked, and gave an answer that no declared outcome describes. */
export class UndeclaredAnswer extends Error {}

type Verified = Awaited<ReturnType<ApiKeyAdapters["operators"]["verify"]>>;
/** What the provider says of a secret. */
type Said = Exclude<Verified, { readonly outcome: "accepted" }> | "accepted";

/** What `fetch` lets into a header, but for the space it takes off both ends. */
const SENDABLE = /^[\t\x20-\x7e\x80-\xff]+$/;

/** The request that asks about a secret. Rejects where it may not be sent. */
function requestFor(
  { check, allowLoopbackHttp = false }: BasicCalls,
  { header, query }: Presented,
): { readonly url: URL; readonly headers: Headers } {
  const url = new URL(check);
  if (!allowedScheme(url, allowLoopbackHttp)) throw new Error();
  if (query !== undefined) {
    // The rest of the query stays as the host has written it.
    const own = url.search === "" ? "" : `${url.search}&`;
    url.search = `${own}${new URLSearchParams([[...query]])}`;
  }
  const headers = new Headers({ accept: "application/json" });
  if (header !== undefined) headers.set(...header);
  return { url, headers };
}

/** `present` answers nothing for a secret that no request can have. */
function adapters(
  calls: BasicCalls,
  present: (secret: Secret) => Presented | undefined,
): ApiKeyAdapters {
  const { limitMs = CALL_MS, now = Date.now } = calls;
  const reach = calls.fetch ?? fetch;

  const ask = async (step: string, secret: Secret): Promise<Said> => {
    const presented = present(secret);
    if (presented === undefined) return { outcome: "rejected" };
    let request: ReturnType<typeof requestFor>;
    try {
      request = requestFor(calls, presented);
    } catch {
      throw new Error(`${step}: the host has no address the secret may go to`);
    }
    const { url, headers } = request;
    // The request changes nothing, so it does not matter whether it arrived.
    const response = await within(limitMs, undefined, (signal) =>
      reach(url, { headers, redirect: "manual", signal }),
    ).catch(() => undefined);
    if (response === undefined) return { outcome: "unavailable" };
    void response.body?.cancel().catch(() => undefined);
    const { status, ok } = response;
    if (ok) return "accepted";
    if (status === 401) return { outcome: "rejected" };
    if (status === 403) return { outcome: "notAllowed" };
    if (status === 429 || status >= 500) {
      const rest = restIn(response.headers, now());
      return {
        outcome: status === 429 ? "rateLimited" : "unavailable",
        ...(rest === undefined
          ? {}
          : { retryAfter: Math.min(rest, LONGEST_REST_MS) }),
      };
    }
    throw new UndeclaredAnswer(
      `${step}: the provider gave an answer nobody expects`,
    );
  };

  return {
    probes: {
      credential: async ({ read }) => {
        const secret = (await read("credential")) as Secret | undefined;
        if (secret === undefined) return { held: false };
        const said = await ask("credential", secret);
        if (said === "accepted") return { held: true, value: secret };
        if (said.outcome === "rejected" || said.outcome === "notAllowed") {
          return { held: false };
        }
        throw new Error(`credential: the provider said ${said.outcome}`);
      },
    },
    operators: {
      verify: async ({ values: { entered } }) => {
        const said = await ask("verify", entered);
        return said === "accepted"
          ? { outcome: "accepted", values: { credential: entered } }
          : said;
      },
    },
  };
}

export function apiKeyAdapters(calls: ApiKeyCalls): ApiKeyAdapters {
  const { placement } = calls;
  return adapters(calls, ({ key }) => {
    if (key === undefined) return undefined;
    if (placement.in === "query") return { query: [placement.name, key] };
    return SENDABLE.test(key)
      ? { header: [placement.name, `${placement.prefix ?? ""}${key}`] }
      : undefined;
  });
}

export function httpBasicAdapters(calls: BasicCalls): HttpBasicAdapters {
  return adapters(calls, ({ username, password }) => {
    if (username === undefined || password === undefined) return undefined;
    // RFC 7617, section 2.1: UTF-8 is what a provider that names a charset takes.
    const pair = Buffer.from(`${username}:${password}`, "utf8");
    return { header: ["authorization", `Basic ${pair.toString("base64")}`] };
  });
}
