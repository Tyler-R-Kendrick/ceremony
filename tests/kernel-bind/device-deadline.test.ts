/**
 * What becomes of the end of a code when the deadline of the request that shows it
 * passes at that moment, and how long a provider that wants more than a minute
 * between two polls is left alone after a caller has died. The provider is the
 * double of `device-host.ts`. Its answers with an error are written from RFC 6749.
 * None was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  connectDevice,
  DEVICE,
  DEVICE_RUNS,
  deviceProvider,
  nextAt,
  openDevice,
  SECOND,
  shownIn,
  TOKEN,
  type DeviceBrowser,
  type DeviceProvider,
} from "./device-host.js";
import { asked, MINUTE, TENANT, type State } from "./host.js";
import { held } from "./oauth-host.js";
import { outcomes } from "./person.js";

/** For how long a request is open. */
const OPEN_MS = 30 * MINUTE;

/** What is known of a code, where a write is one of that. */
interface Code {
  readonly out?: string;
  readonly ending?: { readonly outcome: string };
}

/** A host whose store has `before` look at every write, which may throw. */
function openWatched(t: TestContext, providers: readonly DeviceProvider[]) {
  const first = openDevice(t, providers);
  const watch = {
    before: (_kind: string, _code: Code | undefined): void => undefined,
    /** Once a caller has let go of a run. */
    released: async (): Promise<void> => undefined,
  };
  const store: AsyncCeremonyStore = {
    close: async () => undefined,
    transaction: async (work) => {
      let isRelease = false;
      const done = await first.store.transaction((tx) =>
        work({
          ...tx,
          cancel: async (key) => {
            isRelease ||= key.kind === "kernel-journal";
            await tx.cancel(key);
          },
          put: async (key, value, revision) => {
            const { value: kept } = (value ?? {}) as { value?: unknown };
            const isCode =
              typeof kept === "object" && kept !== null && "deviceCode" in kept;
            watch.before(key.kind, isCode ? (kept as Code) : undefined);
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            watch.before(key.kind, undefined);
            return tx.delete(key, revision);
          },
        }),
      );
      if (isRelease) await watch.released();
      return done;
    },
  };
  const host = openDevice(t, providers, { store });
  // The clock of the one opened last is the one everybody reads.
  const hosts = [first, host];
  const later = (ms: number): void => {
    for (const each of hosts) each.later(ms);
  };
  return {
    host,
    later,
    watch,
    /** Lets the time pass until this long before then. */
    until: (at: number, ms = 0) => later(at - ms - Date.now()),
    /** The same store, in a process that knows nothing yet. */
    another: () => {
      const next = openDevice(t, providers, { store });
      hosts.push(next);
      return next;
    },
  };
}

/** How many records have a code a person was shown, or what is known of one. */
const codesIn = (store: AsyncCeremonyStore): Promise<number> =>
  store.transaction(async (tx) => {
    let found = 0;
    for (const { id } of await tx.list(TENANT, "kernel-vault", 1000)) {
      const record = await tx.get({ tenant: TENANT, kind: "kernel-vault", id });
      if (JSON.stringify(record?.value).includes('"userCode"')) found += 1;
    }
    return found;
  });

/** The approval is given and polled for, and arrives after the deadline. */
async function lateApproval(
  tv: DeviceProvider,
  { later, until }: Pick<ReturnType<typeof openWatched>, "later" | "until">,
  browser: DeviceBrowser,
  shown: State,
  deadline: number,
  meanwhile: () => Promise<unknown> = async () => undefined,
): Promise<State> {
  until(deadline, 5 * SECOND);
  tv.enter(shown);
  const out = held(tv);
  tv.instead.push({ path: TOKEN, say: out.say });
  const poll = browser.state(shown.runId);
  await out.waiting;
  later(10 * SECOND);
  await meanwhile();
  out.release();
  return poll;
}

for (const timer of [false, true]) {
  test(`an approval that arrives after the deadline of its request is taken${timer ? ", also when the timer was there first" : ""}`, async (t) => {
    const tv = await deviceProvider(t);
    const watched = openWatched(t, [tv]);
    const browser = watched.host.as();
    const deadline = Date.now() + OPEN_MS;
    const begun = await browser.begin();
    const state = await lateApproval(
      tv,
      watched,
      browser,
      begun,
      deadline,
      () => (timer ? watched.host.pass() : Promise.resolve()),
    );
    assert.equal(state.status, "success", JSON.stringify(state));
    assert.equal(tv.polls, 1);
    assert.equal(tv.server.counts.device, 1);
    assert.deepEqual(outcomes(await watched.host.journal(begun.runId)), [
      "started",
      "unanswered",
      "approved",
    ]);
  });
}

test("an approval that arrives after the last deadline of a run is for the next run", async (t) => {
  const tv = await deviceProvider(t);
  const watched = openWatched(t, [tv]);
  const browser = watched.host.as();
  let shown = await browser.begin();
  for (let request = 0; request < 2; request += 1) {
    watched.later(OPEN_MS + 1);
    shown = await browser.state(shown.runId);
    asked(shown, "approveOnDevice");
  }
  const deadline = Date.now() + OPEN_MS;
  const over = await lateApproval(tv, watched, browser, shown, deadline);
  assert.equal(over.status, "failed", JSON.stringify(over));
  const next = await browser.begin();
  assert.notEqual(next.runId, shown.runId);
  assert.equal(next.status, "success", JSON.stringify(next));
  assert.equal(tv.polls, 3);
  // It is not told twice.
  assert.equal(await connectDevice(watched.host, browser, tv), 0);
  assert.equal(tv.server.counts.device, 1);
});

test("an approval that is told long after it was given is refreshed first", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until, watch } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  until(nextAt(begun), -1);
  let kept = false;
  watch.before = (_kind, code) => {
    if (kept) throw new Error("the caller is dead");
    kept = code?.ending !== undefined;
  };
  const { status } = await browser.get(`${DEVICE_RUNS}/${begun.runId}`);
  assert.ok(status >= 500, String(status));
  watch.before = () => undefined;
  later(3 * 60 * MINUTE);
  const state = await browser.state(begun.runId);
  assert.equal(state.status, "success", JSON.stringify(state));
  assert.equal(tv.grants("refresh_token").length, 1);
  assert.equal(tv.polls, 1);
  assert.equal(await connectDevice(host, browser, tv), 0);
  assert.equal(tv.grants("refresh_token").length, 1);
});

test("an approval that a dead caller was telling the run is refreshed first, where the run takes it long after", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until, watch } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  until(nextAt(begun), -1);
  let dead = false;
  watch.before = (kind) => {
    dead ||= kind === "kernel-journal";
    if (dead) throw new Error("the caller is dead");
  };
  const { status } = await browser.get(`${DEVICE_RUNS}/${begun.runId}`);
  assert.ok(status >= 500, String(status));
  assert.ok(dead);
  watch.before = () => undefined;
  later(3 * 60 * MINUTE);
  const state = await browser.state(begun.runId);
  assert.equal(state.status, "success", JSON.stringify(state));
  assert.equal(tv.grants("refresh_token").length, 1);
  assert.equal(tv.polls, 1);
  assert.equal(await connectDevice(host, browser, tv), 0);
  assert.equal(tv.grants("refresh_token").length, 1);
});

test("a run that is over is not said to be connected with an access token that has expired", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  until(nextAt(begun), -1);
  for (const refreshes of [0, 1, 2]) {
    if (refreshes > 0) later(61 * MINUTE);
    // Once more changes nothing.
    for (let time = 0; time < 2; time += 1) {
      const state = await browser.state(begun.runId);
      assert.equal(state.status, "success", JSON.stringify(state));
      assert.equal(tv.grants("refresh_token").length, refreshes);
    }
  }
  assert.equal(tv.polls, 1);
});

test("a person who changes their mind as the deadline passes has done so", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until, watch } = openWatched(t, [tv]);
  const browser = host.as();
  const deadline = Date.now() + OPEN_MS;
  const begun = await browser.begin();
  until(deadline, 5 * SECOND);
  watch.before = (_kind, code) => {
    if (code?.ending === undefined) return;
    watch.before = () => undefined;
    later(10 * SECOND);
  };
  const over = await browser.press(begun, "cancel");
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.deepEqual(outcomes(await host.journal(begun.runId)), [
    "started",
    "unanswered",
    "declined",
  ]);
  const next = await browser.begin();
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
});

test("a person who changes their mind as the last deadline passes is asked anew by the next run", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until, watch } = openWatched(t, [tv]);
  const browser = host.as();
  let shown = await browser.begin();
  for (let request = 0; request < 2; request += 1) {
    later(OPEN_MS + 1);
    shown = await browser.state(shown.runId);
    asked(shown, "approveOnDevice");
  }
  until(Date.now() + OPEN_MS, 5 * SECOND);
  watch.before = (_kind, code) => {
    if (code?.ending === undefined) return;
    watch.before = () => undefined;
    later(10 * SECOND);
  };
  assert.equal((await browser.press(shown, "cancel")).status, "failed");
  const next = await browser.begin();
  assert.notEqual(shownIn(next).userCode, shownIn(shown).userCode);
  assert.equal(await connectDevice(host, browser, tv), 1);
});

test("an approval counts once, wherever the caller who told the run died", async (t) => {
  for (let writes = 0, done = false; !done; writes += 1) {
    assert.ok(writes < 60);
    const tv = await deviceProvider(t);
    const { host, later, until, watch } = openWatched(t, [tv]);
    const browser = host.as();
    const begun = await browser.begin();
    tv.enter(begun);
    until(nextAt(begun), -1);
    const approvedAt = Date.now();
    let kept = false;
    let left = writes;
    let dead = false;
    watch.before = (_kind, code) => {
      // From where the approval is kept on, nothing may lose it.
      dead ||= kept && left-- === 0;
      if (dead) throw new Error("the caller is dead");
      kept ||= code?.ending !== undefined;
    };
    await browser.get(`${DEVICE_RUNS}/${begun.runId}`);
    done = !dead;
    watch.before = () => undefined;
    later(LEASE_MS + 1);
    assert.equal(await connectDevice(host, browser, tv), 0, `${writes}`);
    assert.equal(tv.polls, 1);
    assert.equal(tv.server.counts.device, 1);
    // Nothing is left of the code, unless its caller died.
    if (done) assert.equal(await codesIn(host.store), 0);
    // The provider takes it all back while the token is nearly over, and the old
    // approval is no help.
    until(approvedAt + 60 * MINUTE, 30 * SECOND);
    tv.instead.push({
      path: TOKEN,
      say: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    });
    assert.equal(await connectDevice(host, browser, tv), 1, `${writes}`);
    assert.equal(tv.server.counts.device, 2);
  }
});

for (const [late, name] of [
  [undefined, ""],
  ["store", ", also where the poll went out late"],
  [
    "discovery",
    ", also where a new process asked the provider about itself first",
  ],
] as const) {
  test(`a provider that wants two minutes between polls has them after a caller died${name}`, async (t) => {
    const tv = await deviceProvider(t, "tv", { deviceInterval: 120 });
    const { later, until, watch, host, another } = openWatched(t, [tv]);
    const browser = (late === "discovery" ? another() : host).as();
    const begun = await host.as().begin();
    until(nextAt(begun), -1);
    if (late === "discovery") {
      tv.instead.push({
        path: /\/\.well-known\//,
        say: async (request) => {
          later(8 * SECOND);
          return tv.own(request);
        },
      });
    }
    let refused = 0;
    watch.before = (_kind, code) => {
      if (code === undefined) return;
      if (code.out !== undefined) {
        // The store takes its time, and only then is the provider asked.
        if (late === "store") later(8 * SECOND);
        return;
      }
      refused += 1;
      throw new Error("the store fails");
    };
    const { status } = await browser.get(`${DEVICE_RUNS}/${begun.runId}`);
    assert.ok(status >= 500, String(status));
    assert.equal(refused, 1);
    assert.equal(tv.polls, 1);
    assert.equal(tv.instead.length, 0);
    watch.before = () => undefined;
    tv.enter(begun);
    // The page asks whenever it is to. Whether a poll is early, the double says.
    let state = begun;
    for (let turn = 0; state.status === "awaiting"; turn += 1) {
      assert.ok(turn < 10);
      const ms = turn === 0 ? LEASE_MS + 1 : nextAt(state) - Date.now() + 1;
      later(ms);
      state = await browser.state(begun.runId);
    }
    assert.equal(state.status, "success", JSON.stringify(state));
    assert.equal(tv.polls, 2);
  });
}

test("the next code may have the letters of the one that is over", async (t) => {
  const tv = await deviceProvider(t);
  const { host, until } = openWatched(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { userCode } = shownIn(begun);
  tv.instead.push({
    path: TOKEN,
    say: () => Response.json({ error: "expired_token" }, { status: 400 }),
  });
  let given = "";
  tv.instead.push({
    path: DEVICE,
    say: async (request) => {
      const body = (await (await tv.own(request)).json()) as {
        user_code: string;
      };
      given = body.user_code;
      return Response.json({ ...body, user_code: userCode });
    },
  });
  until(nextAt(begun), -1);
  const next = await browser.state(begun.runId);
  assert.equal(shownIn(next).userCode, userCode);
  assert.ok(tv.server.approveDevice(given));
  until(nextAt(next), -1);
  const state = await browser.state(begun.runId);
  assert.equal(state.status, "success", JSON.stringify(state));
  assert.equal(tv.server.counts.device, 2);
});

test("a person who changes their mind before the next request is told of an approval has done so", async (t) => {
  const tv = await deviceProvider(t);
  const { host, later, until, watch } = openWatched(t, [tv]);
  const browser = host.as();
  const deadline = Date.now() + OPEN_MS;
  const begun = await browser.begin();
  tv.enter(begun);
  until(deadline, 5 * SECOND);
  const cancel = async (): Promise<void> => {
    watch.released = async () => undefined;
    // A request is named by where the journal opens it. This one is the next.
    const { requestId: before } = asked(begun, "approveOnDevice");
    const opened = (await host.journal(begun.runId)).at(-1);
    assert.equal(opened?.kind, "begin");
    const requestId = before.replace(/\d+$/, String(opened.seq));
    assert.notEqual(requestId, before);
    let kept = false;
    watch.before = (_kind, code) => {
      if (kept) throw new Error("the caller is dead");
      kept = code?.ending?.outcome === "declined";
    };
    const { status } = await browser.post(
      `${DEVICE_RUNS}/${begun.runId}/answer`,
      { requestId, action: "cancel" },
    );
    assert.ok(status >= 500, String(status));
    watch.before = () => undefined;
    cancelled = true;
  };
  let cancelled = false;
  watch.before = (_kind, code) => {
    if (code?.ending === undefined) return;
    watch.before = () => undefined;
    later(10 * SECOND);
    watch.released = cancel;
  };
  const over = await browser.state(begun.runId);
  assert.ok(cancelled);
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.equal(tv.polls, 1);
});
