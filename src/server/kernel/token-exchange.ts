/** The one step of a token exchange (RFC 8693), as a call to a provider. */
import { z } from "zod";
import type { oauthTokenExchange } from "../../kernel/flows/catalog.js";
import type { Adapters } from "../../kernel/index.js";
import {
  tokenTypeIdentifiers,
  type IssuerPolicy,
} from "../connectors/auth/policy.js";
import { TOKEN_EXCHANGE_GRANT } from "../connectors/auth/token-exchange.js";
import { joinScope } from "../connectors/auth/wire.js";
import { within } from "./calls.js";
import {
  OAUTH_CALL_MS,
  providerCalls,
  unexpected,
  type OAuthCalls,
} from "./oauth.js";

export interface ExchangeCalls extends OAuthCalls {
  /** What the host allows at this issuer. Anything else is not asked for. */
  readonly policy: IssuerPolicy["tokenExchange"];
  /** Who the token is for, by a name the provider has. `resource` is by address. */
  readonly audience?: string | undefined;
  /** What the token to be exchanged is (RFC 8693, section 3). */
  readonly subjectTokenType: string;
  /**
   * Whether `token` is for whom and for what it was asked for with `subjectToken`.
   * Asked before the token is handed on. Rejects where nobody can say so now.
   */
  verify(token: string, subjectToken: string): Promise<boolean>;
}

export type ExchangeOperators = Adapters<
  typeof oauthTokenExchange.facts,
  typeof oauthTokenExchange.operators
>["operators"];

/** What is asked for: a token that calls an API. */
const WANTED = tokenTypeIdentifiers.accessToken;

/** What an error says here that it does not say of the other grants. */
const EXCHANGE_ERRORS = {
  // RFC 8693, section 2.2.2: the token is not acceptable.
  invalid_request: "subjectRejected",
  invalid_grant: "subjectRejected",
  invalid_target: "notAllowed",
} as const;

/** RFC 8693, section 2.2.1: an answer has to say what it issued. */
const issuedSchema = z.object({ issued_token_type: z.literal(WANTED) });

/** Whether the host's policy lets this exchange be asked for. */
export function mayExchange({
  policy,
  audience,
  resource,
  subjectTokenType,
}: Pick<
  ExchangeCalls,
  "policy" | "audience" | "resource" | "subjectTokenType"
>): boolean {
  return (
    policy.enabled &&
    (audience !== undefined || resource !== undefined) &&
    (audience === undefined || policy.audiences.includes(audience)) &&
    (resource === undefined || policy.resources.includes(resource)) &&
    policy.subjectTokenTypes.includes(subjectTokenType) &&
    policy.requestedTokenTypes.includes(WANTED)
  );
}

export function exchangeOperators(calls: ExchangeCalls): ExchangeOperators {
  const { audience, scopes, subjectTokenType, limitMs = OAUTH_CALL_MS } = calls;
  const { tokenFor } = providerCalls(calls);
  return {
    exchange: async ({ values: { subjectToken } }) => {
      if (!mayExchange(calls)) return { outcome: "notAllowed" };
      const began = performance.now();
      const said = await tokenFor(
        "exchange",
        undefined,
        TOKEN_EXCHANGE_GRANT,
        {
          subject_token: subjectToken,
          subject_token_type: subjectTokenType,
          requested_token_type: WANTED,
          ...(audience === undefined ? {} : { audience }),
          ...(scopes.length === 0 ? {} : { scope: joinScope(scopes) }),
        },
        EXCHANGE_ERRORS,
        [subjectToken],
      );
      if ("outcome" in said) return said;
      const { accessToken, body } = said;
      if (!issuedSchema.safeParse(body).success) throw unexpected("exchange");
      // The look at the token has what is left of the time of the step.
      const left = Math.max(1, limitMs - (performance.now() - began));
      const isRight = await within(left, undefined, () =>
        calls.verify(accessToken.token, subjectToken),
      ).catch(() => undefined);
      if (isRight === undefined) return { outcome: "unavailable" };
      if (!isRight) {
        throw new Error(
          "exchange: the token is not the one that was asked for",
        );
      }
      return { outcome: "exchanged", values: { accessToken } };
    },
  };
}
