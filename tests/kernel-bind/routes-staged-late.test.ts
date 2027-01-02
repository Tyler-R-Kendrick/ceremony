/**
 * What a caller stages that has lost its run does not stay, on the routes of an OAuth
 * provider and of GitHub: finding 3 of verification/kernel-tokens/README.md. The routes
 * of a credential have the same in credential-staged-late.test.ts.
 *
 * A person comes back from the provider. The caller that has their return is held up
 * before each of its transactions, for longer than its lease. Their return comes again,
 * and the run comes to its end. Then the first caller goes on, and would die with what it
 * stages. Once every wake-up has come there is no stage in any vault: it would have the
 * tokens of the person, or the private key of their app.
 *
 * What is looked at is whether the routes ask for the lease as they stage. How each store
 * answers that is in tests/kernel-store/staged-late.test.ts, so one store is enough here.
 *
 * The providers are the doubles of `oauth-host.ts` and `host.ts`. None of their answers
 * was recorded from a provider, and every credential is made up.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { dyingIn, stagedIn } from "./dying.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { asked, type Host, open } from "./host.js";
import { connect, openOAuth, provider } from "./oauth-host.js";
import { finish, givenUpOn } from "./person.js";

const LEASE_IS_OVER = LEASE_MS + 1_000;

/** A person who is on their way back to the host. */
interface Returning {
  readonly host: Pick<Host, "store" | "later" | "pass">;
  /** Their return comes to the host. */
  comes(): Promise<Response>;
  /** They have the connection, whatever that takes yet. */
  connects(): Promise<void>;
}

const families: readonly (readonly [
  string,
  (t: TestContext, store: AsyncCeremonyStore) => Promise<Returning>,
])[] = [
  [
    "OAuth",
    async (t, store) => {
      const crm = await provider(t);
      const host = openOAuth(t, [crm], { store });
      const browser = host.as();
      const begun = await browser.begin();
      asked(begun, "authorize");
      const back = await crm.approve(await browser.goTo(begun.runId));
      return {
        host,
        comes: () => browser.get(back),
        connects: async () => {
          await connect(host, browser, crm);
        },
      };
    },
  ],
  [
    "GitHub",
    async (t, store) => {
      const host = open(t, { store });
      const browser = host.as();
      const begun = await browser.begin();
      asked(begun, "registerApp");
      const back = host.github.create(await browser.page(begun.runId));
      return {
        host,
        comes: () => browser.get(back),
        connects: () => finish(host, browser),
      };
    },
  ],
];

/** Every wake-up that is left comes. */
async function wakes(host: Returning["host"]): Promise<void> {
  for (let more = 0; more < 4; more += 1) {
    host.later(LEASE_IS_OVER);
    await givenUpOn(host);
    await host.pass();
  }
}

for (const [name, opens] of stores.filter(([name]) => name === "SQLite")) {
  for (const [family, returning] of families) {
    test(`${name}, ${family}: a late caller whose run is over leaves no stage, and dies once it has staged one`, (t) =>
      atEachStop(t, async (inner, number) => {
        const dying = dyingIn(await opens(inner));
        const callers = heldUpIn(dying.store, () => false);
        const person = await returning(inner, callers.store);
        const { host } = person;
        const caller = dying.caller();
        const late = await callers.begin(
          () => caller.makes(person.comes),
          (since) => since === number,
          "start",
        );
        if (!late.stopped) return false;
        host.later(LEASE_IS_OVER);
        await givenUpOn(host);
        await person.comes();
        await person.connects();
        caller.diesOnceItStages();
        await Promise.allSettled([late.goesOn()]);
        await wakes(host);
        assert.deepEqual(await stagedIn(host.store), []);
        return true;
      }));
  }
}
