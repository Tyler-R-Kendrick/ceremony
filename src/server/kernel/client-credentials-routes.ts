/**
 * The client credentials flow on the kernel.
 *
 * No person approves: the host asks the provider as itself, and the token is the
 * tenant's, for each provider and each configuration of it. A run is begun by a
 * signed-in person with the `executor` capability whom the host's policy allows it,
 * and nobody is ever shown the token. Who begins again while their run is open goes
 * on with that run. Who begins while the tenant has a good token is connected with
 * that one, and the provider is not asked.
 */
import { oauthClientCredentials } from "../../kernel/flows/catalog.js";
import {
  clientCredentialsOperators,
  type ClientCredentialsOperators,
} from "./client-credentials.js";
import { createMachineRuns, HELD_BY_HOST, refusedIn } from "./machine-runs.js";
import type {
  KernelOAuth,
  KernelOAuthHost,
  KernelOAuthOptions,
} from "./oauth-runs.js";

export const KERNEL_CLIENT_CREDENTIALS_PATH =
  "/api/v1/kernel/client-credentials/";

/**
 * What a host says to offer the flow. `GitHubRuntimeOptions.kernelClientCredentials`.
 * The providers are named as those of the authorization code flow are.
 */
export type KernelClientCredentialsHost = KernelOAuthHost;

type Asked = Awaited<ReturnType<ClientCredentialsOperators["requestToken"]>>;

const unreached: ClientCredentialsOperators = {
  requestToken: async () => ({ outcome: "clientRejected" }),
};

export const createKernelClientCredentials = (
  options: KernelOAuthOptions,
): KernelOAuth =>
  createMachineRuns(options, {
    flow: oauthClientCredentials,
    name: "client-credentials",
    path: KERNEL_CLIENT_CREDENTIALS_PATH,
    // No person's name is null, so nobody has it for themselves.
    holderOf: () => null,

    probesOf: ({ admitted, clients }, { vaultOf }) => ({
      clientSecret: async () => {
        const there = await clients.held();
        if (there === undefined || there.method === "none") {
          return { held: false };
        }
        const clientId = there.client.client_id;
        const refused = refusedIn(vaultOf(admitted), admitted.run);
        return (await refused.has(clientId))
          ? { held: false }
          : { held: true, value: { clientId, clientSecret: HELD_BY_HOST } };
      },
    }),

    operatorsOf: ({ admitted, calls }, { tokenBy, vaultOf }) => ({
      requestToken: async (context) => {
        const answer = await tokenBy<Asked>(
          admitted,
          (accessToken) => ({ outcome: "issued", values: { accessToken } }),
          () => clientCredentialsOperators(calls).requestToken(context),
        );
        if (answer.outcome === "clientRejected") {
          // A run is under one configuration, so the client has one secret in it.
          const refused = refusedIn(vaultOf(admitted), admitted.run);
          await refused.add(context.values.clientSecret.clientId);
        }
        return answer;
      },
    }),

    unreached,
  });
