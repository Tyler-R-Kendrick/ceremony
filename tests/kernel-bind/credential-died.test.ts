/**
 * What becomes of a secret when the process that took it is killed. It does nothing
 * more then, so it keeps its lease on the run until that runs out, and whoever comes
 * meanwhile finds the run busy. The answers of the providers here were recorded from
 * nobody, and every credential is made up.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  PersistenceConflict,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type RecordKey,
} from "../../src/server/persistence/index.js";
import {
  Api,
  collecting,
  connect,
  flows,
  openCredential,
  says,
  secretOf,
} from "./credential-host.js";
import { MINUTE } from "./host.js";

/**
 * A store whose leases run out by the clock of the host, and that a process can lose:
 * from then on none of its transactions is made.
 */
function killable(t: TestContext) {
  const backing = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => backing.close());
  /** When each lease is over. */
  const leases = new Map<string, number>();
  const nameOf = ({ tenant, kind, id }: RecordKey): string =>
    JSON.stringify([tenant, kind, id]);
  const isOver = (key: RecordKey): boolean =>
    (leases.get(nameOf(key)) ?? Infinity) <= Date.now();
  let left = Infinity;
  let whenHeld = (): void => undefined;
  const alive = (): void => {
    if (left < 0) throw new Error("the process is gone");
  };
  const change = ({ kind }: RecordKey): void => {
    if (kind.startsWith("kernel-")) left -= 1;
    alive();
  };
  const store: AsyncCeremonyStore = {
    close: () => backing.close(),
    transaction: async (work) => {
      alive();
      return backing.transaction((tx) =>
        work({
          ...tx,
          now: async () => Date.now(),
          put: async (key, value, revision) => {
            // The vault asks for a version by a change it takes back.
            if (value !== null) change(key);
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            change(key);
            return tx.delete(key, revision);
          },
          claim: async (key, worker, ms) => {
            if (isOver(key)) await tx.cancel(key);
            const fence = await tx.claim(key, worker, ms);
            leases.set(nameOf(key), Date.now() + ms);
            return fence;
          },
          heartbeat: async (fence, ms) => {
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.heartbeat(fence, ms);
            leases.set(nameOf(fence), Date.now() + ms);
          },
          assertFence: async (fence) => {
            if (fence.kind === "kernel-journal") whenHeld();
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.assertFence(fence);
          },
          cancel: async (key) => {
            await tx.cancel(key);
            leases.delete(nameOf(key));
          },
        }),
      );
    },
  };
  return {
    store,
    /** The process dies after this many changes of a run from now. */
    dieAfter: (changes: number) => {
      left = changes;
    },
    dead: () => left < 0,
    /** Another process has the store. */
    live: () => {
      left = Infinity;
    },
    /** Called once, when the holder of a run next shows that it is. */
    onceHeld: (what: () => void) => {
      whenHeld = () => {
        whenHeld = () => undefined;
        what();
      };
    },
  };
}

const over = LEASE_MS + 1000;

for (const flow of flows) {
  const good = secretOf(flow);
  const opened = (t: TestContext) => {
    const api = new Api(flow);
    api.knows(good);
    const disk = killable(t);
    let refused: string | undefined;
    const host = openCredential(t, flow, [api], {
      store: disk.store,
      authorize: async (_actor, { id }) => id !== refused,
    });
    const refuse = (runId: string): void => {
      refused = runId;
    };
    return { api, disk, host, browser: host.as(), refuse };
  };

  test(`${flow}: wherever the process is killed with a secret, it is gone once the lease is over and the run is woken`, async (t) => {
    let stayed = 0;
    let kept = 0;
    for (let changes = 0; ; changes += 1) {
      assert.ok(changes < 60, "an answer makes fewer changes");
      const { disk, host, browser } = opened(t);
      const begun = await browser.begin();
      disk.dieAfter(changes);
      await browser
        .send(begun, { action: "submit", fields: good })
        .catch(() => undefined);
      if (!disk.dead()) break;
      disk.live();
      host.configure("v2");
      collecting(await browser.begin());
      const before = (await host.secretsIn()).length;
      host.later(over);
      await host.pass();
      // What the provider took may have been kept for the person by then.
      const left = (await host.secretsIn()).length;
      assert.ok(left <= 1, `${changes}: ${left}`);
      if (before > left) stayed += 1;
      kept += left;
      host.configure("v1");
      assert.equal(
        await connect(host, host.as({ sessionId: "another" }), good),
        1 - left,
        `${changes}: what is left is the secret that is kept`,
      );
    }
    assert.ok(stayed > 0 && kept > 0, `${stayed} ${kept}`);
  });

  /* The configuration stays, and all there is besides are passes over the outbox. */
  for (const [what, secret, answer] of [
    ["that the provider takes", good, undefined],
    ["that the provider refuses", secretOf(flow, "Bad"), undefined],
    ["that the provider does not answer about", good, says(500)],
  ] as const) {
    test(`${flow}: wherever the process is killed with a secret ${what}, it is gone once the lease is over though nobody asks again`, async (t) => {
      let entered = 0;
      for (let changes = 0; ; changes += 1) {
        assert.ok(changes < 60, "an answer makes fewer changes");
        const { api, disk, host, browser } = opened(t);
        const begun = await browser.begin();
        if (answer) api.instead.push(answer);
        disk.dieAfter(changes);
        await browser
          .send(begun, { action: "submit", fields: secret })
          .catch(() => undefined);
        if (!disk.dead()) break;
        disk.live();
        entered += (await host.secretsIn()).length;
        for (let more = 0; more < 2; more += 1) {
          host.later(over);
          await host.pass();
        }
        // What the provider took is kept for the person, and nothing else is.
        const left = (await host.secretsIn()).length;
        assert.ok(left <= (secret === good ? 1 : 0), `${changes}: ${left}`);
        assert.equal(
          await connect(host, host.as({ sessionId: "another" }), good),
          1 - left,
          `${changes}: what is left is the secret that is kept`,
        );
      }
      assert.ok(entered > 0);
    });
  }

  test(`${flow}: a run that is busy when it is woken under another configuration is woken again`, async (t) => {
    let busy = 0;
    for (let changes = 0; ; changes += 1) {
      assert.ok(changes < 60, "going on makes fewer changes");
      const { api, disk, host, browser } = opened(t);
      api.instead.push(says(429, { "retry-after": "120" }));
      const state = await browser.enter(await browser.begin(), good);
      assert.equal(state.status, "waiting");
      host.later(2 * MINUTE + 1000);
      disk.dieAfter(changes);
      await browser.state(state.runId).catch(() => undefined);
      if (!disk.dead()) break;
      disk.live();
      host.configure("v2");
      await host.pass();
      if ((await host.secretsIn()).length > 1) busy += 1;
      // One wake-up may come a moment before the lease is over.
      host.later(LEASE_MS / 2);
      await host.pass();
      host.later(over);
      await host.pass();
      const left = (await host.secretsIn()).length;
      assert.ok(left <= 1, `${changes}: ${left}`);
      host.configure("v1");
      assert.equal(
        await connect(host, host.as({ sessionId: "another" }), good),
        1 - left,
        `${changes}: what is left is the secret that is kept`,
      );
    }
    assert.ok(busy > 0);
  });

  test(`${flow}: a run the host refuses is given up once the one who had it is known to be dead`, async (t) => {
    const { api, disk, host, browser, refuse } = opened(t);
    const begun = await browser.begin();
    // What was entered is staged, and the journal does not say so yet.
    disk.dieAfter(2);
    await browser
      .send(begun, { action: "submit", fields: good })
      .catch(() => undefined);
    disk.live();
    refuse(begun.runId);
    const next = await browser.begin();
    assert.notEqual(next.runId, begun.runId);
    collecting(next);
    assert.ok((await host.secretsIn()).length > 0);
    host.later(over);
    // The pass says that the host refuses the run it woke.
    await assert.rejects(host.pass());
    assert.deepEqual(await host.secretsIn(), []);
    // The run is over by now, so it is not woken any more.
    host.later(over);
    await host.pass();
    assert.equal(api.seen.length, 0);
    assert.equal((await browser.enter(next, good)).status, "success");
  });

  test(`${flow}: a run that another caller takes while it is given up is woken again`, async (t) => {
    const { disk, host, browser } = opened(t);
    const begun = await browser.begin();
    disk.dieAfter(2);
    await browser
      .send(begun, { action: "submit", fields: good })
      .catch(() => undefined);
    disk.live();
    host.later(over);
    host.configure("v2");
    // Its own lease is over before it has done anything.
    disk.onceHeld(() => host.later(over));
    collecting(await browser.begin());
    assert.ok((await host.secretsIn()).length > 0);
    host.later(over);
    await host.pass();
    assert.deepEqual(await host.secretsIn(), []);
  });
}
