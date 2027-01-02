/**
 * What is true of a GitHub connection now, as questions to GitHub.
 *
 * A probe answers that a fact does not hold only where GitHub or the host says
 * so. Where GitHub does not answer, or says something else, the probe throws,
 * and the run learns nothing from it. As in `github.ts`, what is thrown never
 * has text from an answer.
 */
import { z } from "zod";
import type {
  githubAppAccess,
  GitHubAppCredentials,
  GitHubInstallation,
  GitHubTarget,
  GitHubToken,
} from "../../kernel/flows/github-app.js";
import type { Adapters } from "../../kernel/index.js";
import {
  type Answer,
  asAskedFor,
  type GitHubCalls,
  githubAsk,
  identitySchema,
  ownedBy,
  permissions,
  read,
  rest,
  signed,
  unexpected,
} from "./github.js";

export type GitHubProbes = Adapters<
  typeof githubAppAccess.facts,
  typeof githubAppAccess.operators
>["probes"];

/** What the host says of the connection, whatever GitHub has. */
export interface GitHubHost {
  /** The one account the host connects, if it names one. */
  readonly account?: string | undefined;
  /** The app the host configured, if it did. */
  readonly app?: GitHubAppCredentials | undefined;
  /** Whether the person may connect this account, where the host names none. */
  allows(login: string): Promise<boolean>;
}

export interface GitHubFacts {
  readonly probes: GitHubProbes;
  /** The account GitHub has under this login, spelled as GitHub does. */
  account(login: string): Promise<GitHubTarget | undefined>;
  /** The installation, if it is one of this app on the target and can be used. */
  installation(
    app: GitHubAppCredentials,
    target: GitHubTarget,
    installationId: number,
  ): Promise<GitHubInstallation | undefined>;
}

/** How much longer a token has to last to count as one that is there. */
export const TOKEN_LEFT_MS = 60_000;

/** What GitHub lets into a login, and how long one is at most. */
export const LOGIN = /^[a-zA-Z0-9-]{1,39}$/;

export const sameLogin = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

const accountSchema = z.object({
  login: z.string().regex(LOGIN),
  type: z.enum(["User", "Organization"]),
});

const installationSchema = z.object({
  id: z.number().int().positive(),
  app_id: z.number().int().positive(),
  account: z.object({ login: z.string().min(1) }),
  suspended_at: z.string().nullish(),
  permissions,
});

const no = { held: false } as const;

export function githubFacts(
  host: GitHubHost,
  calls: GitHubCalls = {},
): GitHubFacts {
  const send = githubAsk(calls);
  const now = calls.now ?? Date.now;

  /** What GitHub says at `path`. Asking changes nothing there. */
  const ask = async (
    probe: string,
    path: string,
    token?: string,
  ): Promise<Answer> => {
    const answer = await send(probe, `https://api.github.com${path}`, {
      method: "GET",
      headers: rest(token),
    });
    if ("outcome" in answer) {
      throw new Error(`${probe}: GitHub gave no answer, ${answer.outcome}`);
    }
    return answer;
  };

  const account: GitHubFacts["account"] = async (login) => {
    if (!LOGIN.test(login)) return undefined;
    const answer = await ask("target", `/users/${login}`);
    if (answer.status === 404) return undefined;
    const found = read("target", answer, accountSchema);
    // GitHub answers for a name it knows under another by now.
    return sameLogin(found.login, login)
      ? { login: found.login, kind: found.type }
      : undefined;
  };

  /** The installation GitHub has at `path`, if the app can use it there. */
  const installationAt = async (
    app: GitHubAppCredentials,
    target: GitHubTarget,
    path: string,
  ): Promise<GitHubInstallation | undefined> => {
    const token = await signed(app);
    if (token === undefined) return undefined;
    const answer = await ask("installation", path, token);
    // The app is gone, or it has no such installation.
    if (answer.status === 401 || answer.status === 404) return undefined;
    const found = read("installation", answer, installationSchema);
    return found.app_id === app.appId &&
      sameLogin(found.account.login, target.login) &&
      !found.suspended_at &&
      asAskedFor(found.permissions)
      ? { installationId: found.id }
      : undefined;
  };

  return {
    account,
    installation: async (app, target, installationId) => {
      const found = await installationAt(
        app,
        target,
        `/app/installations/${installationId}`,
      );
      return found?.installationId === installationId ? found : undefined;
    },
    probes: {
      target: async (context) => {
        const stored = (await context.read("target")) as
          GitHubTarget | undefined;
        if (host.account === undefined) {
          return stored !== undefined && (await host.allows(stored.login))
            ? { held: true, value: stored }
            : no;
        }
        if (stored !== undefined && sameLogin(stored.login, host.account)) {
          return { held: true, value: stored };
        }
        const found = await account(host.account);
        return found === undefined ? no : { held: true, value: found };
      },

      appConfig: async () =>
        host.app === undefined ? no : { held: true, value: host.app },

      app: async (context) => {
        const app = (await context.read("app")) as
          GitHubAppCredentials | undefined;
        const target = (await context.read("target")) as
          GitHubTarget | undefined;
        if (app === undefined || target === undefined) return no;
        const token = await signed(app);
        if (token === undefined) return no;
        const answer = await ask("app", "/app", token);
        if (answer.status === 401 || answer.status === 404) return no;
        const found = read("app", answer, identitySchema);
        return found.id === app.appId &&
          ownedBy(found, target) &&
          asAskedFor(found.permissions)
          ? // The address to install the app at has the slug it has now.
            { held: true, value: { ...app, slug: found.slug } }
          : no;
      },

      installation: async (context) => {
        const app = (await context.read("app")) as
          GitHubAppCredentials | undefined;
        const target = (await context.read("target")) as
          GitHubTarget | undefined;
        if (app === undefined || target === undefined) return no;
        const holders = target.kind === "Organization" ? "orgs" : "users";
        const found = await installationAt(
          app,
          target,
          `/${holders}/${encodeURIComponent(target.login)}/installation`,
        );
        return found === undefined ? no : { held: true, value: found };
      },

      token: async (context) => {
        const stored = (await context.read("token")) as GitHubToken | undefined;
        if (
          stored === undefined ||
          Date.parse(stored.expiresAt) - now() < TOKEN_LEFT_MS
        ) {
          return no;
        }
        const answer = await ask(
          "token",
          "/installation/repositories?per_page=1",
          stored.token,
        );
        if (answer.ok) return { held: true, value: stored };
        // It was revoked, or its installation was suspended.
        if (answer.status === 401 || answer.status === 403) return no;
        throw unexpected("token", answer);
      },
    },
  };
}
