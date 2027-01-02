/**
 * The machine steps of device authorization (RFC 8628), and one poll for the
 * person's approval, as calls to a provider.
 */
import * as oauth from "oauth4webapi";
import { z } from "zod";
import { presentationUrlSchema } from "../../core/connectors/index.js";
import { oauthDevice } from "../../kernel/flows/catalog.js";
import type { Adapters, FactDecl } from "../../kernel/index.js";
import { resourceParameters } from "../connectors/auth/permissions.js";
import { joinScope, requestOptions } from "../connectors/auth/wire.js";
import {
  ConnectionFailed,
  OAUTH_CALL_MS,
  providerCalls,
  unexpected,
  type OAuthCalls,
} from "./oauth.js";

/** What the host keeps of a code it shows. The code of the device is private. */
export interface DeviceRequest {
  readonly deviceCode: string;
  readonly userCode: string;
  /** The client the code was given to. */
  readonly clientId: string;
  /** How long to wait between two polls, in milliseconds. */
  readonly interval: number;
}

export interface DeviceCalls extends OAuthCalls {
  /** Keeps what the polls for a code need, before anybody is shown the code. */
  keepRequest(request: DeviceRequest): Promise<void>;
}

export type DeviceOperators = Adapters<
  typeof oauthDevice.facts,
  typeof oauthDevice.operators
>["operators"];

/** What one poll came to: an ending of `approveOnDevice`, or a rest. */
export type DevicePoll =
  | {
      readonly outcome: "approved";
      readonly values: {
        readonly accessToken: {
          readonly token: string;
          readonly expiresAt: string;
          readonly scope?: string | undefined;
        };
        readonly refreshToken: string;
      };
    }
  | {
      readonly outcome:
        "declined" | "expired" | "clientRejected" | "requestRejected";
    }
  | {
      /** Nothing has ended. */
      readonly outcome: "pending";
      /** How long to leave the provider alone now, in milliseconds. */
      readonly retryAfter: number;
      /** The interval from now on, which is never less than it was. */
      readonly interval: number;
    };

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** How long to wait where the provider does not say (RFC 8628, 3.2). */
const USUAL_SECONDS = 5;
/** What `slow_down` adds to the interval (RFC 8628, 3.5). */
const SLOWER_MS = 5_000;
/** Doubling an interval goes no further. */
const DOUBLED_MS = 60_000;
/** The longest a provider is left alone. A code is over long before. */
const LONGEST_REST_MS = 24 * 60 * 60_000;

/** The most characters a page has room for: the address, a space and the code. */
const { longest: LONGEST = 0 }: FactDecl = oauthDevice.facts.deviceGrant;

// Some providers write the number as text.
const secondsSchema = z.preprocess(
  (seconds) =>
    typeof seconds === "string" && /^\d{1,10}$/.test(seconds)
      ? Number(seconds)
      : seconds,
  z
    .number()
    .nonnegative()
    .max(LONGEST_REST_MS / 1000),
);
const grantSchema = z.object({
  device_code: z.string().min(1).max(4096),
  // What the person cannot see they could not enter.
  user_code: z.string().regex(/^[^\p{C}]*[^\p{C}\p{Z}][^\p{C}]*$/u),
  verification_uri: presentationUrlSchema.transform(
    (address) => new URL(address).href,
  ),
  interval: secondsSchema.default(USUAL_SECONDS),
});

const slowDownSchema = z.object({ interval: secondsSchema });

const milliseconds = (seconds: number): number =>
  Math.ceil(Math.max(1, seconds) * 1000);

export function deviceOperators(calls: DeviceCalls): DeviceOperators {
  const { server, scopes } = calls;
  const { metadata } = server;
  const { askAs, registerClient, refresh } = providerCalls(calls);
  const network = {
    fetch: calls.fetch ?? fetch,
    // The limit of the step comes first.
    timeoutMs: 2 * (calls.limitMs ?? OAUTH_CALL_MS),
    allowLoopbackHttp: server.allowLoopbackHttp,
  };
  return {
    registerClient: () =>
      registerClient({
        grantTypes: [DEVICE_GRANT, "refresh_token"],
        responseTypes: [],
        redirects: false,
      }),

    refresh,

    startDevice: async ({ values: { client } }) => {
      if (
        metadata.device_authorization_endpoint === undefined ||
        metadata.token_endpoint === undefined
      ) {
        return { outcome: "unsupported" };
      }
      const { clientId } = client;
      const said = await askAs("startDevice", clientId, (held, signal) =>
        oauth.deviceAuthorizationRequest(
          metadata,
          held.client,
          held.authentication(),
          {
            ...(scopes.length === 0 ? {} : { scope: joinScope(scopes) }),
            ...resourceParameters(calls.resource),
          },
          { ...requestOptions(network), signal },
        ),
      );
      if ("outcome" in said) {
        // A code that nobody was shown binds nobody, so another may be asked for.
        return said.outcome === "timedOut" ? { outcome: "unavailable" } : said;
      }
      const grant = said.ok ? grantSchema.safeParse(said.body) : undefined;
      if (said.error !== undefined || !grant?.success) {
        throw unexpected("startDevice");
      }
      const {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        interval,
      } = grant.data;
      if (
        verificationUri.length + 1 + userCode.length > LONGEST ||
        (!server.allowLoopbackHttp && !verificationUri.startsWith("https:"))
      ) {
        throw new Error("startDevice: the code cannot be shown to a person");
      }
      await calls.keepRequest({
        deviceCode,
        userCode,
        clientId,
        interval: milliseconds(interval),
      });
      return {
        outcome: "started",
        values: { deviceGrant: { userCode, verificationUri } },
      };
    },
  };
}

/**
 * What a poll comes to that was not answered, where the provider does not say for
 * how long to leave it alone: from now on it is asked less often (RFC 8628, 3.5).
 */
export function unanswered(
  interval: number,
): Extract<DevicePoll, { readonly outcome: "pending" }> {
  const longer = Math.max(
    interval + SLOWER_MS,
    Math.min(2 * interval, DOUBLED_MS),
  );
  return { outcome: "pending", retryAfter: longer, interval: longer };
}

/**
 * Asks the provider once whether the person has approved. An answer that is none
 * of a token endpoint is thrown, and so are tokens the flow cannot go on with.
 */
export async function pollDevice(
  calls: OAuthCalls,
  request: Pick<DeviceRequest, "deviceCode" | "clientId" | "interval">,
): Promise<DevicePoll> {
  const { trade, approvalIn } = providerCalls(calls);
  const { deviceCode, clientId, interval } = request;
  const rest = (every: number, asked = 0): DevicePoll => ({
    outcome: "pending",
    retryAfter: Math.min(
      Math.max(every, Math.ceil(asked)),
      Math.max(every, LONGEST_REST_MS),
    ),
    interval: every,
  });
  let said: Awaited<ReturnType<typeof trade>>;
  try {
    said = await trade("poll", clientId, DEVICE_GRANT, {
      device_code: deviceCode,
    });
  } catch (error) {
    if (error instanceof ConnectionFailed) return unanswered(interval);
    throw error;
  }
  if ("outcome" in said) {
    if (
      said.outcome === "clientRejected" ||
      said.outcome === "requestRejected"
    ) {
      return { outcome: said.outcome };
    }
    return "retryAfter" in said && said.retryAfter !== undefined
      ? rest(interval, said.retryAfter)
      : unanswered(interval);
  }
  switch (said.error) {
    case "authorization_pending":
      return rest(interval);
    case "slow_down": {
      // Some providers name the interval they want by now.
      const named = slowDownSchema.safeParse(said.body).data?.interval ?? 0;
      return rest(Math.max(interval + SLOWER_MS, milliseconds(named)));
    }
    case "access_denied":
      return { outcome: "declined" };
    case "expired_token":
    case "invalid_grant":
      return { outcome: "expired" };
    default:
      return {
        outcome: "approved",
        values: approvalIn("poll", said, said.began),
      };
  }
}
