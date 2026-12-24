/** A vault in the store its host keeps everything else in, sealed like the rest. */
import type { AsyncCeremonyStore } from "../../server/persistence/index.js";
import type { Vault } from "../run.js";

/**
 * Whose vault it is, and which of theirs. Runs that name the same one share its
 * values. The store takes letters, digits and `_.:@/-`.
 */
export interface VaultOwner {
  readonly tenant: string;
  readonly vault: string;
}

/** Not written yet: it keeps nothing and refuses every value. */
export function storeVault(
  _store: AsyncCeremonyStore,
  { tenant, vault }: VaultOwner,
): Vault {
  return {
    get: async () => undefined,
    version: async () => "none",
    put: async () => {
      throw new Error(
        `no vault on the store took a value of ${tenant}/${vault}`,
      );
    },
    delete: async () => true,
  };
}
