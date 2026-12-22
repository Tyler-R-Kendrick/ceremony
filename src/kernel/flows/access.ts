/**
 * What a flow is asked for: which scopes, at which audience, in which tenant.
 *
 * A declaration says what kind of token a flow ends with. Whether a token that
 * is already held is the one wanted depends on the request, so the request is
 * a parameter of the flow.
 */
import type { Ceremony, Facts, Operators } from "../ceremony.js";
import {
  advance,
  type HumanAnswer,
  type RunDeps,
  type RunStatus,
  type Vault,
} from "../run.js";

export interface Access {
  /** A set: order and repetition mean nothing. */
  readonly scopes: readonly string[];
  /** The API or resource the token is for. Left out, it is the provider's own default. */
  readonly audience?: string | undefined;
  /** The tenant or organization the token acts in. */
  readonly tenant?: string | undefined;
}

/** A flow together with the access it is asked for. */
export interface Asked<F extends Facts, O extends Operators> {
  readonly ceremony: Ceremony<F, O>;
  /** `advance` for this flow and this access. */
  advance(deps: RunDeps<F, O>, answer?: HumanAnswer): Promise<RunStatus>;
  /** The values in `vault` as this flow and this access see them. */
  view(vault: Vault): Vault;
}

/** Not implemented: `access` changes nothing yet. */
export function asking<F extends Facts, O extends Operators>(
  flow: Ceremony<F, O>,
  _access: Access,
): Asked<F, O> {
  return {
    ceremony: flow,
    advance: (deps, answer) => advance(flow, deps, answer),
    view: (vault) => vault,
  };
}
