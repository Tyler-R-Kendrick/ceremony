import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { z } from "zod";
import {
  absorb,
  advance,
  blocked,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  memoryJournal,
  memoryVault,
  of,
  operator,
  retry,
  terminal,
  unsure,
  validate,
  JournalConflict,
  type Ceremony,
  type CeremonyDecl,
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type OutcomeDecl,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { options, withStringValues } from "./support.js";
import { scriptedRuns, unreached, World } from "./world.js";

const everyRun = { runs: options.numRuns };

test("the interpreter survives crashes, lost replies and removals on any well-formed ceremony", async () => {
  await scriptedRuns["any well-formed ceremony"](everyRun);
});

test("any well-formed ceremony with deadlines takes an answer up to its deadline and none from then on", async () => {
  await scriptedRuns["any well-formed ceremony with deadlines"](everyRun);
});

test("the GitHub App ceremony with deadlines does the same", async () => {
  await scriptedRuns["the GitHub App ceremony with deadlines"](everyRun);
});

test("the interpreter survives the same on the GitHub App ceremony from any start", async () => {
  await scriptedRuns["the GitHub App ceremony from any start"](everyRun);
});

test("the scripted runs reached every kind of ending and disturbance", () => {
  assert.deepEqual(unreached(), []);
});

test("a second writer on the same journal is refused", async () => {
  const world = new World(
    withStringValues(githubAppAccess as unknown as Ceremony),
    [5],
    ["target", "app", "installation"],
  );
  await assert.rejects(
    world.journal.append({
      seq: 3,
      kind: "begin",
      work: { kind: "probe", fact: "token" },
    }),
    JournalConflict,
  );
});

const orders = defineCeremony({
  id: "orders",
  title: "orders",
  facts: {
    order: fact({
      description: "An order is placed.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    place: operator({
      description: "Place the order.",
      establishes: ["order"],
      actor: "machine",
      idempotent: false,
      attempts: 3,
      outcomes: { placed: established("Placed.") },
    }),
  },
  goal: ["order"],
}) as unknown as Ceremony;

function signal() {
  let fire = (): void => {};
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire: () => fire() };
}

/**
 * A shop. Call n to place an order is held if `held[n]` is there: `reached`
 * fires when the call arrives, and its order lands when `finish` is fired.
 */
function shop() {
  const held: Record<
    number,
    { reached: ReturnType<typeof signal>; finish: ReturnType<typeof signal> }
  > = {};
  const entries: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const self = {
    clock: 5_000,
    calls: 0,
    placed: [] as string[],
    entries,
    values,
    adapters: {
      probes: {
        order: async () =>
          self.placed.length > 0
            ? { held: true, value: self.placed.at(-1) }
            : { held: false },
      },
      operators: {
        place: async () => {
          const call = self.calls;
          self.calls += 1;
          held[call]?.reached.fire();
          await held[call]?.finish.fired;
          const order = `order-${call}`;
          self.placed.push(order);
          return { outcome: "placed", values: { order } };
        },
      },
    } as never,
    /** Hold call `n`, which has not been made yet. */
    hold: (n: number) => (held[n] = { reached: signal(), finish: signal() }),
    /** One caller, with nothing in common with another but what is stored. */
    call: (journal = memoryJournal(entries), vault = memoryVault(values)) =>
      advance(orders, {
        runId: "run",
        adapters: self.adapters,
        journal,
        vault,
        now: () => self.clock,
      }),
    stored: () => structuredClone({ entries, values }),
  };
  return self;
}

async function untilOf(caller: ReturnType<typeof advance>): Promise<number> {
  const status = await caller;
  assert.equal(status.status, "busy");
  assert.ok(status.status === "busy");
  assert.deepEqual(status, { status: "busy", until: status.until });
  return status.until;
}

test("a second caller while a machine step is in flight is told to wait, and the effect lands once", async () => {
  const s = shop();
  const one = s.hold(0);
  const first = s.call();
  await one.reached.fired;
  const before = s.stored();
  const second = await s.call();
  const after = s.stored();
  one.finish.fire();
  const [ended] = await Promise.allSettled([first]);
  assert.deepEqual(s.placed, ["order-0"], "the order was placed once");
  assert.ok((await untilOf(Promise.resolve(second))) > s.clock);
  assert.deepEqual(after, before);
  assert.deepEqual(ended, {
    status: "fulfilled",
    value: { status: "success", leftBehind: [] },
  });
  // Once the step has ended nobody waits for its lease.
  assert.equal((await s.call()).status, "success");
  assert.equal(s.calls, 1);
});

test("a step is leased until its result is written, not only until its adapter returns", async () => {
  const s = shop();
  const writing = signal();
  const go = signal();
  const inner = memoryJournal(s.entries);
  const first = s.call({
    read: inner.read,
    append: async (entry) => {
      if (entry.kind === "end" && entry.result.kind === "act") {
        writing.fire();
        await go.fired;
      }
      await inner.append(entry);
    },
  });
  await writing.fired;
  const before = s.stored();
  const second = await s.call();
  const after = s.stored();
  go.fire();
  const [ended] = await Promise.allSettled([first]);
  assert.ok((await untilOf(Promise.resolve(second))) > s.clock);
  assert.deepEqual(after, before);
  assert.equal(ended.status, "fulfilled");
  assert.equal(s.calls, 1);
});

test("a lease ends at its moment: a caller just before waits, a caller at it goes on, and the late reply is refused", async () => {
  const s = shop();
  const one = s.hold(0);
  const first = s.call();
  await one.reached.fired;
  const until = await untilOf(s.call());
  s.clock = until - 1;
  assert.equal(await untilOf(s.call()), until);
  assert.equal(s.calls, 1);

  s.clock = until;
  const two = s.hold(1);
  const second = s.call();
  await two.reached.fired;
  // The step the second caller began is leased in its turn.
  const later = await untilOf(s.call());
  assert.ok(later > until);

  // The first caller's reply comes in while the second one's step is out.
  const before = s.entries.slice();
  one.finish.fire();
  await assert.rejects(first, JournalConflict);
  assert.deepEqual(s.entries, before);
  assert.equal(s.values.get("order"), undefined);

  two.finish.fire();
  assert.equal((await second).status, "success");
  assert.equal(s.values.get("order"), "order-1");
  assert.equal(s.calls, 2);
});

test("the lease is in the journal, so a process that knows nothing else keeps to it", async () => {
  const s = shop();
  const one = s.hold(0);
  const first = s.call();
  await one.reached.fired;
  const copy = JSON.parse(JSON.stringify(s.entries)) as JournalEntry[];
  const until = await untilOf(s.call());
  // The first caller is gone from this process; the copy still names its step.
  one.finish.fire();
  assert.equal((await first).status, "success");
  const elsewhere = () => s.call(memoryJournal(copy), memoryVault());
  assert.equal(await untilOf(elsewhere()), until);
  s.clock = until;
  assert.equal((await elsewhere()).status, "success");
  assert.equal(s.calls, 1, "the order was found, not placed again");
});

test("without a clock of its own a run is leased by the time of day", async () => {
  const s = shop();
  const one = s.hold(0);
  const deps = {
    runId: "run",
    adapters: s.adapters,
    journal: memoryJournal(s.entries),
    vault: memoryVault(s.values),
  };
  const first = advance(orders, deps);
  await one.reached.fired;
  const second = await advance(orders, deps);
  one.finish.fire();
  await Promise.allSettled([first]);
  assert.ok((await untilOf(Promise.resolve(second))) > Date.now());
  assert.equal(s.calls, 1);
});

/** One step makes both an account and the badge that rests on it. */
const badges = defineCeremony({
  id: "badges",
  title: "badges",
  facts: {
    account: fact({
      description: "The account is there.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
    badge: fact({
      description: "The badge is there.",
      value: of<string>(),
      requires: ["account"],
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    enrol: operator({
      description: "Make both.",
      establishes: ["account", "badge"],
      actor: "machine",
      idempotent: false,
      attempts: 3,
      outcomes: { enrolled: established("") },
    }),
  },
  goal: ["badge", "account"],
}) as unknown as Ceremony;

/** Enrolment whose first reply is lost, and an account whose probe answers `fails` times with an error. */
async function enrol(fails: number) {
  let enrolled = 0;
  let asked = 0;
  const entries: JournalEntry[] = [];
  const status = await advance(badges, {
    runId: "run",
    journal: memoryJournal(entries),
    vault: memoryVault(),
    adapters: {
      probes: {
        account: async () => {
          if (enrolled === 0) return { held: false };
          asked += 1;
          if (asked <= fails) throw new Error("upstream is down");
          return { held: true, value: "account" };
        },
        badge: async () =>
          enrolled > 0 ? { held: true, value: "badge" } : { held: false },
      },
      operators: {
        enrol: async () => {
          enrolled += 1;
          throw new Error("reply lost");
        },
      },
    } as never,
  });
  return { status, enrolled, asked };
}

test("a probe that fails says nothing about the fact, so its step is not run again", async () => {
  const run = await enrol(1);
  assert.equal(run.enrolled, 1, "the effect landed once");
  assert.equal(run.status.status, "success");
  assert.equal(run.asked, 2);
});

test("a fact whose probe keeps failing ends the run as unobservable, its step run once", async () => {
  const run = await enrol(Infinity);
  assert.equal(run.enrolled, 1, "the effect landed once");
  assert.ok(run.status.status === "failed");
  assert.deepEqual(run.status.failure, {
    kind: "unobservable",
    fact: "account",
  });
});

test("a step is given the values that were found, though the vault drops one before the step begins", async () => {
  const pair = defineCeremony({
    id: "pair",
    title: "pair",
    facts: {
      key: fact({
        description: "",
        value: of<string>(),
        observable: true,
        discoverable: true,
      }),
      file: fact({
        description: "",
        value: of<string>(),
        observable: true,
        discoverable: true,
      }),
    },
    operators: {
      make: operator({
        description: "",
        establishes: ["key"],
        actor: "machine",
        idempotent: false,
        outcomes: { made: established("") },
      }),
      send: operator({
        description: "",
        establishes: ["file"],
        requires: ["key"],
        actor: "machine",
        idempotent: true,
        outcomes: { sent: established("") },
      }),
    },
    goal: ["file"],
  }) as unknown as Ceremony;
  const values = new Map<string, unknown>();
  const inner = memoryVault(values);
  const given: unknown[] = [];
  let made = 0;
  const status = await advance(pair, {
    runId: "run",
    journal: memoryJournal(),
    vault: {
      ...inner,
      get: async (name) => {
        const value = await inner.get(name);
        // Whatever is read once is gone the next time.
        if (name === "key") values.delete(name);
        return value;
      },
    },
    adapters: {
      probes: {
        key: async () =>
          made > 0 ? { held: true, value: "k" } : { held: false },
        file: async () => ({ held: false }),
      },
      operators: {
        make: async () => {
          made += 1;
          return { outcome: "made", values: { key: "k" } };
        },
        send: async (context: { values: { key: unknown } }) => {
          given.push(context.values.key);
          return { outcome: "sent", values: { file: "f" } };
        },
      },
    } as never,
  });
  assert.equal(status.status, "success");
  assert.deepEqual(given, ["k"]);
  assert.equal(made, 1);
});

/** A key only its maker's reply carries, and a file sent with it. */
const sending = defineCeremony({
  id: "sending",
  title: "sending",
  facts: {
    key: fact({ description: "", value: of<string>() }),
    file: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["key"],
      actor: "machine",
      idempotent: false,
      outcomes: { made: established("") },
    }),
    send: operator({
      description: "",
      establishes: ["file"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      outcomes: { sent: established(""), badKey: invalidates(["key"], "") },
    }),
  },
  goal: ["file"],
}) as unknown as Ceremony;

test("a caller that comes to finish changes already made does not make them again over a later caller's", async () => {
  const journal = memoryJournal();
  const values = new Map<string, unknown>([["key", "old"]]);
  const inner = memoryVault(values);
  const sent: unknown[] = [];
  let clock = 0;
  let made = 0;
  const signal = () => {
    let fire = (): void => {};
    const fired = new Promise<void>((resolve) => (fire = resolve));
    return { fired, fire: () => fire() };
  };
  const isStage = (name: string): boolean => name.startsWith("#staged:");
  const call = (vault: Partial<Vault> = {}) =>
    advance(sending, {
      runId: "run",
      journal,
      vault: { ...inner, ...vault },
      now: () => clock,
      adapters: {
        probes: { file: async () => ({ held: false }) },
        operators: {
          make: async () => {
            made += 1;
            return { outcome: "made", values: { key: `k${made}` } };
          },
          send: async (context: { values: { key: string } }) => {
            sent.push(context.values.key);
            return context.values.key === "old"
              ? { outcome: "badKey" }
              : { outcome: "sent", values: { file: "f" } };
          },
        },
      } as never,
    });

  // The first drops the bad key and dies once it has cleared the stage away.
  // It is within its lease all along.
  const firstIsLast = signal();
  const secondLooked = signal();
  const cleared = signal();
  void call({
    delete: async (name, ...rest) => {
      const last = isStage(name) && !values.has("key");
      if (last) {
        firstIsLast.fire();
        await secondLooked.fired;
      }
      const done = await inner.delete(name, ...rest);
      if (last) {
        cleared.fire();
        await new Promise(() => {});
      }
      return done;
    },
  });
  await firstIsLast.fired;

  // The second saw the stage just before, and reads the clock once the lease
  // is over. It may stop at its first change to the key.
  const changing = signal();
  const goOn = signal();
  let looked = false;
  const second = call({
    get: async (name) => {
      const value = await inner.get(name);
      if (isStage(name) && !looked) {
        looked = true;
        assert.notEqual(value, undefined);
        secondLooked.fire();
        await cleared.fired;
        clock = 60_000;
      }
      return value;
    },
    delete: async (name, ...rest) => {
      if (name === "key") {
        changing.fire();
        await goOn.fired;
      }
      return inner.delete(name, ...rest);
    },
  });
  await Promise.race([changing.fired, second]);
  await Promise.allSettled([call()]);
  goOn.fire();
  await Promise.allSettled([second]);

  clock = 180_000;
  assert.equal((await call()).status, "success");
  assert.deepEqual(sent, ["old", "k1"]);
  assert.equal(made, 1);
  assert.equal(values.get("key"), "k1");
});

test("an answer to a request that is not open changes nothing", async () => {
  const ceremony = githubAppAccess as unknown as Ceremony;
  const entries: JournalEntry[] = [];
  const journal: Journal = {
    read: async () => entries.slice(),
    append: async (entry) => {
      entries.push(entry);
    },
  };
  const deps = {
    runId: "run",
    adapters: {
      probes: new Proxy({}, { get: () => async () => ({ held: false }) }),
      operators: {},
    } as never,
    journal,
    vault: memoryVault(),
  };
  const first = await advance(ceremony, deps);
  assert.equal(first.status, "awaiting");
  const length = entries.length;
  const again = await advance(ceremony, deps, {
    requestId: "run:chooseTarget:0",
    outcome: "chosen",
    values: { target: { login: "octo", kind: "User" } },
  });
  assert.deepEqual(again, first);
  assert.equal(entries.length, length);
});

const AFTER = 600;

interface Asking {
  readonly expired?: OutcomeDecl;
  readonly idempotent?: boolean;
  /** Whether a probe can see the order. Without one only the reply tells. */
  readonly observable?: boolean;
  readonly expires?: { readonly after: number; readonly outcome: string };
}

/** A person places an order, and a receipt is fetched for it. */
const askingDecl = ({
  expired = unsure("The order may have been placed anyway."),
  idempotent = false,
  observable = true,
  expires = { after: AFTER, outcome: "expired" },
}: Asking = {}): CeremonyDecl =>
  ({
    id: "asking",
    title: "asking",
    facts: {
      order: fact({
        description: "An order is placed.",
        value: of<string>(z.string()),
        observable,
        discoverable: observable,
      }),
      receipt: fact({
        description: "The receipt is held.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      place: operator({
        description: "Ask the person to place the order.",
        establishes: ["order"],
        actor: "human",
        idempotent,
        attempts: 3,
        outcomes: {
          placed: established("Placed."),
          expired,
        } as Record<string, OutcomeDecl>,
        interface: {
          title: "Place the order",
          body: "",
          actions: [
            {
              id: "place",
              label: "Place",
              outcome: "placed",
              emphasis: "primary",
            },
          ],
        },
        expires,
      }),
      fetch: operator({
        description: "Fetch the receipt.",
        establishes: ["receipt"],
        requires: ["order"],
        actor: "machine",
        idempotent: true,
        outcomes: { fetched: established("Fetched.") },
      }),
    },
    goal: ["receipt"],
  }) as unknown as CeremonyDecl;

const asking = (options?: Asking): Ceremony =>
  defineCeremony(askingDecl(options) as never) as unknown as Ceremony;

type Awaiting = Extract<RunStatus, { status: "awaiting" }>;

function awaiting(status: RunStatus): Awaiting {
  assert.ok(status.status === "awaiting", `the run is ${status.status}`);
  return status;
}

/** A host that keeps a run of `ceremony`, and the shop the orders go to. */
function host(ceremony: Ceremony) {
  const entries: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const self = {
    clock: 5_000,
    entries,
    values,
    /** What the shop has on its books, whoever was told. */
    order: undefined as string | undefined,
    /** Order probes that fail before one answers. */
    down: 0,
    call: (answer?: HumanAnswer, journal = memoryJournal(entries)) =>
      advance(
        ceremony,
        {
          runId: "run",
          journal,
          vault: memoryVault(values),
          now: () => self.clock,
          adapters: {
            probes: {
              order: async () => {
                if (self.down > 0) {
                  self.down -= 1;
                  throw new Error("the shop is down");
                }
                return self.order === undefined
                  ? { held: false }
                  : { held: true, value: self.order };
              },
              receipt: async () => ({ held: false }),
            },
            operators: {
              fetch: async () => ({
                outcome: "fetched",
                values: { receipt: "receipt" },
              }),
            },
          } as never,
        },
        answer,
      ),
    stored: () => structuredClone({ entries, values }),
    /** How each asking of the person ended, in order. */
    ends: () =>
      entries.flatMap((entry) =>
        entry.kind === "end" &&
        entry.result.kind === "act" &&
        entry.result.operator === "place"
          ? [entry.result.outcome]
          : [],
      ),
    asked: () =>
      entries.filter(
        (entry) =>
          entry.kind === "begin" &&
          entry.work.kind === "act" &&
          entry.work.operator === "place",
      ).length,
  };
  return self;
}

const placed = (status: Awaiting, order = "mine"): HumanAnswer => ({
  requestId: status.request.requestId,
  outcome: "placed",
  values: { order },
});

test("an open request says when it closes, and a process that knows only the journal says the same", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  assert.equal(open.wakeAt, 5_000 + AFTER);
  assert.deepEqual(open, {
    status: "awaiting",
    request: open.request,
    wakeAt: 5_000 + AFTER,
  });
  h.clock += AFTER - 1;
  const copy = JSON.parse(JSON.stringify(h.entries)) as JournalEntry[];
  assert.deepEqual(await h.call(undefined, memoryJournal(copy)), open);
  assert.deepEqual(copy, h.entries);
});

test("without a clock of its own a request closes by the time of day", async () => {
  const before = Date.now();
  const status = awaiting(
    await advance(asking(), {
      runId: "run",
      journal: memoryJournal(),
      vault: memoryVault(),
      adapters: {
        probes: {
          order: async () => ({ held: false }),
          receipt: async () => ({ held: false }),
        },
        operators: {},
      } as never,
    }),
  );
  const wakeAt = status.wakeAt as number;
  assert.ok(wakeAt >= before + AFTER, `wakes at ${wakeAt}`);
  assert.ok(wakeAt <= Date.now() + AFTER, `wakes at ${wakeAt}`);
});

test("a request that declares no deadline names no moment and stays open", async () => {
  const decl = askingDecl();
  const { expires: _, ...place } = decl.operators.place as unknown as Record<
    string,
    unknown
  >;
  const h = host(
    defineCeremony({
      ...decl,
      operators: { ...decl.operators, place },
    } as never) as unknown as Ceremony,
  );
  const open = awaiting(await h.call());
  assert.deepEqual(Object.keys(open).sort(), ["request", "status"]);
  h.clock = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(await h.call(), open);
  assert.equal((await h.call(placed(open))).status, "success");
});

test("an answer one tick before the deadline is taken", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  h.clock = 5_000 + AFTER - 1;
  assert.deepEqual(await h.call(placed(open)), {
    status: "success",
    leftBehind: [],
  });
  assert.equal(h.values.get("order"), "mine");
  assert.deepEqual(h.ends(), ["placed"]);
});

for (const [when, late] of [
  ["exactly at", 0],
  ["one tick after", 1],
  ["long after", 1_000_000],
] as const) {
  test(`an answer ${when} the deadline is ignored: the run records the declared ending and asks anew`, async () => {
    const h = host(asking());
    const open = awaiting(await h.call());
    h.clock = 5_000 + AFTER + late;
    const next = awaiting(await h.call(placed(open)));
    assert.deepEqual(h.ends(), ["expired"]);
    assert.equal(h.values.get("order"), undefined);
    assert.ok(!JSON.stringify([...h.values]).includes("mine"));
    assert.notEqual(next.request.requestId, open.request.requestId);
    assert.equal(next.request.attempt, 2);
    // A full period, from the moment this one was opened.
    assert.equal(next.wakeAt, h.clock + AFTER);
    // The late answer again, now that another request is open.
    const before = h.stored();
    assert.deepEqual(await h.call(placed(open)), next);
    assert.deepEqual(h.stored(), before);
    assert.equal((await h.call(placed(next, "second"))).status, "success");
    assert.equal(h.values.get("order"), "second");
  });
}

test("whatever comes in from the deadline on, the ending is the declared one", async () => {
  const journals: JournalEntry[][] = [];
  const answers: ((id: string) => HumanAnswer | undefined)[] = [
    () => undefined,
    (requestId) => ({ requestId, outcome: "placed", values: { order: "x" } }),
    (requestId) => ({ requestId, action: "place", values: { order: "x" } }),
    (requestId) => ({ requestId, action: "not offered" }),
    (requestId) => ({ requestId, outcome: "not declared" }),
    () => ({ requestId: "run:place:0", outcome: "placed" }),
  ];
  for (const answer of answers) {
    const h = host(asking());
    const open = awaiting(await h.call());
    h.clock = open.wakeAt ?? 5_000 + AFTER;
    awaiting(await h.call(answer(open.request.requestId)));
    assert.deepEqual(h.ends(), ["expired"]);
    // Leases and stages name the caller, which differs from call to call.
    journals.push(
      JSON.parse(
        JSON.stringify(h.entries).replace(
          /[0-9a-f]{8}(-[0-9a-f]{4,12}){4}/g,
          "",
        ),
      ),
    );
  }
  for (const journal of journals) assert.deepEqual(journal, journals[0]);
});

test("a late answer does not revive a run its deadline ended", async () => {
  for (const wakeFirst of [true, false]) {
    const h = host(
      asking({
        idempotent: true,
        expired: terminal("timed-out", "Nobody answered in time."),
      }),
    );
    const open = awaiting(await h.call());
    h.clock = 5_000 + AFTER;
    const over = await h.call(wakeFirst ? undefined : placed(open));
    assert.deepEqual(over, {
      status: "failed",
      failure: {
        kind: "terminal",
        reason: "timed-out",
        operator: "place",
        outcome: "expired",
      },
      leftBehind: [],
    });
    const before = h.stored();
    assert.deepEqual(await h.call(placed(open)), over);
    assert.deepEqual(h.stored(), before);
    assert.equal(h.values.size, 0);
  }
});

test("a host that wakes a run early changes nothing", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  const before = h.stored();
  for (const at of [5_000, 5_001, 5_000 + AFTER - 1]) {
    h.clock = at;
    assert.deepEqual(await h.call(), open);
    assert.deepEqual(h.stored(), before);
  }
  h.clock = 5_000 + AFTER;
  awaiting(await h.call());
  assert.deepEqual(h.ends(), ["expired"]);
});

test("a host that wakes a run twice at its deadline spends one attempt", async () => {
  const h = host(asking());
  h.clock = awaiting(await h.call()).wakeAt ?? 5_000 + AFTER;
  const next = awaiting(await h.call());
  const before = h.stored();
  assert.deepEqual(await h.call(), next);
  assert.deepEqual(h.stored(), before);
  assert.deepEqual(h.ends(), ["expired"]);
  assert.equal(next.request.attempt, 2);
});

test("two callers that wake a run at the same moment spend one attempt", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  h.clock = 5_000 + AFTER;
  const both = await Promise.allSettled([h.call(), h.call(placed(open))]);
  for (const one of both) {
    if (one.status === "rejected") {
      assert.ok(one.reason instanceof JournalConflict, String(one.reason));
    }
  }
  assert.ok(both.some((one) => one.status === "fulfilled"));
  const next = awaiting(await h.call());
  assert.deepEqual(h.ends(), ["expired"]);
  assert.equal(next.request.attempt, 2);
  assert.equal(h.asked(), 2);
  assert.equal(h.values.get("order"), undefined);
});

test("an answer taken in time stands though the deadline passes while it is written", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  h.clock = 5_000 + AFTER - 1;
  const writing = signal();
  const go = signal();
  const inner = memoryJournal(h.entries);
  const first = h.call(placed(open), {
    read: inner.read,
    append: async (entry) => {
      if (entry.kind === "end" && entry.result.kind === "act") {
        writing.fire();
        await go.fired;
      }
      await inner.append(entry);
    },
  });
  await writing.fired;
  h.clock = 5_000 + AFTER;
  // The host's wake-up finds the answer and finishes it.
  const second = await h.call();
  go.fire();
  await assert.rejects(first, JournalConflict);
  assert.equal(second.status, "success");
  assert.deepEqual(h.ends(), ["placed"]);
  assert.equal(h.values.get("order"), "mine");
});

test("a run nobody answers ends by its wake-ups alone", async () => {
  const h = host(asking());
  let status = await h.call();
  let wakes = 0;
  while (status.status === "awaiting") {
    assert.ok(wakes < 3, "the run goes on asking");
    assert.ok(status.wakeAt !== undefined, "nothing says when to wake");
    h.clock = status.wakeAt;
    wakes += 1;
    status = await h.call();
  }
  assert.equal(wakes, 3);
  assert.deepEqual(h.ends(), ["expired", "expired", "expired"]);
  assert.ok(status.status === "failed");
  assert.deepEqual(status.failure, {
    kind: "unreachable",
    missing: ["receipt"],
    blocked: [{ operator: "place", because: "gave up after 3 attempts" }],
  });
});

test("an expired hand-off that may still take effect is not asked for again where no probe can settle it", async () => {
  const h = host(asking({ observable: false }));
  const open = awaiting(await h.call());
  h.clock = 5_000 + AFTER;
  const over = await h.call(placed(open));
  assert.deepEqual(over, {
    status: "failed",
    failure: {
      kind: "unreachable",
      missing: ["receipt"],
      blocked: [
        {
          operator: "place",
          because: "its last attempt may still take effect",
        },
      ],
    },
    leftBehind: ["place"],
  });
  assert.equal(h.asked(), 1);
});

test("an expired hand-off is asked for again only once a probe has found nothing came of it", async () => {
  const h = host(asking());
  awaiting(await h.call());
  h.clock = 5_000 + AFTER;
  h.down = 2;
  const from = h.entries.length;
  awaiting(await h.call());
  const since = h.entries.slice(from).flatMap((entry) => {
    if (entry.kind === "claim") return [];
    if (entry.kind === "begin") {
      return entry.work.kind === "act" ? [`ask ${entry.work.operator}`] : [];
    }
    if (entry.result.kind === "act") return [entry.result.outcome];
    return entry.result.kind === "probe"
      ? [`${entry.result.fact} ${entry.result.result}`]
      : [];
  });
  assert.deepEqual(since, [
    "expired",
    "order error",
    "order error",
    "order absent",
    "ask place",
  ]);
});

test("what a person did behind an expired request is found, not asked for again", async () => {
  const h = host(asking());
  const open = awaiting(await h.call());
  h.order = "theirs";
  h.clock = 5_000 + AFTER;
  assert.equal((await h.call(placed(open, "claimed"))).status, "success");
  assert.deepEqual(h.ends(), ["expired"]);
  assert.equal(h.asked(), 1);
  assert.equal(h.values.get("order"), "theirs");
});

test("a deadline is refused where it could not be kept or would say what the clock cannot know", () => {
  const refused = (decl: CeremonyDecl): string[] =>
    validate(decl)
      .issues.filter((issue) => issue.severity === "error")
      .map((issue) => `${issue.rule} ${issue.subject}`);
  const only = ["deadline operator place"];

  assert.deepEqual(refused(askingDecl()), []);
  assert.deepEqual(
    refused(askingDecl({ expires: { after: 1, outcome: "expired" } })),
    [],
  );
  for (const after of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "600" as never]) {
    assert.deepEqual(
      refused(askingDecl({ expires: { after, outcome: "expired" } })),
      only,
      `after ${after}`,
    );
  }
  for (const outcome of ["nothing-declared", "toString", "placed"]) {
    assert.deepEqual(
      refused(askingDecl({ expires: { after: AFTER, outcome } })),
      only,
      `outcome ${outcome}`,
    );
  }

  // The person may still act. Where acting twice is not harmless, only
  // "unsure" keeps the step from being asked for again unsettled.
  for (const expired of [retry(""), blocked(""), terminal("over", "")]) {
    assert.deepEqual(refused(askingDecl({ expired })), only);
    assert.deepEqual(refused(askingDecl({ expired, idempotent: true })), []);
  }
  assert.deepEqual(refused(askingDecl({ idempotent: true })), []);

  // The clock says nothing about whether a fact still holds.
  const decl = askingDecl({ idempotent: true });
  const basket = {
    ...decl,
    facts: {
      ...decl.facts,
      basket: fact({
        description: "",
        volatile: true,
        observable: true,
        given: true,
      }),
    },
    operators: {
      ...decl.operators,
      place: {
        ...decl.operators.place,
        requires: ["basket"],
        outcomes: {
          placed: established(""),
          expired: invalidates(["basket"], ""),
        },
      },
    },
  } as unknown as CeremonyDecl;
  assert.deepEqual(refused(basket), only);

  // A machine step has a lease, not a deadline.
  const machine = {
    ...askingDecl(),
    operators: {
      ...askingDecl().operators,
      fetch: {
        ...askingDecl().operators.fetch,
        outcomes: { fetched: established(""), late: unsure("") },
        expires: { after: AFTER, outcome: "late" },
      },
    },
  } as unknown as CeremonyDecl;
  assert.deepEqual(refused(machine), ["deadline operator fetch"]);
});

test("the model checker plays an expiry like any other declared ending", () => {
  const ceremony = asking({ observable: false });
  assert.deepEqual(ceremony.operators.place?.expires, {
    after: AFTER,
    outcome: "expired",
  });
  const sound = check(ceremony);
  assert.equal(sound.complete, true);
  assert.deepEqual(sound.violations, []);
  assert.deepEqual(sound.outcomesUnseen, []);

  // A controller that asks again at once can leave two orders.
  const asksAgain = check(ceremony, {
    controller: {
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        if (observation.kind !== "act") return next;
        const op = compiled.operators[observation.op];
        return (next.attempts[observation.op] ?? 0) >= (op?.attempts ?? 0)
          ? next
          : { ...next, blocked: next.blocked & ~(1 << observation.op) };
      },
    },
  });
  const found = asksAgain.violations.find(
    (violation) => violation.property === "no-duplicate-effect",
  );
  assert.ok(found, "two orders were not reported");
  assert.ok(
    found.trace.some((step) => step.startsWith("place: expired")),
    found.trace.join("\n"),
  );
});

test("declarations the interpreter cannot honour are refused before any run", () => {
  const broken: CeremonyDecl = {
    id: "broken",
    title: "broken",
    facts: {},
    operators: {},
    goal: [],
  };
  assert.throws(() => defineCeremony(broken as never), /at least one goal/);
});

/** A price only its maker's reply carries, shown to the person who approves it. */
const approving = (idempotent: boolean) =>
  defineCeremony({
    id: "approving",
    title: "approving",
    facts: {
      price: fact({ description: "", value: of<string>(), longest: 20 }),
      payment: fact({
        description: "",
        value: of<string>(z.string()),
        observable: true,
        discoverable: true,
      }),
    },
    operators: {
      quote: operator({
        description: "",
        establishes: ["price"],
        actor: "machine",
        idempotent: true,
        outcomes: { quoted: established("") },
      }),
      approve: operator({
        description: "",
        establishes: ["payment"],
        requires: ["price"],
        actor: "human",
        idempotent,
        outcomes: { approved: established("") },
        interface: {
          title: "Approve",
          body: "The price is below.",
          shows: ["price"],
          actions: [
            {
              id: "approve",
              label: "Approve",
              outcome: "approved",
              emphasis: "primary",
            },
          ],
        },
      }),
    },
    goal: ["payment"],
  }) as unknown as Ceremony;

/** A run of `approving` that has just opened its page. */
async function opened(idempotent: boolean) {
  const values = new Map<string, unknown>();
  let quotes = 0;
  const deps = {
    runId: "run",
    journal: memoryJournal(),
    vault: memoryVault(values),
    adapters: {
      probes: { payment: async () => ({ held: false }) },
      operators: {
        quote: async () => {
          quotes += 1;
          return { outcome: "quoted", values: { price: `price ${quotes}` } };
        },
      },
    } as never,
  };
  const call = (answer?: HumanAnswer) =>
    advance(approving(idempotent), deps, answer);
  const page = await call();
  assert.ok(page.status === "awaiting");
  assert.deepEqual(page.request.shows, { price: "price 1" });
  return { values, call, page };
}

test("a page shown again shows what it did when it opened, though the vault has dropped the value", async () => {
  for (const idempotent of [true, false]) {
    const { values, call, page } = await opened(idempotent);
    values.delete("price");
    for (let time = 0; time < 3; time += 1) {
      assert.deepEqual(await call(), page);
    }
    const done = await call({
      requestId: page.request.requestId,
      action: "approve",
      values: { payment: "paid" },
    });
    assert.equal(done.status, "success");
    // Nothing the page showed is kept once it is closed.
    assert.deepEqual([...values], [["payment", "paid"]]);
  }
});

test("a page is never shown without a value, though the vault has dropped everything", async () => {
  const { values, call } = await opened(true);
  values.clear();
  const again = await call();
  assert.ok(again.status === "awaiting", again.status);
  assert.match(String(again.request.shows.price), /^price \d$/);
  const done = await call({
    requestId: again.request.requestId,
    action: "approve",
    values: { payment: "paid" },
  });
  assert.equal(done.status, "success");
});

/** What the shop of `resting` answers: an outcome, and more that an adapter may say. */
interface Said {
  readonly outcome: string;
  readonly retryAfter?: unknown;
}
const slow = (retryAfter?: unknown): Said => ({ outcome: "slow", retryAfter });
const fetched: Said = { outcome: "fetched" };

/** A run that fetches a receipt from a shop that may ask to be left alone. */
function resting(
  answers: readonly Said[],
  { attempts = 3, post = false }: { attempts?: number; post?: boolean } = {},
) {
  const ceremony = defineCeremony({
    id: "resting",
    title: "resting",
    facts: {
      receipt: fact({
        description: "The receipt is held.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      fetch: operator({
        description: "Fetch the receipt.",
        establishes: ["receipt"],
        actor: "machine",
        idempotent: true,
        attempts,
        outcomes: {
          fetched: established("Fetched."),
          slow: retry("The shop asked the caller to slow down."),
          lost: unsure("Nobody knows."),
        },
      }),
      ...(post
        ? {
            post: operator({
              description: "Have the receipt sent.",
              establishes: ["receipt"],
              actor: "machine",
              idempotent: true,
              cost: 50,
              outcomes: { posted: established("Posted.") },
            }),
          }
        : {}),
    },
    goal: ["receipt"],
  } as never) as unknown as Ceremony;
  const entries: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const self = {
    clock: 5_000,
    entries,
    values,
    /** When each step was called, which it was, and with what key. */
    calls: [] as { at: number; id: string; attempt: number; key: string }[],
    probes: 0,
    /** How long the shop takes to answer. */
    takes: 0,
    call: (journal = memoryJournal(entries)) =>
      advance(ceremony, {
        runId: "run",
        journal,
        vault: memoryVault(values),
        now: () => self.clock,
        adapters: {
          probes: {
            receipt: async () => {
              self.probes += 1;
              return { held: false };
            },
          },
          operators: new Proxy(
            {},
            {
              get:
                (_, id: string) =>
                async (context: {
                  attempt: number;
                  idempotencyKey: string;
                }) => {
                  self.calls.push({
                    at: self.clock,
                    id,
                    attempt: context.attempt,
                    key: context.idempotencyKey,
                  });
                  self.clock += self.takes;
                  const values = { receipt: "receipt" };
                  if (id === "post") return { outcome: "posted", values };
                  const said = answers[self.calls.length - 1] ?? fetched;
                  return said.outcome === "fetched"
                    ? { ...said, values }
                    : said;
                },
            },
          ),
        } as never,
      }),
  };
  return self;
}

test("a step whose provider asks to be left alone is called again at that moment and not before", async () => {
  const h = resting([slow(AFTER), slow(7), fetched]);
  h.takes = 500;
  // Counted from the answer, not from the call.
  const wakeAt = 5_500 + AFTER;
  const waiting = { status: "waiting", wakeAt };
  assert.deepEqual(await h.call(), waiting);
  const before = structuredClone([h.entries, h.values, h.calls, h.probes]);
  for (const at of [5_500, 5_501, wakeAt - 1]) {
    h.clock = at;
    // Any process may be the one that is called, and knows only the journal.
    const copy = JSON.parse(JSON.stringify(h.entries)) as JournalEntry[];
    assert.deepEqual(await h.call(memoryJournal(copy)), waiting);
    assert.deepEqual(copy, h.entries);
    assert.deepEqual([h.entries, h.values, h.calls, h.probes], before);
  }
  h.clock = wakeAt;
  assert.deepEqual(await h.call(), {
    status: "waiting",
    wakeAt: wakeAt + 507,
  });
  h.clock = wakeAt + 1_000_000;
  assert.deepEqual(await h.call(), { status: "success", leftBehind: [] });
  assert.deepEqual(
    h.calls.map(({ at, attempt }) => ({ at, attempt })),
    [
      { at: 5_000, attempt: 1 },
      { at: wakeAt, attempt: 2 },
      { at: wakeAt + 1_000_000, attempt: 3 },
    ],
  );
  assert.equal(new Set(h.calls.map(({ key }) => key)).size, 1);
});

test("two callers that wake a waiting run at once call its provider once", async () => {
  const h = resting([slow(AFTER)]);
  await h.call();
  h.clock = 5_000 + AFTER;
  await Promise.allSettled([h.call(), h.call()]);
  assert.equal((await h.call()).status, "success");
  assert.equal(h.calls.length, 2);
});

test("a rest that is no positive whole number of milliseconds is none", async () => {
  const unusable = [undefined, 0, -1, 1.5, NaN, Infinity, "60000", null, {}];
  for (const retryAfter of unusable) {
    const h = resting([slow(retryAfter)]);
    assert.deepEqual(
      await h.call(),
      { status: "success", leftBehind: [] },
      String(retryAfter),
    );
    assert.equal(h.calls.length, 2);
  }
});

test("only a retry makes a run wait", async () => {
  for (const outcome of ["fetched", "lost", "not declared"]) {
    const h = resting([{ outcome, retryAfter: AFTER }]);
    assert.equal((await h.call()).status, "success", outcome);
  }
});

test("a run does not wait for a step that it will not call again", async () => {
  const over = resting([slow(AFTER), slow(AFTER)], { attempts: 2 });
  assert.equal((await over.call()).status, "waiting");
  over.clock += AFTER;
  assert.deepEqual(await over.call(), {
    status: "failed",
    failure: {
      kind: "unreachable",
      missing: ["receipt"],
      blocked: [{ operator: "fetch", because: "gave up after 2 attempts" }],
    },
    leftBehind: [],
  });

  const other = resting([slow(AFTER)], { attempts: 1, post: true });
  assert.equal((await other.call()).status, "success");
  assert.deepEqual(
    other.calls.map(({ at, id }) => ({ at, id })),
    [
      { at: 5_000, id: "fetch" },
      { at: 5_000, id: "post" },
    ],
  );
});
