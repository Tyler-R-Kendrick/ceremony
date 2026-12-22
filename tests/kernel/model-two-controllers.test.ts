/**
 * Two controllers on one journal. A machine step belongs to the caller whose
 * lease for it runs, so no call of a step may start while that step is in
 * flight under another caller's lease ("one-owner"). A call that is still out
 * when its lease ends belongs to nobody: its reply is refused and its effect
 * may land late, like that of any lost reply.
 *
 * What the checker takes for this:
 *
 * - `CheckOptions.controllers`, 1 or 2 (default 1), repeated in
 *   `CheckResult.bounds.controllers`. With 2, a second caller may come at any
 *   moment, both may have read the same journal, and time may pass between a
 *   step's begin entry, its call and its reply.
 * - `Controller.takesOver(lease, now)`: a caller finds work begun under this
 *   lease and goes on as if that caller were gone. `Controller.starts(lease,
 *   now)`: the caller that began a step under this lease makes its call. Both
 *   are optional and default to the rules `advance` itself uses.
 * - `CheckOptions.journal.accepts(seq, length)`: whether a journal with
 *   `length` entries takes an entry written for position `seq`. The default is
 *   the contract of `Journal.append`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  absorb,
  advance,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  LEASE_MS,
  memoryJournal,
  memoryVault,
  of,
  operator,
  retry,
  unsure,
  type Ceremony,
  type CheckResult,
  type Journal,
  type JournalEntry,
  type Lease,
} from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { options, wellFormedDecl } from "./support.js";

/** The whole effect can be found by a probe. */
const order = defineCeremony({
  id: "order",
  title: "order",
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
      attempts: 4,
      outcomes: {
        placed: established("Placed."),
        timedOut: unsure("No reply."),
        busy: retry("Try again."),
      },
    }),
  },
  goal: ["order"],
}) as unknown as Ceremony;

/** Creating the app gives a key that only the reply carries. */
const appWithKey = defineCeremony({
  id: "app-with-key",
  title: "app with key",
  facts: {
    app: fact({
      description: "The app exists.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
    key: fact({ description: "Its key is held.", value: of<string>() }),
    token: fact({
      description: "A token is held.",
      value: of<string>(),
      observable: true,
    }),
  },
  operators: {
    create: operator({
      description: "Create the app.",
      establishes: ["app", "key"],
      actor: "machine",
      idempotent: false,
      attempts: 4,
      outcomes: {
        created: established("Created."),
        timedOut: unsure("No reply."),
      },
    }),
    mint: operator({
      description: "Mint a token.",
      establishes: ["token"],
      requires: ["app", "key"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        minted: established("Minted."),
        revoked: invalidates(["key"], "The key no longer works."),
      },
    }),
  },
  goal: ["token"],
}) as unknown as Ceremony;

function endingsOf(result: CheckResult): string[] {
  return result.endings.map((ending) => ending.key);
}

/** Two controllers were played, and they found nothing one does not. */
function assertSafe(two: CheckResult, one: CheckResult): void {
  assert.equal(two.bounds.controllers, 2);
  assert.equal(two.complete, true);
  assert.deepEqual(
    two.violations.map(({ property, message }) => `${property}: ${message}`),
    [],
  );
  // To the run, a caller that was given up on is a lost reply. So a second
  // controller adds ways to get somewhere, and nowhere new to end.
  assert.deepEqual(endingsOf(two), endingsOf(one));
  assert.deepEqual(two.outcomesUnseen, one.outcomesUnseen);
}

for (const ceremony of [order, appWithKey]) {
  test(`two controllers on "${ceremony.id}" keep every property and end where one does`, () => {
    const one = check(ceremony);
    const two = check(ceremony, { controllers: 2 });
    assertSafe(two, one);
    assert.ok(two.states > one.states, `${two.states}, ${one.states}`);
  });
}

test("two controllers on the GitHub App ceremony keep every property", () => {
  const ceremony = githubAppAccess as unknown as Ceremony;
  const bounds = { faultDepth: 2 };
  assertSafe(
    check(ceremony, { ...bounds, controllers: 2 }),
    check(ceremony, bounds),
  );
});

test("one controller is what the checker plays unless it is asked for two", () => {
  const plain = check(order);
  assert.equal(plain.bounds.controllers, 1);
  assert.deepEqual(check(order, { controllers: 1 }), plain);
});

test("two controllers on any well-formed ceremony keep every property and end where one does", () => {
  let checked = 0;
  let withMachineSteps = 0;
  fc.assert(
    fc.property(wellFormedDecl, (decl) => {
      const ceremony = defineCeremony(decl as never) as unknown as Ceremony;
      const bounds = { faultDepth: 2, maxStates: 400_000 };
      const one = check(ceremony, bounds);
      const two = check(ceremony, { ...bounds, controllers: 2 });
      fc.pre(one.complete && two.complete);
      assertSafe(two, one);
      checked += 1;
      if (
        one.operatorsUsed.some((id) => decl.operators[id]?.actor === "machine")
      ) {
        withMachineSteps += 1;
      }
    }),
    options,
  );
  // The runs in which a lease matters at all.
  assert.ok(checked > 0 && withMachineSteps * 4 > checked);
});

/**
 * Each guard taken out, or off by one instant. All of them let a second call
 * of a step start while the first is in flight under its lease.
 */
const always = () => true;
const broken: readonly {
  readonly what: string;
  readonly options: Parameters<typeof check>[1];
}[] = [
  {
    what: "a caller that takes a step in flight for a crash",
    options: { controller: { decide, absorb, takesOver: always } },
  },
  {
    what: "a caller that takes a step over one instant before its lease ends",
    options: {
      controller: {
        decide,
        absorb,
        takesOver: (lease: Lease, now: number) => now >= lease.until - 1,
      },
    },
  },
  {
    what: "a caller that makes its call however late it is",
    options: { controller: { decide, absorb, starts: always } },
  },
  {
    what: "a caller that still makes its call at the instant its lease ends",
    options: {
      controller: {
        decide,
        absorb,
        starts: (lease: Lease, now: number) => now <= lease.until,
      },
    },
  },
  {
    what: "a journal that takes an entry written for a place already filled",
    options: {
      journal: { accepts: (seq: number, length: number) => seq <= length },
    },
  },
];

for (const { what, options: fault } of broken) {
  test(`${what} breaks "one-owner"`, () => {
    for (const [ceremony, step] of [
      [order, "place"],
      [appWithKey, "create"],
    ] as const) {
      const result = check(ceremony, {
        ...fault,
        controllers: 2,
        worlds: [[]],
      });
      const found = result.violations.find(
        (violation) => violation.property === "one-owner",
      );
      assert.ok(
        found,
        `${ceremony.id}: expected "one-owner", got ${result.violations.map((v) => v.property).join(", ") || "nothing"}`,
      );
      assert.match(found.message, new RegExp(`\\b${step}\\b`));
      // The run shown has the step under both callers.
      assert.ok(
        found.trace.filter((line) => line.includes(step)).length >= 2,
        found.trace.join("\n"),
      );
      // One caller alone cannot get into this.
      assert.ok(
        !check(ceremony, { ...fault, worlds: [[]] }).violations.some(
          (violation) => violation.property === "one-owner",
        ),
      );
    }
  });
}

test("a caller that keeps away longer than it has to breaks nothing", () => {
  const result = check(order, {
    controllers: 2,
    controller: {
      decide,
      absorb,
      takesOver: (lease: Lease, now: number) => now >= lease.until,
      starts: (lease: Lease, now: number) => now < lease.until - 1,
    },
  });
  assert.equal(result.bounds.controllers, 2);
  assert.deepEqual(result.violations, []);
});

test("a call made after its caller was given up on lands a second effect", () => {
  // The next caller's probe finds no order and places one under a new key. The
  // first caller's request, made only now, is a second order.
  const result = check(order, {
    controllers: 2,
    controller: { decide, absorb, starts: always },
    worlds: [[]],
  });
  assert.ok(
    result.violations.some(
      (violation) => violation.property === "no-duplicate-effect",
    ),
    `got ${result.violations.map((v) => v.property).join(", ") || "nothing"}`,
  );
});

// The interpreter itself, with a journal that takes its time.

type Begin = Extract<JournalEntry, { kind: "begin" }>;

const beginsStep = (entry: JournalEntry): entry is Begin =>
  entry.kind === "begin" && entry.work.kind === "act";

function signal() {
  let fire = (): void => {};
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire: () => fire() };
}

/** A shop with one clock, one journal and one vault for all of its callers. */
function shop() {
  const entries: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const plain = memoryJournal(entries);
  const placed: string[] = [];
  /** The lease the journal ended with when each call was made, and the time. */
  const calls: { readonly until: number; readonly at: number }[] = [];
  const held: ReturnType<typeof signal>[] = [];
  const self = {
    clock: 0,
    entries,
    values,
    plain,
    placed,
    calls,
    reached: signal(),
    /** The next calls to place an order wait until they are let go. */
    hold: () => {
      const go = signal();
      held.push(go);
      return go;
    },
    call: (journal: Journal = plain) =>
      advance(order, {
        runId: "run",
        journal,
        vault: memoryVault(values),
        now: () => self.clock,
        adapters: {
          probes: {
            order: async () =>
              placed.length > 0
                ? { held: true, value: placed.at(-1) }
                : { held: false },
          },
          operators: {
            place: async () => {
              const name = `order-${calls.length}`;
              const last = entries.at(-1);
              calls.push({
                until: (last?.kind === "begin" && last.lease?.until) || 0,
                at: self.clock,
              });
              self.reached.fire();
              await held.shift()?.fired;
              placed.push(name);
              return { outcome: "placed", values: { order: name } };
            },
          },
        } as never,
      }),
  };
  return self;
}

/** A journal that holds the begin entry of the first step, before or after it is written. */
function slowBegin(plain: Journal, where: "before" | "after") {
  const reached = signal();
  const go = signal();
  let first = true;
  const journal: Journal = {
    read: plain.read,
    append: async (entry) => {
      const slow = first && beginsStep(entry);
      if (slow) first = false;
      if (slow && where === "before") {
        reached.fire();
        await go.fired;
      }
      await plain.append(entry);
      if (slow && where === "after") {
        reached.fire();
        await go.fired;
      }
    },
  };
  return { journal, reached, go };
}

test("a caller whose begin entry is confirmed in time makes its call, and the second waits", async () => {
  const s = shop();
  const slow = slowBegin(s.plain, "after");
  const first = s.call(slow.journal);
  await slow.reached.fired;
  s.clock = LEASE_MS - 1;
  assert.deepEqual(await s.call(), { status: "busy", until: LEASE_MS });
  slow.go.fire();
  assert.equal((await first).status, "success");
  assert.deepEqual(s.placed, ["order-0"]);
});

for (const late of [0, 1]) {
  test(`a caller whose begin entry is confirmed ${late} ms after its lease ended does not make its call beside the next caller's`, async () => {
    const s = shop();
    const slow = slowBegin(s.plain, "after");
    const first = s.call(slow.journal);
    await slow.reached.fired;
    s.clock = LEASE_MS + late;
    const place = s.hold();
    const second = s.call();
    await s.reached.fired;
    assert.equal(s.calls.length, 1);
    const before = s.entries.slice();

    // The second caller's step is in flight and its lease runs.
    slow.go.fire();
    await Promise.allSettled([first]);
    assert.equal(s.calls.length, 1, "the step was called under two owners");
    assert.deepEqual(s.entries, before);

    place.fire();
    assert.equal((await second).status, "success");
    assert.deepEqual(s.placed, ["order-0"]);
    assert.equal(s.values.get("order"), "order-0");
  });
}

for (const where of ["before", "after"] as const) {
  test(`no call is made under a lease that ended while the journal was slow ${where} writing it, and the run still ends`, async () => {
    const s = shop();
    const slow = slowBegin(s.plain, where);
    const first = s.call(slow.journal);
    await slow.reached.fired;
    s.clock = LEASE_MS;
    slow.go.fire();
    await Promise.allSettled([first]);
    s.clock += LEASE_MS;
    assert.equal((await s.call()).status, "success");
    for (const { until, at } of s.calls) {
      assert.ok(at < until, `called at ${at} under a lease until ${until}`);
    }
    assert.deepEqual(s.placed, ["order-0"]);
  });
}

/** Waits on a clock that moves only when everybody is waiting. */
function sleeper() {
  let sleeping: { readonly at: number; readonly wake: () => void }[] = [];
  const self = {
    now: 0,
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        sleeping.push({ at: self.now + ms, wake });
      }),
    /** Run until `work` is over. */
    run: async (work: Promise<unknown>): Promise<void> => {
      let over = false;
      const ended = work.finally(() => (over = true));
      ended.catch(() => undefined);
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (over) break;
        assert.ok(sleeping.length > 0, "everybody waits for nothing");
        const next = Math.min(...sleeping.map(({ at }) => at));
        self.now = next;
        const due = sleeping.filter(({ at }) => at === next);
        sleeping = sleeping.filter(({ at }) => at !== next);
        for (const { wake } of due) wake();
      }
      await ended;
    },
  };
  return self;
}

test("whatever the journal and the calls take, a call starts only under its caller's own running lease", async () => {
  const seen = { calls: 0, begunByTwo: 0, refused: 0, waited: 0, late: 0 };
  // Often quick, and often close to a lease on either side of it.
  const takes = fc.oneof(
    { weight: 1, arbitrary: fc.constantFrom(0, 1, 5) },
    {
      weight: 1,
      arbitrary: fc.constantFrom(LEASE_MS - 1, LEASE_MS, LEASE_MS + 1),
    },
  );
  await fc.assert(
    fc.asyncProperty(
      fc.array(takes, { minLength: 60, maxLength: 60 }),
      async (times) => {
        const time = sleeper();
        let used = 0;
        const pause = () => time.sleep(times[used++ % times.length] as number);
        const entries: JournalEntry[] = [];
        const plain = memoryJournal(entries);
        const vault = memoryVault();
        const placed: string[] = [];
        // The interpreter takes a call that throws for a lost reply, so what a
        // call finds wrong is kept for the end of the run.
        const wrong: string[] = [];

        const caller = async (): Promise<void> => {
          for (let turn = 0; turn < 40; turn += 1) {
            let mine: Begin | undefined;
            const status = await advance(order, {
              runId: "run",
              vault,
              now: () => time.now,
              journal: {
                read: plain.read,
                append: async (entry) => {
                  await pause();
                  await plain.append(entry);
                  if (beginsStep(entry)) mine = entry;
                  await pause();
                  if (mine === entry && time.now >= (mine.lease?.until ?? 0)) {
                    seen.late += 1;
                  }
                },
              },
              adapters: {
                probes: {
                  order: async () =>
                    placed.length > 0
                      ? { held: true, value: placed.at(-1) }
                      : { held: false },
                },
                operators: {
                  place: async () => {
                    seen.calls += 1;
                    const until = mine?.lease?.until ?? 0;
                    if (time.now >= until || entries.at(-1) !== mine) {
                      wrong.push(
                        `called at ${time.now} under a lease until ${until}`,
                      );
                    }
                    await pause();
                    const name = `order-${placed.length}`;
                    placed.push(name);
                    return { outcome: "placed", values: { order: name } };
                  },
                },
              } as never,
            }).catch((error: unknown) => {
              if ((error as Error).name !== "JournalConflict") throw error;
              seen.refused += 1;
              return undefined;
            });
            if (status?.status === "busy") {
              seen.waited += 1;
              await time.sleep(Math.max(status.until - time.now, 1));
            } else if (status !== undefined) {
              return;
            } else {
              await pause();
            }
          }
        };
        await time.run(Promise.all([caller(), caller()]));
        assert.deepEqual(wrong, []);
        const owners = new Set(
          entries.filter(beginsStep).map((entry) => entry.lease?.owner),
        );
        if (owners.size > 1) seen.begunByTwo += 1;
      },
    ),
    { ...options, includeErrorInReport: true },
  );
  for (const [what, count] of Object.entries(seen)) {
    assert.ok(count > 0, `no run had "${what}"`);
  }
});
