/**
 * What the tests of this folder have in common: a store whose leases end by the clock
 * of the host, requests that go on in turns, a provider in this process, and what TLC
 * says of the ways in which requests can meet.
 *
 * A turn is one store transaction, one request to the provider, or one moment of
 * waiting (`Caller` in ../kernel-routes/turns.ts). A request that is stopped for good is
 * a caller that died. One that is stopped while its lease ends, and then goes on, was
 * given up on. No answer of the provider was recorded from a real one.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import { issuerPolicy } from "../../src/server/connectors/auth/policy.js";
import type { KernelOAuthHost } from "../../src/server/kernel/oauth-runs.js";
import {
  PersistenceConflict,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type Fence,
  type RecordKey,
} from "../../src/server/persistence/index.js";
import { TENANT, type State } from "../../tests/kernel-bind/host.js";
import { Caller, comesTo } from "../kernel-routes/turns.js";

export { Caller };

const KEYS = { current: "test", keys: { test: randomBytes(32) } };
const nameOf = ({ tenant, kind, id }: RecordKey): string =>
  JSON.stringify([tenant, kind, id]);

/** A change that a transaction is about to make. */
export interface Change {
  readonly key: RecordKey;
  /** What it stores. Nothing where it deletes. */
  readonly value?: unknown;
}

/**
 * A store in memory. A request stops before each transaction. `about` looks at one
 * change of the transaction before it is made, and answers where the request stops
 * instead: the transaction is undone then, and made again when the request goes on.
 */
export function memory(about?: (change: Change) => string | undefined) {
  const backing = new SQLiteCeremonyStore(":memory:", KEYS);
  const ends = new Map<string, number>();
  const fences = new Map<string, Fence>();
  const isOver = (key: RecordKey) =>
    (ends.get(nameOf(key)) ?? Infinity) <= Date.now();
  class Stops extends Error {
    constructor(readonly place: string) {
      super(place);
    }
  }
  const once = <T>(
    work: (tx: AsyncTransaction) => Promise<T>,
    looks: boolean,
  ): Promise<T> => {
    const look = (change: Change): void => {
      const place = looks ? about?.(change) : undefined;
      if (place !== undefined) throw new Stops(place);
    };
    const then: (() => void)[] = [];
    return backing
      .transaction((tx) =>
        work({
          ...tx,
          now: async () => Date.now(),
          put: async (key, value, revision) => {
            if (value !== null) look({ key, value });
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            look({ key });
            return tx.delete(key, revision);
          },
          claim: async (key, worker, ms) => {
            if (isOver(key)) await tx.cancel(key);
            const fence = await tx.claim(key, worker, ms);
            then.push(() => {
              ends.set(nameOf(key), Date.now() + ms);
              fences.set(nameOf(key), fence);
            });
            return fence;
          },
          heartbeat: async (fence, ms) => {
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.heartbeat(fence, ms);
            then.push(() => ends.set(nameOf(fence), Date.now() + ms));
          },
          assertFence: async (fence) => {
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.assertFence(fence);
          },
          cancel: async (key) => {
            await tx.cancel(key);
            then.push(() => {
              ends.delete(nameOf(key));
              fences.delete(nameOf(key));
            });
          },
        }),
      )
      .then((answer) => {
        for (const each of then) each();
        return answer;
      });
  };
  const store: AsyncCeremonyStore = {
    close: () => backing.close(),
    transaction: async (work) => {
      await comesTo("transaction");
      try {
        return await once(work, true);
      } catch (error) {
        if (!(error instanceof Stops)) throw error;
        await comesTo(error.place);
        return once(work, false);
      }
    },
  };
  /** Renews every lease there is, as the processes of its callers do that live. */
  const renew = async (): Promise<void> => {
    for (const fence of fences.values()) {
      await once((tx) => tx.heartbeat(fence, LEASE_MS), false);
    }
  };
  return { store, renew, close: () => backing.close() };
}

/** Longer than a lease, and shorter than an access token is good for. */
export const LEASE_IS_OVER = LEASE_MS + 1_000;

type Say = (form: URLSearchParams) => Response | Promise<Response>;
export const ISSUER = "https://id.example";
export const HOUR = 61 * 60_000;

/**
 * An authorization server (RFC 6749, 8414 and 8628) that replaces a refresh token
 * whenever it is used. With `again` it answers an approval with the one there is.
 */
export class Issuer {
  /** The refresh tokens it has given, in order. */
  readonly given: string[] = [];
  /** The access tokens it has given, in order. */
  readonly access: string[] = [];
  /** The refresh tokens it takes. */
  readonly live = new Set<string>();
  /** The refresh tokens it had taken before, each time one came again. */
  readonly reused: string[] = [];
  /** Every request to the token endpoint, by its grant. */
  readonly asked: string[] = [];
  /** Answers given once in place of its own. */
  readonly instead: Say[] = [];
  /** When its access tokens end, in seconds. */
  expiresIn = 3600;
  readonly codes = new Map<
    string,
    { said: "pending" | "approved" | "expired"; every: number; from: number }
  >();
  /** Polls that came too soon, or while another one was out. */
  readonly early: string[] = [];
  private serial = 0;

  constructor(readonly again = false) {}

  private tokens(refresh: string | undefined): Response {
    const access = `access-${(this.serial += 1)}`;
    this.access.push(access);
    return Response.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: this.expiresIn,
      scope: "items",
      ...(refresh === undefined ? {} : { refresh_token: refresh }),
    });
  }
  private fresh(): string {
    const token = `refresh-${(this.serial += 1)}`;
    this.given.push(token);
    this.live.add(token);
    return token;
  }
  /** Its own answer. */
  readonly own: Say = (form) => {
    const refresh = form.get("refresh_token");
    if (refresh !== null) {
      if (!this.live.delete(refresh)) {
        this.reused.push(refresh);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return this.tokens(this.fresh());
    }
    const device = form.get("device_code");
    if (device !== null) return this.poll(device);
    if (form.get("grant_type") === "client_credentials") {
      return this.tokens(undefined);
    }
    const [there] = this.live;
    return this.tokens(this.again && there ? there : this.fresh());
  };
  private poll(device: string): Response {
    const code = this.codes.get(device);
    assert.ok(code, "a code nobody gave");
    if (Date.now() < code.from) this.early.push("too soon");
    code.from = Date.now() + code.every;
    const { said } = code;
    if (said !== "approved") {
      const error =
        said === "pending" ? "authorization_pending" : "expired_token";
      return Response.json({ error }, { status: 400 });
    }
    code.said = "expired";
    return this.tokens(this.fresh());
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input as string, init as RequestInit);
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        device_authorization_endpoint: `${ISSUER}/device`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: [
          "authorization_code",
          "refresh_token",
          "client_credentials",
          "urn:ietf:params:oauth:grant-type:device_code",
        ],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    const form = new URLSearchParams(await request.text());
    if (pathname === "/device") {
      const device = `device-${(this.serial += 1)}`;
      const every = 5_000;
      this.codes.set(device, {
        said: "pending",
        every,
        from: Date.now() + every,
      });
      return Response.json({
        device_code: device,
        user_code: `CODE-${this.serial}`,
        verification_uri: `${ISSUER}/enter`,
        expires_in: 1800,
        interval: every / 1000,
      });
    }
    assert.equal(pathname, "/token");
    await comesTo("asks");
    this.asked.push(form.get("grant_type") ?? "");
    const response = await (this.instead.shift() ?? this.own)(form);
    await comesTo("answered");
    return response;
  };

  /** What a host says of it, under any name. */
  readonly host: KernelOAuthHost = {
    provider: async () => ({
      configurationVersion: "v1",
      policy: issuerPolicy({
        issuer: ISSUER,
        registration: {
          allowed: ["pre-registered"],
          clientIdConfiguration: "ID",
          clientSecretConfiguration: "SECRET",
        },
      }),
      scopes: ["items"],
      configuration: {
        read: async (key) => (key === "ID" ? "client" : "canarySecret"),
        present: async (keys) => new Set(keys),
        revision: async () => "v1",
      },
    }),
    fetch: this.fetch,
  };
}

/**
 * What may go wrong with the first of two requests: it dies after the other one was
 * made (`leaves`), or before that and its lease is over by then, or it is held up for as
 * long and goes on after it. With `lags` its lease is over only after the other one was
 * made, which has found it at work.
 */
export type Fault = "none" | "leaves" | "dies" | "stalls" | "lags";
/** What the models call it. */
const NAMES = {
  none: "none",
  leaves: "dies",
  dies: "dies",
  stalls: "stalls",
  lags: "stalls",
};

/** Two requests that are about to meet, in a world of their own. */
export interface Meeting {
  /** The first one, and the second. */
  readonly requests: readonly [Request, Request];
  later(ms: number): void;
  /** What is left in the store and at the provider, as the model has it. */
  end(): Promise<string>;
  close(): Promise<void>;
}
type Request = () => Promise<Response | undefined>;

/** Every value in the vaults of the store, as it was put there. */
export const vaultsOf = async (
  store: AsyncCeremonyStore,
): Promise<readonly unknown[]> =>
  (
    await store.transaction((tx) =>
      tx.list<{ value: unknown }>(TENANT, "kernel-vault", 1000),
    )
  ).map(({ value }) => value.value);

/**
 * Every end two requests come to, after what went wrong on the way there, where the first
 * is stopped after each of its turns, something goes wrong with it there or nothing does,
 * and the second is made there.
 * With `both`, the second is stopped after each of its turns too, for as long as the
 * first one needs to end.
 */
export async function meetings(
  open: () => Promise<Meeting>,
  faults: readonly Fault[],
  both = false,
): Promise<ReadonlyMap<string, string>> {
  const ends = new Map<string, string>();
  for (const fault of faults) {
    for (let first = 0, goesOn = true; goesOn; first += 1) {
      for (let second = 0, isMore = true; isMore; second += 1) {
        const meeting = await open();
        const [a, b] = meeting.requests;
        const one = await Caller.of(a);
        goesOn = await one.steps(first);
        if (goesOn && (fault === "dies" || fault === "stalls"))
          meeting.later(LEASE_IS_OVER);
        const other = await Caller.of(b);
        isMore = both && (await other.steps(second));
        if (isMore) await one.finish(true);
        await other.finish();
        if (goesOn && fault === "lags") meeting.later(LEASE_IS_OVER);
        if (fault !== "leaves" && fault !== "dies") await one.finish();
        // One that has ended has not come to harm.
        const end = `${goesOn ? NAMES[fault] : "none"}: ${await meeting.end()}`;
        if (!ends.has(end)) ends.set(end, `${fault} ${first} ${second}`);
        await meeting.close();
      }
    }
  }
  return ends;
}

/** What the first of two requests does while the second one is stopped. */
type Meanwhile = (
  first: Request,
  meeting: Meeting,
) => Promise<{
  readonly fault: Fault;
  /** Has it go on, once the second one has come to its stop. */
  go(): Promise<void>;
  /** What it does once the second one is over. */
  after?(): Promise<void>;
}>;

/**
 * The ends where the second request is stopped after each of its turns, and the first
 * goes on there. With `from`, the second one is at this place before the first one comes.
 */
export async function meetingsBehind(
  open: () => Promise<Meeting>,
  meanwhile: Meanwhile,
  from?: string,
): Promise<ReadonlyMap<string, string>> {
  const ends = new Map<string, string>();
  for (let turns = 0, isMore = true; isMore; turns += 1) {
    const meeting = await open();
    const [a, b] = meeting.requests;
    const ahead = from === undefined ? undefined : await Caller.of(b);
    if (from !== undefined) await ahead?.until(from);
    const { fault, go, after } = await meanwhile(a, meeting);
    const other = ahead ?? (await Caller.of(b));
    isMore = await other.steps(turns);
    await go();
    await other.finish();
    await after?.();
    const end = `${NAMES[fault]}: ${await meeting.end()}`;
    if (!ends.has(end)) ends.set(end, `behind ${turns} ${fault}`);
    await meeting.close();
  }
  return ends;
}

/** The first is made there, and dies once it is about to do this, or has done it. */
export const diesAt =
  (place: string, isDone = false): Meanwhile =>
  async (first) => ({
    fault: "leaves",
    go: async () => {
      const one = await Caller.of(first);
      const isThere = () => one.over || one.waits || one.place === place;
      await one.until(isThere);
      if (isDone && one.place === place && !one.over) await one.step();
    },
  });

/**
 * The first one was held up there for longer than its lease, and goes on to its end. With
 * `isDone` it has done what it was about to do.
 */
export const heldUpAt =
  (place: string, isDone = false): Meanwhile =>
  async (first, { later }) => {
    const one = await Caller.of(first);
    await one.until(place);
    if (isDone) await one.step();
    later(LEASE_IS_OVER);
    return { fault: "stalls", go: async () => void (await one.finish()) };
  };

/**
 * The first one came to `place` before the second one goes on, and goes on until it has
 * done what comes at `next`. It dies there, or goes on once the second one is over: at
 * once (`none`), or after it was held up for longer than its lease.
 */
export const goesFrom =
  (
    place: string,
    next: string,
    fault: "none" | "leaves" | "stalls",
  ): Meanwhile =>
  async (first, { later }) => {
    const one = await Caller.of(first);
    await one.until(place);
    const go = async () => {
      await one.until(next);
      await one.step();
    };
    const after = async () => {
      if (fault === "leaves") return;
      if (fault === "stalls") later(LEASE_IS_OVER);
      await one.finish();
    };
    return { fault, go, after };
  };

/** The first one is made there, and goes on to its end. */
export const goesOn: Meanwhile = async (first) => ({
  fault: "none",
  go: async () => void (await (await Caller.of(first)).finish()),
});

/** The ends where the second request is over before the first one, which dies, comes. */
export async function meetingsAfter(
  open: () => Promise<Meeting>,
): Promise<ReadonlyMap<string, string>> {
  const ends = new Map<string, string>();
  for (let turns = 0, goesOn = true; goesOn; turns += 1) {
    const meeting = await open();
    const [a, b] = meeting.requests;
    await (await Caller.of(b)).finish();
    goesOn = await (await Caller.of(a)).steps(turns);
    const end = `${goesOn ? "dies" : "none"}: ${await meeting.end()}`;
    if (!ends.has(end)) ends.set(end, `after ${turns}`);
    await meeting.close();
  }
  return ends;
}

/** The same ends on both sides, with the turns that come to one of the code's. */
export function assertSame(
  model: ReadonlySet<string>,
  code: ReadonlyMap<string, string>,
): void {
  const beyond = [...code].filter(([end]) => !model.has(end));
  assert.deepEqual(beyond, [], "ends that the model has not");
  const unseen = [...model].filter((end) => !code.has(end));
  assert.deepEqual(unseen, [], "ends that the code never comes to");
}

/** The provider does what it is asked for, and its reply never arrives. */
export const lostReply =
  ({ own }: Issuer): Say =>
  async (form) => {
    await own(form);
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
  };

export const stateOf = async (
  response: Response | undefined,
): Promise<State> => {
  const text = (await response?.text()) ?? "";
  assert.equal(response?.status, 200, text);
  return JSON.parse(text) as State;
};

/** The value of this name in a vault of `storeVault`, as nobody but a test may ask. */
export const vaultId = (vault: string, name: string): string =>
  createHash("sha256")
    .update(JSON.stringify([vault, name]))
    .digest("hex");

/** Closes what `open` of tests/kernel-bind has opened, before the test ends. */
export function closing() {
  const all: (() => unknown)[] = [];
  const t = { after: (close: () => unknown) => void all.push(close) };
  return {
    t: t as unknown as TestContext,
    close: async () => {
      for (const each of all.reverse()) await each();
    },
  };
}

/** Every end that TLC prints for this config, without what comes twice. */
export async function endsOf(
  spec: string,
  config: string,
): Promise<ReadonlySet<string>> {
  const run = spawn(
    fileURLToPath(new URL("../tlc.sh", import.meta.url)),
    ["kernel-tokens", spec, config],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  for (const stream of [run.stdout, run.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => (said += text));
  }
  const code = await new Promise((resolve) => run.on("close", resolve));
  assert.equal(code, 0, said.slice(-3000));
  const ends = new Set(
    [...said.matchAll(/<<"end", "(.*)">>/g)].map(([, end]) => end as string),
  );
  assert.ok(ends.size > 0, "TLC printed no end");
  return ends;
}
