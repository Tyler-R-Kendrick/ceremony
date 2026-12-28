/**
 * Token exchange on the kernel.
 *
 * No person approves: the host has a token of the signed-in person already, and
 * trades it for one that is good elsewhere. A run is begun by that person, with the
 * `executor` capability, where the host's policy allows it. What it gets is kept for
 * that person, for each provider and each configuration of it. Who begins again while
 * their run is open goes on with that run, and who begins while they have a good
 * token is connected with that one.
 *
 * The token that is traded comes from the host and never from a page. It is asked for
 * when it is to be sent, and is written down nowhere.
 */
import { decodeJwt } from "jose";
import type { ActorContext } from "../../core/operation-contracts.js";
import { oauthTokenExchange } from "../../kernel/flows/catalog.js";
import { tokenTypeIdentifiers } from "../connectors/auth/policy.js";
import {
  hostAuthorizedTokenExchange,
  subjectOf,
  verifyIssued,
  type TokenVerificationContext,
} from "../connectors/auth/token-exchange.js";
import { ConnectorError } from "../connectors/errors.js";
import { createMachineRuns, HELD_BY_HOST, refusedIn } from "./machine-runs.js";
import { OAUTH_CALL_MS } from "./oauth.js";
import {
  isDown,
  type AdmittedOAuth,
  type KernelOAuth,
  type KernelOAuthOptions,
  type KernelOAuthProvider,
} from "./oauth-runs.js";
import {
  exchangeOperators,
  mayExchange,
  type ExchangeOperators,
} from "./token-exchange.js";

export const KERNEL_TOKEN_EXCHANGE_PATH = "/api/v1/kernel/token-exchange/";

export interface KernelExchangeProvider extends KernelOAuthProvider {
  /**
   * Who the token is for, by a name the provider has. It has to be one of
   * `policy.tokenExchange.audiences`, as `policy.resource` has to be one of its
   * `resources`. One of the two has to be there.
   */
  readonly audience?: string;
}

/** The token that is traded. */
export interface SubjectToken {
  readonly token: string;
  /** Left out, it is an access token (RFC 8693, section 3). */
  readonly type?: string;
  /**
   * The `sub` the new token has to have. Left out, it is that of `token`, which has
   * to be a JWT of the same issuer then, unless the policy asks for no such check.
   */
  readonly subject?: string;
}

/**
 * What a host says to offer the flow. `GitHubRuntimeOptions.kernelTokenExchange`.
 */
export interface KernelExchangeHost {
  /** The provider of this name, or nothing where the actor has none. */
  provider(
    actor: ActorContext,
    name: string,
  ): Promise<KernelExchangeProvider | undefined>;
  /**
   * The actor's token to trade at this provider now, or nothing where there is none.
   * A run that goes on by the clock asks for the same person and session, with
   * `actorKind` "system".
   */
  subjectToken(
    actor: ActorContext,
    name: string,
  ): Promise<SubjectToken | undefined>;
  /** Reaches the providers. */
  readonly fetch?: typeof fetch;
}

export interface KernelExchangeOptions extends KernelOAuthOptions {
  readonly provider: KernelExchangeHost["provider"];
  readonly subjectToken: KernelExchangeHost["subjectToken"];
}

/** Who the token is for, by a name the provider has. */
const audienceOf = ({
  provider,
}: {
  readonly provider: KernelExchangeProvider;
}): string | undefined => provider.audience;

/**
 * What `look` finds out about a token, or nothing where the token is not good.
 * Rejects where the issuer did not answer, so that nobody can say.
 */
async function lookedAt<T>(
  reach: typeof fetch,
  look: (context: TokenVerificationContext) => Promise<T | undefined>,
): Promise<T | undefined> {
  let isAnswered = true;
  try {
    const found = await look({
      signal: AbortSignal.timeout(OAUTH_CALL_MS),
      environment: {
        fetch: async (input, init) => {
          try {
            const response = await reach(input, init);
            isAnswered &&= response.ok;
            return response;
          } catch (error) {
            isAnswered = false;
            throw error;
          }
        },
      },
    });
    if (found !== undefined) return found;
  } catch (error) {
    if (!(error instanceof ConnectorError) || isDown(error)) throw error;
  }
  if (!isAnswered) throw new Error("The issuer says nothing of the token now");
  return undefined;
}

/** Whether a token says itself that it has ended. */
function isOver(token: string): boolean {
  try {
    const { exp } = decodeJwt(token);
    return exp !== undefined && exp * 1000 <= Date.now();
  } catch {
    return false;
  }
}

type Exchanged = Awaited<ReturnType<ExchangeOperators["exchange"]>>;

const unreached: ExchangeOperators = {
  exchange: async () => ({ outcome: "clientRejected" }),
};

export function createKernelTokenExchange(
  options: KernelExchangeOptions,
): KernelOAuth {
  /** The token there is to trade now, if the provider has not refused it. */
  const toTrade = async (
    { actor, run }: AdmittedOAuth,
    refused: ReturnType<typeof refusedIn>,
  ): Promise<SubjectToken | undefined> => {
    const subject = await options.subjectToken(actor, run.provider);
    return subject === undefined || (await refused.has(subject.token))
      ? undefined
      : subject;
  };

  return createMachineRuns(options, {
    flow: oauthTokenExchange,
    name: "token-exchange",
    path: KERNEL_TOKEN_EXCHANGE_PATH,
    holderOf: (admitted) => [
      admitted.run.subjectId,
      audienceOf(admitted) ?? null,
    ],

    probesOf: ({ admitted }, { vaultOf }) => ({
      subjectToken: async () => {
        const refused = refusedIn(vaultOf(admitted), admitted.run);
        return (await toTrade(admitted, refused)) === undefined
          ? { held: false }
          : { held: true, value: HELD_BY_HOST };
      },
    }),

    operatorsOf: (
      { admitted, server, clients, calls },
      { tokenBy, vaultOf },
    ) => ({
      exchange: (context) =>
        tokenBy<Exchanged>(
          admitted,
          (accessToken) => ({ outcome: "exchanged", values: { accessToken } }),
          async () => {
            const refused = refusedIn(vaultOf(admitted), admitted.run);
            const subject = await toTrade(admitted, refused);
            if (subject === undefined) return { outcome: "subjectRejected" };
            const { token, type = tokenTypeIdentifiers.accessToken } = subject;
            const { policy } = admitted.provider;
            const audience = audienceOf(admitted);
            const wanted = {
              ...calls,
              policy: policy.tokenExchange,
              audience,
              subjectTokenType: type,
            };
            if (!mayExchange(wanted)) return { outcome: "notAllowed" };
            const client = await clients.held();
            if (client === undefined) return { outcome: "clientRejected" };
            const port = hostAuthorizedTokenExchange(policy, server, client);

            // Settled before anything is sent, so that no answer can say whom the
            // token was to be for.
            let expectedSubject = subject.subject;
            if (
              expectedSubject === undefined &&
              policy.tokenExchange.subjectCheck === "required"
            ) {
              try {
                expectedSubject = await lookedAt(options.fetch, (look) =>
                  subjectOf(look, port, token),
                );
              } catch {
                return { outcome: "unavailable" };
              }
              if (expectedSubject === undefined) {
                if (!isOver(token)) return { outcome: "notAllowed" };
                await refused.add(token);
                return { outcome: "subjectRejected" };
              }
            }
            const intended = [audience, calls.resource].filter(
              (each) => each !== undefined,
            );
            const { exchange } = exchangeOperators({
              ...wanted,
              verify: async (issued) =>
                (await lookedAt(options.fetch, (look) =>
                  verifyIssued(look, port, issued, {
                    intended,
                    expectedSubject,
                    expectedActor: undefined,
                  }),
                )) !== undefined,
            });
            const answer = await exchange({
              ...context,
              values: { subjectToken: token },
            });
            if (answer.outcome === "subjectRejected") await refused.add(token);
            return answer;
          },
        ),
    }),

    unreached,
  });
}
