/**
 * The routes of an OAuth flow in which no person takes part, on top of what the
 * runs of all OAuth flows have (`oauth-runs.ts`).
 *
 * Whoever begins a run, or asks for it, has it go on. It is over then, or says when
 * to come again. There is never anything to answer, and nobody is sent anywhere.
 */
import type { Facts, Operators, Vault } from "../../kernel/index.js";
import {
  createOAuthRuns,
  type KernelOAuth,
  type KernelOAuthOptions,
  type OAuthFlow,
  type OAuthRun,
} from "./oauth-runs.js";
import { digest, unavailable } from "./runs.js";

/**
 * What a run is told in place of a secret the host has. What a run is told is kept
 * in the store, and only the host has to know the secret itself.
 */
export const HELD_BY_HOST = "held by the host";

const REFUSED = "refused";

/**
 * Remembers what the provider has refused in this run, so that it is not sent again
 * before the host has another one. The next run may send it: the provider may have
 * been mended. What is kept is good for telling the same one again, and for nothing
 * else.
 */
export const refusedIn = (vault: Vault, { id }: OAuthRun) => ({
  has: async (secret: string): Promise<boolean> =>
    (await vault.get(REFUSED)) === digest(id, secret),
  add: async (secret: string): Promise<void> => {
    await vault.put(REFUSED, digest(id, secret));
  },
});

export function createMachineRuns<F extends Facts, O extends Operators>(
  options: KernelOAuthOptions,
  flow: Omit<OAuthFlow<F, O>, "redirectUri" | "ownPrefixes">,
): KernelOAuth {
  const { beginFor, goOn, http, json, settled, wake } = createOAuthRuns(
    options,
    {
      ...flow,
      // A client has an address of the host, and no provider sends anybody there.
      redirectUri: options.origin + flow.path,
      ownPrefixes: [REFUSED],
    },
  );
  const none = async (): Promise<Response> => unavailable(404);
  return {
    http: (request) =>
      http(request, {
        begin: async (actor, asked) => {
          const begun = await beginFor(actor, asked);
          return begun instanceof Response
            ? begun
            : json(begun.admitted.run.id, begun.status);
        },
        state: async (first) => {
          const { admitted, status } = await settled(first, await goOn(first));
          return json(admitted.run.id, status);
        },
        human: none,
        answered: none,
        returns: {},
      }),
    wake,
  };
}
