/**
 * What a caller that was given up on does when it goes on after others have gone
 * further than it knows. It is stopped before each of its transactions in turn, from
 * a few before it asks the provider for tokens until its last one.
 *
 * The provider is the double of `oauth-host.ts`, which checks at the end of every
 * test that no code and no refresh token was sent again. None of its answers was
 * recorded from a provider.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { asked, MINUTE } from "./host.js";
import {
  connect,
  lostReply,
  openOAuth,
  provider,
  type OAuthHost,
  type Provider,
} from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;

interface Stopped {
  readonly stopped: boolean;
  /** How many transactions the caller has made. */
  count(): number;
  /** How many of them were made before it first asked for tokens. */
  asked(): number;
}

/** One caller, who is stopped before its transaction of this number. */
function stopped(store: AsyncCeremonyStore, crm: Provider, number: number) {
  const caller = new AsyncLocalStorage<true>();
  const arrived = Promise.withResolvers<boolean>();
  const released = Promise.withResolvers<void>();
  let count = 0;
  let asked = 0;
  let tokens = 0;
  const requests = () => crm.server.tokenRequests.length;
  return {
    store: {
      close: () => store.close(),
      transaction: async (work) => {
        if (caller.getStore()) {
          if (requests() === tokens) asked = count + 1;
          count += 1;
          if (count === number) {
            arrived.resolve(true);
            await released.promise;
          }
        }
        return store.transaction(work);
      },
    } satisfies AsyncCeremonyStore,
    /** Answers when the caller is stopped, or over without. */
    begin: async (work: () => Promise<unknown>) => {
      tokens = requests();
      const over = caller.run(true, work).then(
        () => arrived.resolve(false),
        () => arrived.resolve(false),
      );
      return {
        stopped: await arrived.promise,
        over,
        count: () => count,
        asked: () => asked,
      };
    },
    release: () => released.resolve(),
  };
}

/** A host with a store whose first caller is stopped, and both of its clocks. */
function late(t: TestContext, crm: Provider, number: number) {
  const kept = openOAuth(t, [crm]);
  const stop = stopped(kept.store, crm, number);
  const own = openOAuth(t, [crm], { store: stop.store });
  const host: OAuthHost = {
    ...own,
    later: (ms) => {
      kept.later(ms);
      own.later(ms);
    },
  };
  return {
    host,
    stop,
    giveUp: () => givenUpOn({ ...host, as: host.githubAs }),
  };
}

/** Values the host has sent under this name. No two may be the same. */
const sent = (
  crm: Provider,
  grant: Parameters<Provider["grants"]>[0],
  name: string,
) => crm.grants(grant).map(({ parameters }) => parameters[name]);

/** Transactions before the request that a caller is stopped at. */
const BEFORE = 20;

/**
 * Has `each` tried with every transaction the caller is to be stopped at. Which
 * those are is seen first, with a caller that is not stopped.
 */
async function everywhere(
  t: TestContext,
  each: (t: TestContext, number: number) => Promise<Stopped>,
): Promise<void> {
  const whole = await each(t, 0);
  assert.equal(whole.stopped, false);
  const [asked, all] = [whole.asked(), whole.count()];
  assert.ok(asked > BEFORE && all > asked, `${asked} of ${all}`);
  for (let number = asked - BEFORE + 1; number <= all; number += 1) {
    await t.test(`before transaction ${number} of ${all}`, async (inner) => {
      assert.equal((await each(inner, number)).stopped, true);
    });
  }
}

for (const [what, spent] of [
  ["others have refreshed twice", false],
  ["others have refreshed twice and then lost a reply", true],
] as const) {
  test(`a caller given up on in a refresh sends no refresh token again, after ${what}`, async (t) => {
    await everywhere(t, async (inner, number) => {
      const crm = await provider(inner);
      const { host, stop, giveUp } = late(inner, crm, number);
      const other = host.as({ sessionId: "another-session" });
      const first = host.as();
      assert.equal(await connect(host, first, crm), 1);
      host.later(61 * MINUTE);

      const caller = await stop.begin(() => first.begin());
      if (caller.stopped) {
        await giveUp();
        for (let times = 0; times < 2; times += 1) {
          await connect(host, other, crm);
          host.later(61 * MINUTE);
        }
        if (spent) {
          crm.instead.push({ path: TOKEN, say: lostReply(crm) });
          // The last refresh token is dropped, and there is no other.
          asked(await other.begin(), "authorize");
        }
        stop.release();
      }
      await caller.over;

      // One that has asked for nothing yet uses whatever is there now.
      const third = host.as({ sessionId: "a-third-session" });
      for (const each of [third, other, first]) {
        await connect(host, each, crm);
        host.later(61 * MINUTE);
      }
      const values = sent(crm, "refresh_token", "refresh_token");
      assert.equal(new Set(values).size, values.length);
      return caller;
    });
  });
}

test("a caller given up on in the trade of a code sends no code again, after another was traded", async (t) => {
  await everywhere(t, async (inner, number) => {
    const crm = await provider(inner);
    const { host, stop, giveUp } = late(inner, crm, number);
    const browser = host.as();
    const { runId } = await browser.begin();
    const back = await crm.approve(await browser.goTo(runId));

    const caller = await stop.begin(() => browser.get(back));
    if (caller.stopped) {
      await giveUp();
      // The code of this return is traded, and then that of another.
      await browser.get(back);
      await connect(host, browser, crm);
      host.later(61 * MINUTE);
      crm.instead.push({ path: TOKEN, say: lostReply(crm) });
      assert.equal(await connect(host, browser, crm), 1);
      stop.release();
    }
    await caller.over;

    await connect(host, browser, crm);
    const values = sent(crm, "authorization_code", "code");
    assert.equal(new Set(values).size, values.length);
    return caller;
  });
});
