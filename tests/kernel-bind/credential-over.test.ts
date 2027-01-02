/**
 * When a secret goes: one that was entered, with a run nobody may go on with, and one
 * that is kept, when the provider gives no answer to it that says anything. Until then
 * neither is lost. The answers of the providers here were recorded from nobody.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
} from "../../src/server/persistence/index.js";
import {
  Api,
  collecting,
  connect,
  flows,
  held,
  openCredential,
  RUNS_OF,
  says,
  secretOf,
} from "./credential-host.js";
import { MINUTE } from "./host.js";

/** A store that loses every change of a run from the one that is named on. */
function dying(t: TestContext) {
  const backing = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => backing.close());
  let left = Infinity;
  const change = (kind: string): void => {
    if (!kind.startsWith("kernel-")) return;
    left -= 1;
    if (left < 0) throw new Error("the process is gone");
  };
  const store: AsyncCeremonyStore = {
    close: () => backing.close(),
    transaction: (work) =>
      backing.transaction((tx) =>
        work({
          ...tx,
          put: async (key, value, revision) => {
            // The vault asks for a version by a change it takes back.
            if (value !== null) change(key.kind);
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            change(key.kind);
            return tx.delete(key, revision);
          },
        }),
      ),
  };
  return {
    store,
    /** The process dies after this many changes from now. */
    dieAfter: (changes: number) => {
      left = changes;
    },
    dead: () => left < 0,
    live: () => {
      left = Infinity;
    },
  };
}

for (const flow of flows) {
  const good = secretOf(flow);
  const other = secretOf(flow, "Other");
  const apiOf = (): Api => {
    const api = new Api(flow);
    api.knows(good);
    api.knows(other);
    return api;
  };
  /** A run that has a secret and waits for the provider with it. */
  const waiting = async (t: TestContext) => {
    const api = apiOf();
    let allowed = true;
    const host = openCredential(t, flow, [api], {
      authorize: async () => allowed,
    });
    const browser = host.as();
    api.instead.push(says(429, { "retry-after": "120" }));
    const state = await browser.enter(await browser.begin(), good);
    assert.equal(state.status, "waiting");
    assert.ok((await host.secretsIn()).length > 0);
    const allow = (yes: boolean): void => {
      allowed = yes;
    };
    return { api, host, browser, state, allow };
  };

  test(`${flow}: a secret that waits is gone when its run is woken under another configuration`, async (t) => {
    const { api, host, browser } = await waiting(t);
    host.configure("v2");
    host.later(2 * MINUTE + 1000);
    await host.pass();
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal(api.seen.length, 1);
    assert.equal(await connect(host, browser, good), 1);
  });

  test(`${flow}: a secret that waits is gone when the person begins under another configuration`, async (t) => {
    const { api, host, browser, state } = await waiting(t);
    host.configure("v2");
    const next = await browser.begin();
    collecting(next);
    assert.notEqual(next.runId, state.runId);
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal(api.seen.length, 1);
    assert.equal((await browser.enter(next, good)).status, "success");
  });

  test(`${flow}: a secret that waits is gone when its run is woken and the host refuses it`, async (t) => {
    const { api, host, browser, allow } = await waiting(t);
    allow(false);
    host.later(2 * MINUTE + 1000);
    await assert.rejects(host.pass());
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal(api.seen.length, 1);
    allow(true);
    host.later(2 * MINUTE);
    await host.pass();
    assert.equal(await connect(host, browser, good), 1);
  });

  test(`${flow}: a run that has succeeded stays so when the person begins another one`, async (t) => {
    const host = openCredential(t, flow, [apiOf()]);
    const browser = host.as();
    const first = await browser.enter(await browser.begin(), good);
    assert.equal(first.status, "success");
    const next = await browser.begin();
    assert.notEqual(next.runId, first.runId);
    assert.deepEqual(await browser.state(first.runId), first);
  });

  test(`${flow}: another configuration and back leaves the person what they had`, async (t) => {
    const host = openCredential(t, flow, [apiOf()]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    host.configure("v2");
    collecting(await browser.begin());
    host.configure("v1");
    assert.equal(await connect(host, browser, other), 0);
  });

  test(`${flow}: wherever a caller dies with a secret, the next begin under another configuration leaves nothing of the run`, async (t) => {
    let unended = 0;
    let kept = 0;
    for (let changes = 0; ; changes += 1) {
      assert.ok(changes < 60, "an answer makes fewer changes");
      const disk = dying(t);
      const host = openCredential(t, flow, [apiOf()], { store: disk.store });
      const browser = host.as();
      const begun = await browser.begin();
      disk.dieAfter(changes);
      await browser
        .send(begun, { action: "submit", fields: good })
        .catch(() => undefined);
      if (!disk.dead()) break;
      disk.live();
      if ((await host.secretsIn()).length > 0) unended += 1;
      host.configure("v2");
      collecting(await browser.begin());
      // What the provider took may have been kept for the person by then.
      const left = await host.secretsIn();
      assert.ok(left.length <= 1, `${changes}: ${left.length}`);
      kept += left.length;
      host.configure("v1");
      assert.equal(
        await connect(host, browser, good),
        1 - left.length,
        `${changes}: what is left is the secret that is kept`,
      );
    }
    assert.ok(unended > kept && kept > 0, `${unended} ${kept}`);
  });

  for (const status of [302, 400, 404]) {
    test(`${flow}: a provider that answers a withdrawn secret with ${status} leaves nobody stranded`, async (t) => {
      const api = apiOf();
      const host = openCredential(t, flow, [api]);
      const browser = host.as();
      assert.equal(await connect(host, browser, good), 1);
      const { own } = api;
      Object.assign(api, {
        own: async (request: Request) => {
          const answer = await own(request);
          return answer.ok ? answer : new Response(null, { status });
        },
      });
      api.forgets(good);
      assert.equal(await connect(host, browser, other), 1);
      assert.equal(await connect(host, browser, good), 0);
    });
  }

  test(`${flow}: one answer that says nothing does not take the secret away`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    api.instead.push(says(404));
    assert.equal(await connect(host, browser, other), 0);
  });

  test(`${flow}: a provider that is down after an answer that says nothing takes nothing away`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    api.instead.push(says(404));
    for (let time = 0; time < 20; time += 1) api.instead.push(says(503));
    assert.equal((await browser.begin()).status, "failed");
    api.instead.length = 0;
    assert.equal(await connect(host, browser, other), 0);
  });

  test(`${flow}: a secret that another session got meanwhile is not dropped for the one before`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const [one, two] = [host.as(), host.as({ sessionId: "second" })];
    assert.equal(await connect(host, one, good), 1);
    // The second session is asked while the provider refuses the first secret.
    api.forgets(good);
    const asked = await two.begin();
    const { requestId } = collecting(asked);
    api.knows(good);
    assert.equal(await connect(host, one, good), 1);

    // How often a run looks before it fails.
    const before = api.seen.length;
    for (let time = 0; time < 20; time += 1) api.instead.push(says(404));
    assert.equal((await one.begin()).status, "failed");
    const looks = api.seen.length - before;
    api.instead.length = 0;
    assert.equal(await connect(host, one, good), 1);

    // The last look is out while the other session stores what it entered.
    const out = held(api);
    for (let time = 1; time < looks; time += 1) api.instead.push(says(404));
    api.instead.push(async (request) => {
      await out.say(request);
      return new Response(null, { status: 404 });
    });
    const failing = one.begin();
    await out.waiting;
    const answer = await two.post(`${RUNS_OF[flow]}/${asked.runId}/answer`, {
      requestId,
      action: "submit",
      fields: other,
    });
    assert.equal(answer.status, 200);
    out.release();
    assert.equal((await failing).status, "failed");
    assert.equal(await connect(host, one, good), 0);
    assert.ok(api.times(other) > 0);
  });
}
