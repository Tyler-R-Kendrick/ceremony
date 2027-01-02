/**
 * What a caller stages that has lost its run does not stay: finding 3 of
 * verification/kernel-tokens/README.md.
 *
 * A person has entered a secret. The caller that has it is held up before each of the
 * transactions there are from then on, for longer than its lease. Others do what there
 * is to do, and it goes on. Then it dies with what it has staged, or lives and finds
 * that the run is not its own any more. Once every wake-up has come nothing in the
 * store has the secret, but for what the provider took and the person keeps.
 *
 * That is an API key. A name and a password have the same routes.
 *
 * The provider is the double of `credential-host.ts`. None of its answers was recorded
 * from a provider, and every credential is made up.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  Api,
  connect,
  openCredential,
  says,
  secretOf,
  type CredentialBrowser,
  type CredentialHost,
} from "./credential-host.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import type { State } from "./host.js";
import { givenUpOn } from "./person.js";

const LEASE_IS_OVER = LEASE_MS + 1_000;
const flow = "api-key";
const good = secretOf(flow);

/** The callers that may stage an answer. One is on the list before it stages any. */
const isList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** What a caller keeps in the vault until the journal says how a step ended. */
const isStage = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "outcome" in value &&
  "values" in value;

/** A store that a caller can be lost to right after it has staged something. */
function losing(store: AsyncCeremonyStore) {
  let armed = false;
  let dead = false;
  return {
    store: {
      close: async () => undefined,
      transaction: async (work) => {
        if (dead) throw new Error("the caller is dead");
        let staged = false;
        const answer = await store.transaction((tx) => {
          staged = false;
          return work({
            ...tx,
            put: async (key, value, revision) => {
              const done = await tx.put(key, value, revision);
              staged ||=
                key.kind === "kernel-vault" &&
                isStage((value as { readonly value?: unknown } | null)?.value);
              return done;
            },
          });
        });
        dead = armed && staged;
        return answer;
      },
    } satisfies AsyncCeremonyStore,
    /** Nobody else is at the store while `caller` goes on, or dies once it stages. */
    during: async (caller: () => Promise<unknown>): Promise<void> => {
      armed = true;
      await Promise.allSettled([caller()]);
      armed = false;
      dead = false;
    },
  };
}

/** Every wake-up that is left comes. */
async function wakes(host: CredentialHost): Promise<void> {
  for (let more = 0; more < 4; more += 1) {
    host.later(LEASE_IS_OVER);
    await givenUpOn(host);
    await host.pass();
  }
}

/** What there is to do while the caller is held up. */
type Meanwhile = (
  host: CredentialHost,
  browser: CredentialBrowser,
  begun: State,
) => Promise<unknown>;

const cases: readonly (readonly [string, boolean, Meanwhile])[] = [
  [
    "whose run nobody may go on with",
    false,
    async (host) => {
      await host.pass();
      host.configure("v2");
    },
  ],
  [
    "whose run another caller has ended",
    false,
    (_host, browser, begun) =>
      browser.send(begun, { action: "submit", fields: good }),
  ],
  [
    "whose run was woken, and the provider takes the secret",
    true,
    (host) => host.pass(),
  ],
];

for (const [name, opens] of stores) {
  /** A person who has entered a secret, and whose caller stops there. */
  const entering = async (t: TestContext, number: number, isTaken: boolean) => {
    const api = new Api(flow);
    if (isTaken) api.knows(good);
    else api.instead.push(...Array.from({ length: 9 }, () => says(403)));
    const { store, during } = losing(await opens(t));
    const callers = heldUpIn(store, isList);
    const host = openCredential(t, flow, [api], { store: callers.store });
    const browser = host.as();
    const begun = await browser.begin();
    const late = await callers.begin(
      () => browser.send(begun, { action: "submit", fields: good }),
      (since) => since === number,
    );
    /** Nothing has the secret, but for what the person keeps. How many those are. */
    const keeps = async (): Promise<number> => {
      const left = await host.secretsIn();
      assert.ok(left.length <= (isTaken ? 1 : 0), `it is left: ${left}`);
      if (isTaken) {
        const another = host.as({ sessionId: "another-session" });
        assert.equal(
          await connect(host, another, good),
          1 - left.length,
          "what is left is not what the person keeps",
        );
      }
      return left.length;
    };
    return { host, browser, begun, late, during, keeps };
  };

  for (const [whose, isTaken, meanwhile] of cases) {
    for (const dies of [true, false]) {
      test(`${name}: a late caller ${whose} leaves no secret, and ${dies ? "dies once it has staged one" : "lives"}`, (t) =>
        atEachStop(t, async (inner, number) => {
          const { host, browser, begun, late, during, keeps } = await entering(
            inner,
            number,
            isTaken,
          );
          if (!late.stopped) return false;
          host.later(LEASE_IS_OVER);
          await givenUpOn(host);
          await meanwhile(host, browser, begun);
          if (dies) await during(late.goesOn);
          else await Promise.allSettled([late.goesOn()]);
          await wakes(host);
          await keeps();
          return true;
        }));
    }
  }

  for (const isTaken of [true, false]) {
    test(`${name}: a caller that is held up for a moment ends its run, where the provider ${isTaken ? "takes the secret" : "does not allow it"}`, (t) =>
      atEachStop(t, async (inner, number) => {
        const { host, late, keeps } = await entering(inner, number, isTaken);
        host.later(1_000);
        const answer = (await (await late.goesOn()).json()) as State;
        assert.equal(answer.status, isTaken ? "success" : "failed");
        assert.equal(await keeps(), isTaken ? 1 : 0);
        return late.stopped;
      }));
  }
}
