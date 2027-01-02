/**
 * Approved connectors, as the providers of the flows in which a person hands over a
 * secret they have.
 *
 * A provider has the name of its binding. The secret is checked by the operation the
 * reviewer has named as the verifier, with the input they have fixed, and requests
 * leave by the way the connectors have.
 */
import type { ActorContext } from "../../core/operation-contracts.js";
import { boundOperation, destinationFor } from "../connectors/binding.js";
import type { RuntimeBinding } from "../connectors/binding.js";
import { selectProfile } from "../connectors/formats/openapi/authorize.js";
import { planSettingsOf } from "../connectors/formats/openapi/plan.js";
import {
  InputRejected,
  serializeRequest,
} from "../connectors/formats/openapi/serialize.js";
import type { ConnectorRuntime } from "../connectors/runtime.js";
import type {
  KernelApiKeyHost,
  KernelHttpBasicHost,
} from "./credential-routes.js";
import { digest } from "./runs.js";

type Connectors = Pick<ConnectorRuntime, "service" | "fetch">;

/**
 * Where the verifier asks, or nothing where its answer would not tell a good secret
 * from a bad one, or it is more than a GET of an address. A plan does not say whether
 * the description lets anybody call the operation without a secret as well, so the
 * reviewer has to name one that does not.
 */
function checkOf(binding: RuntimeBinding, profileId: string) {
  const settings = planSettingsOf(binding);
  if (settings?.verifier === undefined) return undefined;
  const { operationRef, input } = settings.verifier;
  const operation = boundOperation(binding, operationRef);
  const plan = Object.hasOwn(settings.plans, operationRef)
    ? settings.plans[operationRef]
    : undefined;
  if (operation === undefined || plan?.method !== "GET") return undefined;
  const [needed, ...more] = plan.security.profiles;
  if (needed?.profileId !== profileId || more.length > 0) return undefined;
  const destination = destinationFor(binding, operation);
  try {
    const { url, headers, body } = serializeRequest({
      plan,
      destination,
      input,
    });
    if (body !== undefined || Object.keys(headers).length > 0) return undefined;
    return {
      check: url.href,
      allowLoopbackHttp: destination.network === "loopback-fixture",
    };
  } catch (error) {
    if (error instanceof InputRejected) return undefined;
    throw error;
  }
}

/** The profile the operations of an approved connector need, and its check. */
async function approvedOf(
  { service }: Connectors,
  actor: ActorContext,
  name: string,
) {
  const approved = await service.connectable(actor, name);
  if (approved === undefined) return undefined;
  const { binding } = approved;
  const selected = selectProfile(binding, undefined);
  if (selected.kind !== "profile") return undefined;
  const { profile } = selected;
  const checked = checkOf(binding, profile.id);
  if (checked === undefined) return undefined;
  const provider = {
    ...checked,
    configurationVersion: digest(
      binding.revision,
      binding.policyRevision,
      profile,
      checked,
    ),
  };
  return { profile, provider };
}

/** Only connectors whose operations need the one API key count. */
export const apiKeyBindings = (connectors: Connectors): KernelApiKeyHost => ({
  fetch: connectors.fetch,
  provider: async (actor, name) => {
    const found = await approvedOf(connectors, actor, name);
    // No cookie is sent to a provider here.
    if (found?.profile.kind !== "api-key") return undefined;
    const { placement, parameterName } = found.profile;
    if (placement === "cookie") return undefined;
    return {
      ...found.provider,
      placement: { in: placement, name: parameterName },
    };
  },
});

/** Only connectors whose operations need the one username and password count. */
export const httpBasicBindings = (
  connectors: Connectors,
): KernelHttpBasicHost => ({
  fetch: connectors.fetch,
  provider: async (actor, name) => {
    const found = await approvedOf(connectors, actor, name);
    return found?.profile.kind === "http-basic" ? found.provider : undefined;
  },
});
