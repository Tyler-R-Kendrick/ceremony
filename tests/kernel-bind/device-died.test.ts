/**
 * What is known of a code when callers look at it at the same time, and when one of
 * them dies on the way. The store is the host's own, and a test holds, refuses or
 * ends one of its writes. The provider is the double of `device-host.ts`. Its
 * answers with an error are written from RFC 8628 and RFC 6749. None was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  connectDevice,
  DEVICE_RUNS,
  deviceProvider,
  nextAt,
  openDevice,
  SECOND,
  shownIn,
  TOKEN,
  type DeviceProvider,
} from "./device-host.js";
import { asked, MINUTE, TENANT, type State } from "./host.js";
import { held } from "./oauth-host.js";

/** What a write changes. */
interface Write {
  readonly what: "put" | "delete";
  readonly kind: string;
  /** The value, where the write is one of what is known of a code. */
  readonly code?: {
    readonly out?: string;
    readonly ending?: { readonly outcome: string };
    readonly request?: string;
  };
}

const codeIn = (record: unknown): Write["code"] => {
  const { value } = (record ?? {}) as { value?: unknown };
  return typeof value === "object" && value !== null && "deviceCode" in value
    ? (value as Write["code"])
    : undefined;
};

/** Undoes a transaction, which is made again once it may be. */
class Held extends Error {}

/** A host whose store asks `before` of every write, which may throw. */
function openWatched(t: TestContext, providers: readonly DeviceProvider[]) {
  const first = openDevice(t, providers);
  let before = (_write: Write): void => undefined;
  let untilReleased = Promise.resolve();
  const store: AsyncCeremonyStore = {
    close: async () => undefined,
    transaction: async (work) => {
      const once = () =>
        first.store.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              const code = codeIn(value);
              before({
                what: "put",
                kind: key.kind,
                ...(code === undefined ? {} : { code }),
              });
              return tx.put(key, value, revision);
            },
            delete: async (key, revision) => {
              before({ what: "delete", kind: key.kind });
              return tx.delete(key, revision);
            },
          }),
        );
      try {
        return await once();
      } catch (error) {
        if (!(error instanceof Held)) throw error;
        await untilReleased;
        return once();
      }
    },
  };
  const host = openDevice(t, providers, { store });
  const later = (ms: number): void => {
    first.later(ms);
    host.later(ms);
  };
  return {
    host,
    later,
    /** Lets the time pass until the run is to be asked for again. */
    wait: (state: State) => later(Math.max(0, nextAt(state) - Date.now()) + 1),
    /** Holds the next write like this one. The store takes others meanwhile. */
    holdNext: (like: (write: Write) => boolean) => {
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      untilReleased = released.promise;
      before = (write) => {
        if (!like(write)) return;
        before = () => undefined;
        arrived.resolve();
        throw new Held();
      };
      return { waiting: arrived.promise, release: () => released.resolve() };
    },
    /** The store takes no write like this one. How many it refused. */
    refuse: (like: (write: Write) => boolean) => {
      let refused = 0;
      before = (write) => {
        if (!like(write)) return;
        refused += 1;
        throw new Error("the store fails");
      };
      return () => refused;
    },
    /** The caller is dead from the first write like this one on. */
    dieAt: (like: (write: Write) => boolean) => {
      let dead = false;
      before = (write) => {
        dead ||= like(write);
        if (dead) throw new Error("the caller is dead");
      };
      return () => dead;
    },
    /** Another caller comes, and nothing is wrong with the store. */
    recover: () => {
      before = () => undefined;
    },
  };
}

/** What the run is told, or the end of the code it shows. */
const telling = ({ what, kind }: Write): boolean =>
  kind === "kernel-journal" || (what === "delete" && kind === "kernel-vault");

/** The first write after the one that keeps how a code ended. */
const afterKept = (): ((write: Write) => boolean) => {
  let kept = false;
  return ({ code }) => {
    if (kept) return true;
    kept = code?.ending !== undefined;
    return false;
  };
};

const pathOf = ({ runId }: State): string => `${DEVICE_RUNS}/${runId}`;

test("of two callers who look at a code before either says it asks, one asks", async (t) => {
  const tv = await deviceProvider(t);
  const { host, wait, holdNext } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  wait(begun);
  const write = holdNext(({ code }) => code?.out !== undefined);
  const slow = browser.state(begun.runId);
  await write.waiting;
  // The slow one has looked, and has said nothing yet.
  const quick = await browser.state(begun.runId);
  assert.equal(shownIn(quick).userCode, shownIn(begun).userCode);
  assert.equal(tv.polls, 1);
  write.release();
  const shown = await slow;
  assert.equal(shownIn(shown).userCode, shownIn(begun).userCode);
  assert.ok(nextAt(shown) > Date.now());
  assert.equal(tv.polls, 1);
  tv.enter(begun);
  wait(quick);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 2);
});

test("how a code ended is kept before anything is told of it", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, dieAt, recover } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  wait(begun);
  const dead = dieAt(telling);
  assert.ok((await browser.get(pathOf(begun))).status >= 500);
  assert.ok(dead());
  assert.equal(tv.polls, 1);
  recover();
  later(LEASE_MS + 1);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 1);
  assert.equal(tv.server.counts.device, 1);
});

test("an approval the store does not keep beside the run is still told to the run", async (t) => {
  const tv = await deviceProvider(t);
  const { host, wait, refuse } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  wait(begun);
  const refused = refuse(({ code }) => code?.ending !== undefined);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(refused(), 1);
  assert.equal(tv.polls, 1);
});

test("a person who changed their mind has done so, though the caller dies before the run is told", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, dieAt, recover } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { requestId } = asked(begun, "approveOnDevice");
  const dead = dieAt(telling);
  const { status } = await browser.post(`${pathOf(begun)}/answer`, {
    requestId,
    action: "cancel",
  });
  assert.ok(status >= 500, String(status));
  assert.ok(dead());
  recover();
  tv.enter(begun);
  later(LEASE_MS + 1);
  const over = await browser.state(begun.runId);
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.equal(tv.polls, 0);
});

test("a caller who comes late with nothing new does not undo an approval", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, holdNext, dieAt, recover } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  wait(begun);
  const write = holdNext(
    ({ code }) =>
      code !== undefined && code.out === undefined && code.ending === undefined,
  );
  const slow = browser.state(begun.runId);
  await write.waiting;
  // By now nobody counts on the slow one any more, and the next caller asks.
  later(LEASE_MS + 1);
  tv.enter(begun);
  // It dies with the approval kept, and no token where the run would find it.
  const dead = dieAt(afterKept());
  assert.ok((await browser.get(pathOf(begun))).status >= 500);
  assert.ok(dead());
  assert.equal(tv.polls, 2);
  recover();
  later(LEASE_MS + 1);
  write.release();
  await slow;
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 2);
  assert.equal(tv.server.counts.device, 1);
});

test("an approval that arrives after a dead caller kept that the person changed their mind connects nobody", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, dieAt, recover } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { requestId } = asked(begun, "approveOnDevice");
  tv.enter(begun);
  const out = held(tv);
  tv.instead.push({ path: TOKEN, say: out.say });
  wait(begun);
  const poll = browser.state(begun.runId);
  await out.waiting;
  const dead = dieAt(telling);
  const { status } = await browser.post(`${pathOf(begun)}/answer`, {
    requestId,
    action: "cancel",
  });
  assert.ok(status >= 500, String(status));
  assert.ok(dead());
  recover();
  later(LEASE_MS + 1);
  // The run has not been told, and still shows the code.
  out.release();
  await poll;
  const over = await browser.state(begun.runId);
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.equal(tv.polls, 1);
});

test("a person who changes their mind while the next request takes an approval over has done so", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, holdNext, dieAt, recover } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { requestId: first } = asked(begun, "approveOnDevice");
  tv.enter(begun);
  wait(begun);
  const died = dieAt(afterKept());
  assert.ok((await browser.get(pathOf(begun))).status >= 500);
  assert.ok(died());
  recover();
  // The deadline of the first request passes, and the next one is open.
  later(31 * MINUTE);
  const write = holdNext(
    ({ code }) => code?.ending !== undefined && code.request !== first,
  );
  const slow = browser.state(begun.runId);
  await write.waiting;
  // A request is named by where the journal opens it.
  const opened = (await host.journal(begun.runId)).at(-1);
  assert.equal(opened?.kind, "begin");
  const requestId = first.replace(/\d+$/, String(opened.seq));
  assert.notEqual(requestId, first);
  const dead = dieAt(telling);
  const { status } = await browser.post(`${pathOf(begun)}/answer`, {
    requestId,
    action: "cancel",
  });
  assert.ok(status >= 500, String(status));
  assert.ok(dead());
  recover();
  later(LEASE_MS + 1);
  write.release();
  const over = await slow;
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.equal(tv.polls, 1);
});

test("a caller who tells late of the end of a code does not end the code that is shown by then", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, holdNext } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.instead.push({
    path: TOKEN,
    say: () => Response.json({ error: "expired_token" }, { status: 400 }),
  });
  wait(begun);
  const write = holdNext(afterKept());
  const slow = browser.state(begun.runId);
  await write.waiting;
  // The deadline of the request passes, and the next one is told by another caller.
  later(31 * MINUTE);
  const next = await browser.state(begun.runId);
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  write.release();
  assert.deepEqual(shownIn(await slow), shownIn(next));
  assert.equal(tv.server.counts.device, 2);
  assert.equal(await connectDevice(host, browser, tv), 1);
  assert.equal(tv.server.counts.device, 2);
});

test("a caller who comes late with the end of a code leaves the next code alone", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, wait, holdNext } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const says = (error: string, status: number) =>
    tv.instead.push({
      path: TOKEN,
      say: () => Response.json({ error }, { status }),
    });
  says("invalid_client", 401);
  wait(begun);
  const write = holdNext(({ code }) => code?.ending !== undefined);
  const slow = browser.state(begun.runId);
  await write.waiting;
  // By now nobody counts on the slow one any more, and the next caller asks.
  later(LEASE_MS + 1);
  says("expired_token", 400);
  const next = await browser.state(begun.runId);
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  write.release();
  assert.deepEqual(shownIn(await slow), shownIn(next));
  // The next run of the session shows it too, so the vault still has it.
  later(61 * 60 * SECOND);
  assert.deepEqual(shownIn(await browser.begin()), shownIn(next));
  assert.equal(tv.server.counts.device, 2);
  assert.equal(await connectDevice(host, browser, tv), 1);
});

test("a provider that names a longer interval with slow_down is asked no sooner", async (t) => {
  const tv = await deviceProvider(t);
  const { host, wait } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const slowDown = async (from: State, named: number): Promise<State> => {
    tv.instead.push({
      path: TOKEN,
      say: () =>
        Response.json({ error: "slow_down", interval: named }, { status: 400 }),
    });
    wait(from);
    return browser.state(from.runId);
  };
  const every = async (from: State, named: number, seconds: number) => {
    const next = await slowDown(from, named);
    const rest = nextAt(next) - Date.now();
    // The clock runs on while the answer is on its way.
    assert.ok(
      rest <= seconds * SECOND && rest > (seconds - 2) * SECOND,
      `${rest} ms after ${named} was named`,
    );
    return next;
  };
  await every(await every(begun, 30, 30), 10, 35);
});

test("a client the provider refuses at a poll is registered anew", async (t) => {
  const tv = await deviceProvider(
    t,
    "tv",
    { dynamicRegistration: true },
    { registration: { allowed: ["dynamic"] } },
  );
  const { host, wait } = openWatched(t, [tv]);
  const author = host.as({ capabilities: ["executor", "author"] });
  const begun = await author.begin();
  assert.equal(tv.server.counts.registration, 1);
  tv.instead.push({
    path: TOKEN,
    say: () => Response.json({ error: "invalid_client" }, { status: 401 }),
  });
  wait(begun);
  await author.state(begun.runId);
  assert.equal(await connectDevice(host, author, tv), 1);
  assert.equal(tv.server.counts.registration, 2);
});

test("nothing is left of a code, or of what came for it, once the run is told", async (t) => {
  for (const ending of ["approved", "declined", "cancelled"] as const) {
    const tv = await deviceProvider(t);
    const { host, wait } = openWatched(t, [tv]);
    const browser = host.as();
    const codes = () =>
      host.store.transaction(async (tx) => {
        let found = 0;
        for (const { id } of await tx.list(TENANT, "kernel-vault", 1000)) {
          const record = await tx.get({
            tenant: TENANT,
            kind: "kernel-vault",
            id,
          });
          if (codeIn(record?.value) !== undefined) found += 1;
        }
        return found;
      });
    const begun = await browser.begin();
    assert.equal(await codes(), 1);
    if (ending === "cancelled") await browser.press(begun, "cancel");
    else {
      tv.enter(begun, ending === "approved");
      wait(begun);
      await browser.state(begun.runId);
    }
    assert.equal(await codes(), 0, ending);
  }
});

test("a code that has ended is shown by no later run, wherever its caller died", async (t) => {
  for (let writes = 0, done = false; !done; writes += 1) {
    assert.ok(writes < 30);
    const tv = await deviceProvider(t);
    const { host, later, dieAt, recover } = openWatched(t, [tv]);
    const browser = host.as();
    const begun = await browser.begin();
    const { requestId } = asked(begun, "approveOnDevice");
    let left = writes;
    const dead = dieAt(() => left-- === 0);
    await browser.post(`${pathOf(begun)}/answer`, {
      requestId,
      action: "cancel",
    });
    done = !dead();
    recover();
    later(LEASE_MS + 1);
    const next = await browser.state(begun.runId);
    // Where they had not been heard at all, they say so once more.
    if (next.status === "awaiting") {
      assert.equal(shownIn(next).userCode, shownIn(begun).userCode);
      await browser.press(next, "cancel");
    }
    const again = await browser.begin();
    assert.notEqual(shownIn(again).userCode, shownIn(begun).userCode);
  }
});
