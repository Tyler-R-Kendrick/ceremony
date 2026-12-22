import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  advance,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  JournalConflict,
  type Ceremony,
  type CeremonyDecl,
  type Journal,
  type JournalEntry,
} from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { options, wellFormedDecl, withStringValues } from "./support.js";
import { runAndCheck, tally, World } from "./world.js";

const script = fc.array(fc.nat({ max: 1_000 }), {
  minLength: 40,
  maxLength: 40,
});

test("the interpreter survives crashes, lost replies and removals on any well-formed ceremony", async () => {
  await fc.assert(
    fc.asyncProperty(wellFormedDecl, script, async (decl, choices) => {
      const ceremony = defineCeremony(decl as never) as unknown as Ceremony;
      await runAndCheck(ceremony, choices, []);
    }),
    { ...options, includeErrorInReport: true },
  );
});

test("the interpreter survives the same on the GitHub App ceremony from any start", async () => {
  // The scripted world makes up string values; only the shape is under test.
  const ceremony = withStringValues(githubAppAccess as unknown as Ceremony);
  const starts = [
    [],
    ["target"],
    ["target", "appConfig"],
    ["target", "app"],
    ["target", "app", "installation"],
    ["target", "app", "installation", "token"],
  ];
  await fc.assert(
    fc.asyncProperty(
      script,
      fc.constantFrom(...starts),
      async (choices, start) => {
        await runAndCheck(ceremony, choices, start);
      },
    ),
    { ...options, numRuns: options.numRuns * 3, includeErrorInReport: true },
  );
});

test("the scripted runs reached every kind of ending and disturbance", () => {
  for (const [kind, count] of Object.entries(tally)) {
    assert.ok(count > 0, `no run exercised "${kind}"`);
  }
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
