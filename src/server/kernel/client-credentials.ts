/**
 * The one step of the client credentials flow (RFC 6749, 4.4), as a call to a
 * provider. The host asks as itself, so nobody approves and no account is named.
 */
import type { oauthClientCredentials } from "../../kernel/flows/catalog.js";
import type { Adapters } from "../../kernel/index.js";
import { joinScope } from "../connectors/auth/wire.js";
import { providerCalls, type OAuthCalls } from "./oauth.js";

export type ClientCredentialsOperators = Adapters<
  typeof oauthClientCredentials.facts,
  typeof oauthClientCredentials.operators
>["operators"];

export function clientCredentialsOperators(
  calls: OAuthCalls,
): ClientCredentialsOperators {
  const { clients, scopes } = calls;
  const { tokenFor } = providerCalls(calls);
  return {
    // The secret is the one the host has now. The run only says for which client.
    requestToken: async ({ values: { clientSecret } }) => {
      // Anybody could ask as a client without a secret (RFC 6749, 4.4).
      if ((await clients.held())?.method === "none") {
        return { outcome: "clientRejected" };
      }
      const said = await tokenFor(
        "requestToken",
        clientSecret.clientId,
        "client_credentials",
        scopes.length === 0 ? {} : { scope: joinScope(scopes) },
      );
      if ("outcome" in said) return said;
      const { accessToken } = said;
      return { outcome: "issued", values: { accessToken } };
    },
  };
}
