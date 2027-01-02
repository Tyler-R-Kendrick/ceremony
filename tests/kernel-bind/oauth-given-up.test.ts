/**
 * What a caller of a refresh may still do after it was given up on. Its run is
 * free then, so another run of the person goes on beside it.
 *
 * The provider is the double of `oauth-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type {
  AsyncCeremonyStore,
  RecordKey,
} from "../../src/server/persistence/index.js";
import { MINUTE } from "./host.js";
import {
  connect,
  held,
  openOAuth,
  provider,
  type OAuthHost,
  type Provider,
} from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;

/** Has a write wait outside its transaction, which is then made again. */
type Before = (key: RecordKey, value: unknown) => Promise<void> | undefined;

function slowed(store: AsyncCeremonyStore, before: Before): AsyncCeremonyStore {
  return {
    close: () => store.close(),
    transaction: async (work) => {
      for (;;) {
        let waits: Promise<void> | undefined;
        try {
          return await store.transaction((tx) =>
            work({
              ...tx,
              put: async (key, value, revision) => {
                waits = before(key, value);
                if (waits !== undefined) throw new Error("It has to wait");
                return tx.put(key, value, revision);
              },
            }),
          );
        } catch (error) {
          if (waits === undefined) throw error;
          await waits;
        }
      }
    },
  };
}

const giveUp = (host: OAuthHost): Promise<void> =>
  givenUpOn({ ...host, as: host.githubAs });

/** The refresh tokens the host has sent, in order. */
const sent = (crm: Provider) =>
  crm
    .grants("refresh_token")
    .map(({ parameters }) => parameters["refresh_token"]);

/** A host whose person has an access token that has ended. */
async function expired(t: TestContext, crm: Provider, before?: Before) {
  const kept = openOAuth(t, [crm]);
  const host = openOAuth(t, [crm], {
    store: before ? slowed(kept.store, before) : kept.store,
  });
  // Each has a clock of its own: the store's is the first one's.
  const later = (ms: number): void => {
    kept.later(ms);
    host.later(ms);
  };
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  later(61 * MINUTE);
  return {
    host: { ...host, later },
    browser,
    other: host.as({ sessionId: "another-session" }),
  };
}

test("a caller that is given up on before it sends the refresh token does not send it after another has", async (t) => {
  const crm = await provider(t);
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let armed = false;
  const { host, browser, other } = await expired(t, crm, ({ kind }, stored) => {
    // Of what is kept in a vault only this mark is a text and no secret.
    const { value } = (stored ?? {}) as { readonly value?: unknown };
    if (
      !armed ||
      kind !== "kernel-vault" ||
      typeof value !== "string" ||
      crm.secrets.has(value)
    ) {
      return undefined;
    }
    armed = false;
    arrived.resolve();
    return released.promise;
  });
  armed = true;
  const first = browser.begin();
  await arrived.promise;
  assert.equal(crm.grants("refresh_token").length, 0);
  await giveUp(host);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
  released.resolve();
  await Promise.allSettled([first]);
  assert.equal(crm.grants("refresh_token").length, 1);
  assert.equal(await connect(host, browser, crm), 0);
});

test("the tokens a caller gets after it was given up on are kept for the person", async (t) => {
  const crm = await provider(t);
  const { host, browser, other } = await expired(t, crm);
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const first = browser.begin();
  await out.waiting;
  await giveUp(host);
  out.release();
  await Promise.allSettled([first]);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(sent(crm).length, 1);
});

test("the tokens a caller gets late do not replace what the person has approved since", async (t) => {
  const crm = await provider(t);
  const { host, browser, other } = await expired(t, crm);
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const first = browser.begin();
  await out.waiting;
  await giveUp(host);

  let approved: unknown;
  crm.instead.push({
    path: TOKEN,
    say: async (request) => {
      const response = await crm.own(request);
      const body = (await response.clone().json()) as {
        readonly refresh_token?: unknown;
      };
      approved = body.refresh_token;
      return response;
    },
  });
  assert.equal(await connect(host, other, crm), 1);
  assert.equal(typeof approved, "string");
  out.release();
  await Promise.allSettled([first]);

  host.later(61 * MINUTE);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(sent(crm).length, 2);
  assert.equal(sent(crm)[1], approved);
});
