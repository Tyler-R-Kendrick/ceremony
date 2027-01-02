/**
 * A key that the provider took is not left in the vault of a run that nobody goes on
 * with, whichever callers die: finding 6 of verification/kernel-tokens/README.md.
 *
 * The caller that heard the provider take what a person has entered dies with that in
 * hand. Then nobody may go on with the run, and whoever gives it up finds what was
 * staged and dies too, before each of its transactions. The host
 * stays as it is by then, or allows the run again. Once every wake-up has come, what is
 * left of the key is what the person keeps of it, or nothing.
 *
 * The key is an API key. A name and a password have the same routes. The provider is the
 * double of `credential-host.ts`. None of its answers was recorded from a provider, and
 * every credential is made up.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  Api,
  CANARY,
  connect,
  openCredential,
  RUNS_OF,
  secretOf,
  type CredentialBrowser,
  type CredentialHost,
} from "./credential-host.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { TENANT, type State } from "./host.js";

const LEASE_IS_OVER = LEASE_MS + 1_000;
const flow = "api-key";
const good = secretOf(flow);

const has = (value: unknown): boolean =>
  JSON.stringify(value)?.includes(CANARY) ?? false;

/** What a caller stages once it has heard that the provider takes the key. */
const isAccepted = (value: unknown): boolean =>
  (value as { readonly outcome?: unknown } | null | undefined)?.outcome ===
    "accepted" && has(value);

/** The leases of the dead are over: of their runs, and of what they were to deliver. */
const leasesEnd = (host: CredentialHost): Promise<void> => {
  host.later(LEASE_IS_OVER);
  return host.store.transaction(async (tx) => {
    for (const kind of ["kernel-journal", "outbox"] as const) {
      for (const { id } of await tx.list(TENANT, kind, 1000)) {
        await tx.cancel({ tenant: TENANT, kind, id });
      }
    }
  });
};

/** Every wake-up that is left comes. */
async function wakes(host: CredentialHost): Promise<void> {
  for (let more = 0; more < 4; more += 1) {
    await leasesEnd(host);
    await host.pass();
  }
}

/** Who gives the run up, under the configuration that does not allow it any more. */
const givers: readonly (readonly [
  string,
  (host: CredentialHost, browser: CredentialBrowser) => Promise<unknown>,
])[] = [
  [
    "the person begins another one",
    (_host, browser) => browser.post(RUNS_OF[flow], { provider: "api" }),
  ],
  ["it is woken", (host) => host.pass()],
];

for (const [name, opens] of stores) {
  /** A run whose caller has died after the provider took the key, before it said so. */
  const taken = async (t: TestContext) => {
    const api = new Api(flow);
    api.knows(good);
    const callers = heldUpIn(await opens(t), isAccepted);
    const host = openCredential(t, flow, [api], { store: callers.store });
    const browser = host.as();
    const begun: State = await browser.begin();
    const first = await callers.begin(
      () => browser.send(begun, { action: "submit", fields: good }),
      () => true,
    );
    assert.ok(first.stopped, "the provider never took it");
    await first.dies();
    await leasesEnd(host);
    host.configure("v2");
    /** The key is where the person keeps it, or nowhere. */
    const assertGone = async (): Promise<void> => {
      const left = await host.secretsIn();
      assert.ok(left.length <= 1, `it is left: ${left}`);
      host.configure("v1");
      const another = host.as({ sessionId: "another-session" });
      assert.equal(
        await connect(host, another, good),
        1 - left.length,
        "what is left is not what the person keeps",
      );
    };
    return { host, browser, callers, assertGone };
  };

  for (const [who, givesUp] of givers) {
    for (const [then, version] of [
      ["", "v2"],
      [", and the host allows the run again", "v1"],
    ] as const) {
      // Each stop has a database of its own, which takes long there.
      if (name !== "SQLite" && (who === "it is woken") !== (version === "v1")) {
        continue;
      }
      test(`${name}: a key that the provider took goes where ${who} and that caller dies${then}`, async (t) => {
        let died = 0;
        for (let at = 1, goesOn = true; goesOn; at += 1) {
          assert.ok(at < 150, "giving a run up makes fewer transactions");
          await t.test(`before transaction ${at}`, async (inner) => {
            goesOn = false;
            const { host, browser, callers, assertGone } = await taken(inner);
            const next = await callers.begin(
              () => givesUp(host, browser),
              (since) => since === at,
              "start",
            );
            goesOn = next.stopped;
            if (next.stopped) {
              died += 1;
              await next.dies();
            } else await next.goesOn();
            host.configure(version);
            await wakes(host);
            await assertGone();
          });
        }
        assert.ok(died > 20, `only ${died} callers died`);
      });
    }

    test(`${name}: a key that the provider took goes where ${who} and nobody else dies`, async (t) => {
      const { host, browser, assertGone } = await taken(t);
      assert.ok((await host.secretsIn()).length > 0, "nothing was staged");
      await givesUp(host, browser);
      assert.deepEqual(await host.secretsIn(), []);
      await wakes(host);
      await assertGone();
    });
  }

  test(`${name}: a key that the provider took is kept for the person where the host still allows the run`, async (t) => {
    const { host } = await taken(t);
    host.configure("v1");
    await wakes(host);
    const another = host.as({ sessionId: "another-session" });
    assert.equal(await connect(host, another, good), 0);
    assert.equal((await host.secretsIn()).length, 1);
  });
}
