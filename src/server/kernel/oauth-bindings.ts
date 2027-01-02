/**
 * Approved connectors, as the providers of an OAuth flow.
 *
 * A provider has the name of its binding. Its issuer policy, its scopes and the
 * names of its configuration are those a person has approved in it, and requests
 * leave by the way the connectors have.
 */
import {
  oauthPolicyFor,
  requestedScopes,
  selectProfile,
} from "../connectors/formats/openapi/authorize.js";
import type { ConnectorRuntime } from "../connectors/runtime.js";
import type { KernelOAuthHost } from "./oauth-runs.js";
import { digest } from "./runs.js";

/** Only connectors whose operations need the one profile, of this kind, count. */
export function bindingProviders(
  { service, fetch }: Pick<ConnectorRuntime, "service" | "fetch">,
  kind:
    | "oauth-authorization-code"
    | "oauth-device"
    | "oauth-client-credentials" = "oauth-authorization-code",
): KernelOAuthHost {
  return {
    fetch,
    provider: async (actor, name) => {
      const approved = await service.connectable(actor, name);
      if (approved === undefined) return undefined;
      const { binding, configuration } = approved;
      const selected = selectProfile(binding, undefined);
      if (selected.kind !== "profile" || selected.profile.kind !== kind) {
        return undefined;
      }
      const { profile } = selected;
      const policy = oauthPolicyFor(binding, profile.id);
      if (policy === undefined) return undefined;
      const scopes = requestedScopes(binding, profile, {
        requestedPermissions: [],
      });
      return {
        configurationVersion: digest(
          binding.revision,
          binding.policyRevision,
          await configuration.revision(),
          policy,
          scopes,
        ),
        policy,
        scopes,
        configuration,
      };
    },
  };
}
