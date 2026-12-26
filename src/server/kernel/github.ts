/** The machine steps of the GitHub flows, as calls to GitHub. */
import type {
  githubAppAccess,
  githubUserAccess,
} from "../../kernel/flows/github-app.js";
import type { Adapters } from "../../kernel/index.js";

/**
 * How long one step may take, from its call to its result. A caller's lease is
 * a minute, and what the step made has still to be kept in it.
 */
export const GITHUB_CALL_MS = 15_000;

export interface GitHubCalls {
  /** Reaches https://api.github.com and https://github.com. */
  readonly fetch?: typeof fetch;
  /** The host's clock, which the end of a rate limit is measured on. */
  readonly now?: () => number;
  /** In place of `GITHUB_CALL_MS`. */
  readonly limitMs?: number;
}

export type GitHubOperators = Adapters<
  typeof githubAppAccess.facts,
  typeof githubAppAccess.operators
>["operators"] &
  Adapters<
    typeof githubUserAccess.facts,
    typeof githubUserAccess.operators
  >["operators"];

/** Not written yet: every step fails without a call. */
export function githubOperators(_calls: GitHubCalls = {}): GitHubOperators {
  const unwritten = async (): Promise<never> => {
    throw new Error("no step calls GitHub yet");
  };
  return {
    adoptConfiguredApp: unwritten,
    convertManifest: unwritten,
    mintToken: unwritten,
    exchangeUserGrant: unwritten,
    refreshUserToken: unwritten,
  };
}
