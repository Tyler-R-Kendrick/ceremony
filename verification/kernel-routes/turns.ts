/**
 * Requests that go on one at a time, as a test says. A request stops before every
 * store transaction, every question to the host and every call to GitHub, and goes
 * on when it is told to. So a schedule is a list of turns, and is the same on
 * every machine.
 *
 * Time is part of the schedule too. A request that finds a run or a trade busy
 * asks again a moment later, for five seconds (`PATIENCE_MS` in runs.ts). Here
 * that moment is one more stop, and the test says when the five seconds are over.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";
import timers from "node:timers/promises";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import type { GitHubRuntimeOptions } from "../../src/server/github-runtime.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  ACCOUNT,
  alice,
  type GitHub,
  type Host,
  open,
} from "../../tests/kernel-bind/host.js";

/** `AGAIN_MS` in runs.ts. Nothing else in these tests waits for that long. */
const AGAIN_MS = 50;
/** More than `PATIENCE_MS`, and far less than a lease. */
const PATIENCE_IS_OVER = 10_000;

const turn = new AsyncLocalStorage<Caller>();

const later = timers.setTimeout;
timers.setTimeout = (async (ms, value, options) => {
  const caller = turn.getStore();
  if (caller === undefined || ms !== AGAIN_MS) {
    return later(ms, value, options);
  }
  await caller.stop("a moment", true);
  return value;
}) as typeof later;
syncBuiltinESMExports();
const now = performance.now.bind(performance);
performance.now = () => turn.getStore()?.clock ?? now();

/** One request that is under way. */
export class Caller {
  /** Its own clock, which moves only when its patience ends. */
  clock = 0;
  /** What it is about to do. */
  place = "";
  /** Whether it has found something busy, and is about to ask again. */
  waits = false;
  /** Whether it ever has. */
  waited = false;
  over = false;
  /** How often it was told to go on. */
  turns = 0;
  answer: Response | undefined;
  private failure: { readonly error: unknown } | undefined;
  private go = (): void => {};
  private came = Promise.withResolvers<void>();

  private constructor() {}

  /** The request, at its first stop. */
  static async of(
    request: () => Promise<Response | undefined>,
  ): Promise<Caller> {
    const caller = new Caller();
    turn
      .run(caller, request)
      .then(
        (answer) => (caller.answer = answer),
        (error: unknown) => (caller.failure = { error }),
      )
      .finally(() => {
        caller.over = true;
        caller.waits = false;
        caller.came.resolve();
      });
    await caller.came.promise;
    if (caller.failure !== undefined) throw caller.failure.error;
    return caller;
  }

  stop(place: string, waits = false): Promise<void> {
    assert.ok(!this.over, `${place}: after the answer`);
    this.place = place;
    this.waits = waits;
    this.waited ||= waits;
    return new Promise((resolve) => {
      this.go = resolve;
      this.came.resolve();
    });
  }

  /** Has it go on to its next stop, or to its end. */
  async step(): Promise<void> {
    assert.ok(!this.over, "the request is over");
    this.came = Promise.withResolvers();
    this.turns += 1;
    this.go();
    await this.came.promise;
    if (this.failure !== undefined) throw this.failure.error;
  }

  /** Has it go on `turns` times. Answers whether it is still under way then. */
  async steps(turns: number): Promise<boolean> {
    for (let left = turns; left > 0 && !this.over; left -= 1) {
      if (this.waits) this.losesPatience();
      await this.step();
    }
    return !this.over;
  }

  /** Has it go on until it is about to do this. */
  async until(place: string | ((caller: Caller) => boolean)): Promise<void> {
    const there =
      typeof place === "string" ? () => this.place === place : place;
    while (!there(this)) {
      assert.ok(!this.over, `it never comes to ${place}`);
      await this.step();
    }
  }

  /** Its five seconds are over for what it waits for now. */
  losesPatience(): void {
    this.clock += PATIENCE_IS_OVER;
  }

  /**
   * Has it go on to its end. What it finds busy it tries once more, and gives up on.
   * With `waits` it is left where it is there, for somebody else to go on.
   */
  async finish(waits = false): Promise<Response | undefined> {
    while (!this.over) {
      if (this.waits) {
        if (waits) return undefined;
        this.losesPatience();
      }
      await this.step();
    }
    return this.answer;
  }
}

/** The caller stops here, if it is one. Anybody else goes on. */
export const comesTo = async (place: string): Promise<void> => {
  await turn.getStore()?.stop(place);
};

/** What the host answers, which a test may change between any two questions. */
export interface HostSays {
  configurationVersion: string;
  allows: boolean;
}

/**
 * The option of `createGitHubRuntime` with which a host gives both answers at one
 * moment: the configuration it has, with an `app` as in `configuration` where it has
 * one, and whether its policy allows this run. A host
 * that has it is asked nothing else before a run is gone on with. `configuration`
 * and `authorize` alone are two questions, and the host may move between them.
 */
export interface AnswersAtOnce {
  admission(...asked: Parameters<GitHubRuntimeOptions["authorize"]>): Promise<{
    readonly configurationVersion: string;
    readonly allowed: boolean;
  }>;
}

export interface TurnsOptions {
  /** Left out, one of SQLite of its own. */
  readonly store?: AsyncCeremonyStore;
  /** Whether the host has `admission` too. */
  readonly atOnce?: boolean;
}

export interface Turns {
  readonly host: Host;
  readonly says: HostSays;
  /** One test opens hundreds of these, and closes each before the next. */
  close(): Promise<void>;
}

/** `open` of tests/kernel-bind, with stops for every caller. */
export function openInTurns(
  github: GitHub,
  { store: given, atOnce = false }: TurnsOptions = {},
): Turns {
  const closing: (() => Promise<void>)[] = [];
  const t = { after: (close: () => Promise<void>) => closing.push(close) };
  const says: HostSays = { configurationVersion: "v1", allows: true };
  const both: AnswersAtOnce = {
    admission: async () => {
      await comesTo("admission");
      return {
        configurationVersion: says.configurationVersion,
        allowed: says.allows,
      };
    },
  };
  const host = open(
    t as unknown as TestContext,
    {
      ...(given ? { store: given } : {}),
      ...(atOnce ? both : {}),
      configuration: async () => {
        await comesTo("configuration");
        return { configurationVersion: says.configurationVersion };
      },
      authorize: async () => {
        await comesTo("policy");
        return says.allows;
      },
      github: {
        fetch: async (input, init) => {
          const { url } = input instanceof Request ? input : { url: input };
          await comesTo(new URL(url).pathname);
          return github.fetch(input, init);
        },
      },
    },
    github,
  );
  const store = host.store as { transaction: Host["store"]["transaction"] };
  const { transaction } = store;
  store.transaction = async (work) => {
    await comesTo("transaction");
    return transaction(work);
  };
  const close = async () => {
    for (const each of closing) await each();
  };
  return { host, says, close };
}

const text = JSON.stringify;
/** The record of the app that the person has under the first configuration. */
const personsApp = createHash("sha256")
  .update(
    text([
      text([githubAppAccess.id, alice.subjectId, "v1", ACCOUNT.toLowerCase()]),
      "app",
    ]),
  )
  .digest("hex");

type Put = Parameters<
  Parameters<Parameters<Host["store"]["transaction"]>[0]>[0]["put"]
>;
/** Has the store fail once, with `error`, as it is to put this. */
export function failsOnce(
  { store }: Host,
  isIt: (...put: Put) => boolean,
  error: Error,
): { readonly failed: boolean; stop(): void } {
  const of = store as { transaction: Host["store"]["transaction"] };
  const { transaction } = of;
  const fault = {
    failed: false,
    stop: () => {
      of.transaction = transaction;
    },
  };
  of.transaction = (work) =>
    transaction((tx) =>
      work({
        ...tx,
        put: async (...put) => {
          if (!fault.failed && isIt(...(put as unknown as Put))) {
            fault.failed = true;
            throw error;
          }
          return tx.put(...put);
        },
      }),
    );
  return fault;
}

/** Has the store fail once, as an app is kept. */
export const failsToKeep = (host: Host) =>
  failsOnce(
    host,
    (key, value) => key.id === personsApp && value !== null,
    new Error("the store is away"),
  );
