/**
 * Providers that give a token where nobody approves, and the host of
 * `oauth-host.ts` with the two flows for them on the kernel: client credentials and
 * token exchange.
 *
 * What the routes are, under `/api/v1/kernel/client-credentials/` and under
 * `/api/v1/kernel/token-exchange/`:
 *
 * - `POST runs` with `{ provider }`, the name the host has for it, begins a run of
 *   this session for it, or goes on with the one that is open. The answer is a
 *   `RunStatus` as JSON, with the `runId` beside it.
 * - `GET runs/{runId}` answers the same.
 *
 * No run is ever `awaiting`, so there is nothing to answer and no page to be sent to.
 *
 * Who may begin: a signed-in person with the `executor` capability whom the host's
 * policy allows it. No agent begins a run. What a second begin does: it goes on with
 * the run that is open, or finds the token there is, and asks the provider only where
 * there is none that is good. The token of the client credentials flow is the
 * tenant's, and one that was traded is the person's.
 *
 * `GitHubRuntimeOptions.kernelClientCredentials` is a `KernelClientCredentialsHost`
 * and `kernelTokenExchange` a `KernelExchangeHost`. Without them there are no such
 * routes.
 *
 * A provider is the authorization server of tests/connectors/doubles, over HTTP on
 * this machine, which follows RFC 6749, 7517 and 8693. Its answers were recorded from
 * no provider. Its clock is the host's. Every credential is made up.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  issuerPolicy,
  type IssuerPolicyInput,
} from "../../src/server/connectors/auth/policy.js";
import type { GitHubRuntimeOptions } from "../../src/server/github-runtime.js";
import {
  KERNEL_CLIENT_CREDENTIALS_PATH,
  type KernelClientCredentialsHost,
} from "../../src/server/kernel/client-credentials-routes.js";
import {
  KERNEL_TOKEN_EXCHANGE_PATH,
  type KernelExchangeHost,
  type SubjectToken,
} from "../../src/server/kernel/token-exchange-routes.js";
import { recordKinds } from "../../src/server/persistence/index.js";
import type { AuthorizationServerOptions } from "../connectors/doubles/authorization-server.js";
import { type Browser, type State, TENANT } from "./host.js";
import {
  openOAuth,
  provider,
  SCOPES,
  type OAuthHost,
  type Provider,
} from "./oauth-host.js";

export const TOKEN = /\/token$/;
export const AUDIENCE = "billing";
const CLIENT_SECRET = "canaryClientSecret0123456789";

export type Flow = "client-credentials" | "token-exchange";
export const flows: readonly Flow[] = ["client-credentials", "token-exchange"];
export const RUNS_OF: Readonly<Record<Flow, string>> = {
  "client-credentials": `${KERNEL_CLIENT_CREDENTIALS_PATH}runs`,
  "token-exchange": `${KERNEL_TOKEN_EXCHANGE_PATH}runs`,
};
/** What the host's policy is told a run is for. */
export const PROFILE_OF: Readonly<Record<Flow, string>> = {
  "client-credentials": "oauth-client-credentials",
  "token-exchange": "oauth-token-exchange",
};

/** A provider that has this flow. */
export const machineProvider = (
  t: TestContext,
  flow: Flow,
  options: AuthorizationServerOptions = {},
  policy: Partial<IssuerPolicyInput> = {},
): Promise<Provider> =>
  provider(
    t,
    "api",
    {
      now: () => Date.now(),
      ...(flow === "client-credentials"
        ? { clientCredentials: true }
        : { tokenExchange: true, exchangeAudiences: [AUDIENCE] }),
      ...options,
    },
    {
      ...(flow === "token-exchange"
        ? { tokenExchange: { enabled: true, audiences: [AUDIENCE] } }
        : {}),
      ...policy,
    },
  );

/** How often the provider was asked for a token, answered or not. */
export const asks = (one: Provider): number =>
  one.calls.filter((call) => call === "POST /token").length;

export interface MachineBrowser extends Pick<Browser, "get" | "post"> {
  begin(): Promise<State>;
  state(runId: string): Promise<State>;
}
export interface MachineHost extends Omit<OAuthHost, "as"> {
  as(person?: Partial<ActorContext>): MachineBrowser;
  /** Everything the store has of a tenant, unsealed, as text. */
  everything(tenant?: string): Promise<string>;
  /** Whom the host was asked for a token of, one for each time. */
  readonly askedFor: ActorContext[];
}

export interface MachineOptions extends Partial<GitHubRuntimeOptions> {
  /** The names of the configuration that have no value. */
  readonly without?: readonly string[];
  /** Answers in place of a token of the actor that the provider has made. */
  readonly subject?: (actor: ActorContext) => Promise<SubjectToken | undefined>;
}

/** A host that offers `flow` at `one`. */
export function openMachine(
  t: TestContext,
  flow: Flow,
  one: Provider,
  { without = [], subject, ...options }: MachineOptions = {},
): MachineHost {
  let version = "v1";
  const askedFor: ActorContext[] = [];
  const values: Readonly<Record<string, string>> = {
    CLIENT_ID: `${one.name}-client`,
    CLIENT_SECRET,
  };
  const has = (key: string) => key in values && !without.includes(key);
  const offered: KernelClientCredentialsHost = {
    provider: async (_actor, name) =>
      name === one.name
        ? {
            configurationVersion: version,
            policy: issuerPolicy(one.policy),
            scopes: SCOPES,
            configuration: {
              read: async (key) => (has(key) ? values[key] : undefined),
              present: async (keys) => new Set(keys.filter(has)),
              revision: async () => version,
            },
          }
        : undefined,
    fetch: async (input, init) => {
      const request = new Request(input as string, init as RequestInit);
      const { origin } = new URL(request.url);
      assert.equal(origin, one.server.origin, `${origin} is no provider`);
      return one.fetch(request);
    },
  };
  const own = async ({ subjectId }: ActorContext): Promise<SubjectToken> => ({
    token: await one.server.mintToken({
      subject: subjectId,
      audience: "ceremony",
    }),
  });
  const kernelTokenExchange: KernelExchangeHost = {
    ...offered,
    provider: async (actor, name) => {
      const found = await offered.provider(actor, name);
      return found && { ...found, audience: AUDIENCE };
    },
    subjectToken: async (actor, name) => {
      assert.equal(name, one.name);
      askedFor.push(actor);
      const said = await (subject ?? own)(actor);
      if (said !== undefined) one.secrets.add(said.token);
      return said;
    },
  };
  const given = {
    ...options,
    ...(flow === "client-credentials"
      ? { kernelClientCredentials: offered }
      : { kernelTokenExchange }),
  };
  // It looks for the secrets of the provider in every answer and journal.
  const host = openOAuth(t, [one], given);
  return {
    ...host,
    askedFor,
    configure: (next) => {
      version = next;
      host.configure(next);
    },
    everything: (tenant = TENANT) =>
      host.store.transaction(async (tx) => {
        const all: unknown[] = [];
        for (const kind of recordKinds) {
          const records = await tx.list(tenant, kind, 1000);
          assert.ok(records.length < 1000, kind);
          all.push(...records);
        }
        return JSON.stringify(all);
      }),
    as: (person) => {
      const { get, post } = host.as(person);
      const stateIn = async (response: Response): Promise<State> => {
        const text = await response.text();
        assert.equal(response.status, 200, text);
        return JSON.parse(text) as State;
      };
      return {
        get,
        post,
        begin: async () =>
          stateIn(await post(RUNS_OF[flow], { provider: one.name })),
        state: async (runId) => stateIn(await get(`${RUNS_OF[flow]}/${runId}`)),
      };
    },
  };
}

/** Lets the time pass until the run may go on. */
export function wait(host: MachineHost, state: State): void {
  assert.ok(
    state.status === "waiting" || state.status === "busy",
    JSON.stringify(state),
  );
  const at = state.status === "waiting" ? state.wakeAt : state.until;
  host.later(Math.max(0, at - Date.now()) + 1);
}

/** Begins, and waits where that is asked for, until the run is over. */
export async function drive(
  host: MachineHost,
  browser: MachineBrowser,
): Promise<State> {
  let state = await browser.begin();
  for (let turn = 0; turn < 20; turn += 1) {
    if (state.status === "success" || state.status === "failed") return state;
    wait(host, state);
    state = await browser.state(state.runId);
  }
  assert.fail(`the run is stranded: ${JSON.stringify(state)}`);
}

/** `drive` until there is a connection. */
export async function connectMachine(
  host: MachineHost,
  browser: MachineBrowser,
): Promise<State> {
  const state = await drive(host, browser);
  assert.equal(state.status, "success", JSON.stringify(state));
  return state;
}
