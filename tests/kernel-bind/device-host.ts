/**
 * Providers with device authorization, and the host of `oauth-host.ts` with that
 * flow on the kernel.
 *
 * What the routes are:
 *
 * - `POST /api/v1/kernel/device/runs` with `{ provider }`, the name the host has
 *   for it, begins a run of this session for it, or goes on with the last one.
 *   The answer is a `RunStatus` as JSON, with the `runId` beside it.
 * - `GET  /api/v1/kernel/device/runs/{runId}` answers the same.
 * - `POST /api/v1/kernel/device/runs/{runId}/answer` takes what a page may send,
 *   `{ requestId, action }`, and answers the same.
 *
 * While the person has not approved, the run is `awaiting` and shows the address
 * and the code. Each of the three then asks the provider once, if it may be asked
 * by now, and `wakeAt` says from when it may be asked again. The first time is an
 * interval after the code was given: nobody has entered it before.
 *
 * `GitHubRuntimeOptions.kernelDevice` is a `KernelDeviceHost`, and without one
 * there are no such routes.
 *
 * A provider is the authorization server of tests/connectors/doubles, over HTTP
 * on this machine, which follows RFC 8628. Its answers were recorded from no
 * provider. Its clock is this machine's, and not the host's. Every credential is
 * made up.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { issuerPolicy } from "../../src/server/connectors/auth/policy.js";
import type { GitHubRuntimeOptions } from "../../src/server/github-runtime.js";
import {
  KERNEL_DEVICE_PATH,
  type KernelDeviceHost,
} from "../../src/server/kernel/device-routes.js";
import type { IssuerPolicyInput } from "../../src/server/connectors/auth/policy.js";
import {
  startAuthorizationServer,
  type AuthorizationServerOptions,
} from "../connectors/doubles/authorization-server.js";
import { asked, type GitHub, type State } from "./host.js";
import {
  openOAuth,
  Provider,
  SCOPES,
  type OAuthBrowser,
  type OAuthHost,
} from "./oauth-host.js";

export const DEVICE_RUNS = `${KERNEL_DEVICE_PATH}runs`;
export const TOKEN = /\/token$/;
export const DEVICE = /\/device$/;
export const SECOND = 1_000;
const CLIENT_SECRET = "canaryClientSecret0123456789";

/** What has ended for a code, whatever the person does then (RFC 8628, 3.5). */
const ENDINGS: ReadonlySet<unknown> = new Set([
  "access_denied",
  "expired_token",
  "invalid_grant",
]);

interface Shown {
  /** The least time between two polls by now. */
  interval: number;
  /** From when the next poll may come, on the host's clock. */
  from: number;
  /** A poll for it is out. */
  out: boolean;
  over: boolean;
}

export class DeviceProvider extends Provider {
  /** How often it was asked whether a person has approved. */
  polls = 0;
  /** Polls that came before they might, two at a time, or after the end. */
  readonly early: string[] = [];
  /** Called for each poll that has left, before the provider reads it. */
  onItsWay?: () => void;
  private readonly shown = new Map<string, Shown>();

  /** `fetch`, with an eye on when the polls come. */
  readonly ask = async (request: Request): Promise<Response> => {
    const code = new URLSearchParams(await request.clone().text()).get(
      "device_code",
    );
    const one = code === null ? undefined : this.shown.get(code);
    if (code !== null) {
      this.onItsWay?.();
      this.polls += 1;
      const said = `poll ${this.polls}`;
      if (one === undefined) this.early.push(`${said}: a code nobody gave`);
      else {
        // Two clocks are read, so a little is left over.
        const left = one.from - Date.now();
        if (left > 50) this.early.push(`${said}: ${left} ms too soon`);
        if (one.out) this.early.push(`${said}: while another is out`);
        if (one.over) this.early.push(`${said}: after the end`);
        one.out = true;
        one.from = Date.now() + one.interval;
      }
    }
    try {
      const response = await this.fetch(request);
      const body = (await response
        .clone()
        .json()
        .catch(() => ({}))) as Readonly<Record<string, unknown>>;
      const given = body["device_code"];
      if (typeof given === "string") {
        this.secrets.add(given);
        const interval = Number(body["interval"] ?? 5) * SECOND;
        this.shown.set(given, {
          interval,
          from: Date.now() + interval,
          out: false,
          over: false,
        });
      }
      if (one !== undefined) {
        if (body["error"] === "slow_down") {
          one.interval += 5 * SECOND;
          one.from += 5 * SECOND;
        }
        const rest = Number(response.headers.get("retry-after") ?? 0) * SECOND;
        one.from = Math.max(one.from, Date.now() + rest);
        // A caller who cannot use what came may ask what became of the code.
        one.over =
          (body["access_token"] !== undefined &&
            body["refresh_token"] !== undefined) ||
          ENDINGS.has(body["error"]);
      }
      return response;
    } finally {
      if (one !== undefined) one.out = false;
    }
  };

  /** The person enters the code they were shown and approves, or refuses. */
  enter(state: State, approves = true): void {
    const { userCode } = shownIn(state);
    assert.ok(
      approves
        ? this.server.approveDevice(userCode)
        : this.server.denyDevice(userCode),
      "the provider gave this code",
    );
  }
}

/** A provider that asks for five seconds between two polls. */
export async function deviceProvider(
  t: TestContext,
  name = "tv",
  options: AuthorizationServerOptions = {},
  policy: Partial<IssuerPolicyInput> = {},
): Promise<DeviceProvider> {
  const server = await startAuthorizationServer({
    clientId: `${name}-client`,
    clientSecret: CLIENT_SECRET,
    scopes: SCOPES,
    deviceFlow: true,
    deviceRefresh: true,
    deviceInterval: 5,
    ...options,
  });
  t.after(() => server.close());
  const one = new DeviceProvider(name, server, {
    issuer: server.issuer,
    allowLoopbackHttp: true,
    registration: {
      allowed: ["pre-registered"],
      clientIdConfiguration: "CLIENT_ID",
      clientSecretConfiguration: "CLIENT_SECRET",
    },
    ...policy,
  });
  t.after(() => {
    assert.deepEqual(one.early, [], "polls that should not have come");
    assert.deepEqual(one.again, [], "sent again");
  });
  return one;
}

export interface DeviceHost extends Omit<OAuthHost, "as"> {
  as(person?: Parameters<OAuthHost["as"]>[0]): DeviceBrowser;
}
export interface DeviceBrowser extends Omit<OAuthBrowser, "goTo"> {
  /** What a page sends when the person presses this button. */
  press(state: State, action: string): Promise<State>;
}

export function openDevice(
  t: TestContext,
  providers: readonly DeviceProvider[],
  options: Partial<GitHubRuntimeOptions> = {},
  github?: GitHub,
): DeviceHost {
  let version = "v1";
  const kernelDevice: KernelDeviceHost = {
    provider: async (_actor, name) => {
      const one = providers.find((each) => each.name === name);
      const values: Readonly<Record<string, string>> = {
        CLIENT_ID: `${name}-client`,
        CLIENT_SECRET,
      };
      return (
        one && {
          configurationVersion: version,
          policy: issuerPolicy(one.policy),
          scopes: SCOPES,
          configuration: {
            read: async (key) => values[key],
            present: async (keys) =>
              new Set(keys.filter((key) => key in values)),
            revision: async () => version,
          },
        }
      );
    },
    fetch: async (input, init) => {
      const request = new Request(input as string, init as RequestInit);
      const { origin } = new URL(request.url);
      const one = providers.find((each) => each.server.origin === origin);
      assert.ok(one, `${origin} is no provider`);
      return one.ask(request);
    },
  };
  const given = { ...options, kernelDevice };
  // It looks for the secrets of the providers in every answer and journal.
  const host = openOAuth(t, providers, given, github);
  return {
    ...host,
    configure: (next) => {
      version = next;
      host.configure(next);
    },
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
        begin: async (name = providers[0]?.name ?? "") =>
          stateIn(await post(DEVICE_RUNS, { provider: name })),
        state: async (runId) => stateIn(await get(`${DEVICE_RUNS}/${runId}`)),
        press: async (state, action) => {
          const { requestId } = asked(state, "approveOnDevice");
          return stateIn(
            await post(`${DEVICE_RUNS}/${state.runId}/answer`, {
              requestId,
              action,
            }),
          );
        },
      };
    },
  };
}

/** What the person is shown to enter elsewhere, and nothing beside it. */
export function shownIn(state: State): {
  readonly userCode: string;
  readonly verificationUri: string;
} {
  const { shows } = asked(state, "approveOnDevice");
  assert.deepEqual(Object.keys(shows), ["deviceGrant"]);
  const grant = shows["deviceGrant"] as ReturnType<typeof shownIn>;
  assert.deepEqual(Object.keys(grant).sort(), ["userCode", "verificationUri"]);
  return grant;
}

/** When the run is to be asked for again. */
export function nextAt(state: State): number {
  assert.ok("wakeAt" in state && state.wakeAt !== undefined, state.status);
  return state.wakeAt;
}

/** Lets the time pass until then. */
export function wait(host: DeviceHost, state: State): void {
  const at = state.status === "busy" ? state.until : nextAt(state);
  host.later(Math.max(0, at - Date.now()) + 1);
}

/**
 * The person asks for the connection and approves each code they are shown, while
 * the page asks whenever it is to, until the run is over. How often they approved,
 * and how it ended.
 */
export async function drive(
  host: DeviceHost,
  browser: DeviceBrowser,
  one: DeviceProvider,
): Promise<{ readonly approvals: number; readonly state: State }> {
  const entered = new Set<string>();
  let state = await browser.begin(one.name);
  for (let turn = 0; turn < 40; turn += 1) {
    if (state.status === "success" || state.status === "failed") {
      return { approvals: entered.size, state };
    }
    if (state.status === "awaiting") {
      const { userCode } = shownIn(state);
      if (!entered.has(userCode)) one.enter(state);
      entered.add(userCode);
    }
    wait(host, state);
    state = await browser.state(state.runId);
  }
  assert.fail(`the person is stranded: ${JSON.stringify(state)}`);
}

/** `drive` until they have the connection. How often they approved. */
export async function connectDevice(
  host: DeviceHost,
  browser: DeviceBrowser,
  one: DeviceProvider,
): Promise<number> {
  const { approvals, state } = await drive(host, browser, one);
  assert.equal(state.status, "success", JSON.stringify(state));
  return approvals;
}
