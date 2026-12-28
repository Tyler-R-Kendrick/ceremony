/**
 * A caller stages what it got, or journals it, and dies. The next one comes hours
 * later. It may not say that the run is over with a token that has ended since.
 *
 * `lapsing.ts` has the runs. A caller dies at every write there is, before it is
 * made and after. The rule is about what a dead caller left unfinished. A run whose
 * journal said that it is over, or whose page was open, when its caller died looks the
 * same as one whose caller lives, and nobody looks at it again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  invalidates,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type Journal,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";
import {
  everyDeath,
  flows,
  HOURS,
  lapse,
  leaving,
  said,
  SOON,
  type Explored,
  type Place,
} from "./lapsing.js";
import { leasedJournal } from "./world.js";

function inMemory(): Place {
  const values = new Map<string, unknown>();
  const entries: JournalEntry[] = [];
  return {
    journal: () => memoryJournal(entries),
    vault: () => memoryVault(values),
  };
}
function inLeasedMemory(): Place {
  const values = new Map<string, unknown>();
  const lease = leasedJournal();
  return {
    journal: () => lease.journal,
    vault: () => memoryVault(values),
    leaseEnds: async () => lease.ends(),
  };
}
const places = { "no lease": inMemory, "a lease": inLeasedMemory };

const wrongs = (runs: readonly Explored[]): string[] =>
  runs.flatMap((run) =>
    run.ended.wrong.map((name) => `${said(run)}: success without a ${name}`),
  );
const failures = (runs: readonly Explored[]): string[] =>
  runs.filter(({ ended }) => ended.status !== "success").map(said);

for (const [kind, place] of Object.entries(places)) {
  test(`a token that ended since its caller died does not end the run, in a journal with ${kind} of its own`, async () => {
    const runs = await everyDeath(place);
    // Every flow comes to both sides of the entry that says how its work ended.
    for (const name of Object.keys(flows)) {
      for (const what of ["staged", "journaled"] as const) {
        if (name === "a probe" && what === "staged") continue;
        assert.ok(leaving(runs, what, name) > 0, `${name} never left ${what}`);
      }
    }
    for (const name of ["a step before another", "a step before a page"]) {
      assert.ok(leaving(runs, "on its way", name) > 0, name);
    }
    const lapsed = runs.filter(({ ended }) => ended.lapsed > 0).length;
    assert.ok(lapsed > 40, `a token ended in ${lapsed} runs only`);
    assert.deepEqual(wrongs(runs), []);
    // There is a way on from each of them.
    assert.deepEqual(failures(runs), []);
  });
}

test("nor does it when the caller that came next has died too", async () => {
  const again = Array.from({ length: 12 }, (_, write) => write);
  const runs = await everyDeath(inMemory, { again });
  const twice = runs.filter(({ ended }) => ended.left.length === 2);
  assert.ok(twice.length > 600, `only ${twice.length} runs with two deaths`);
  // The second died as it finished what the first had left.
  const finishing = twice.filter(
    ({ ended: { left } }) => left[0] === "staged" && left[1] !== "staged",
  );
  assert.ok(finishing.length > 40, `only ${finishing.length} of those`);
  assert.deepEqual(wrongs(runs), []);
  assert.deepEqual(failures(runs), []);
});

test("nor does it when the provider does not answer the first time it is asked", async () => {
  const runs = await everyDeath(inMemory, { fails: 1 });
  assert.deepEqual(wrongs(runs), []);
  assert.deepEqual(failures(runs), []);
});

test("a step that gives a token anew gives all that belongs to it", async () => {
  const runs = (await everyDeath(inMemory)).filter(
    ({ flow }) => flow === "a step",
  );
  const anew = runs.filter(({ ended }) => ended.tokens.length > 1);
  assert.ok(
    anew.some(({ ended }) => ended.left[0] === "staged") &&
      anew.some(({ ended }) => ended.left[0] === "journaled"),
    "a token that had ended was taken",
  );
  for (const run of runs) {
    const { tokens, kept } = run.ended;
    assert.deepEqual(kept.token, tokens.at(-1), said(run));
    assert.equal(kept.secret, `secret of ${tokens.at(-1)?.text}`, said(run));
  }
});

test("a token that is still good is taken as it is", async () => {
  const runs = await everyDeath(inMemory, { passes: SOON });
  let taken = 0;
  for (const run of runs) {
    const { status, left, tokens, kept } = run.ended;
    assert.equal(status, "success", said(run));
    // An answer that was staged nowhere went with who brought it.
    if (left[0] === "nothing yet" || left[0] === "a page") continue;
    taken += 1;
    assert.equal(tokens.length, 1, said(run));
    assert.deepEqual(kept.token, tokens[0], said(run));
  }
  assert.ok(taken > 40, `only ${taken} runs`);
});

/** One caller dies and leaves this. The provider does not answer the next one. */
async function unanswered(
  flow: string,
  what: "staged" | "journaled",
  fails: number,
  passes: number,
) {
  const runs = (await everyDeath(inMemory, { fails, passes })).filter(
    (run) => run.flow === flow && run.ended.left[0] === what,
  );
  assert.ok(runs.length > 0);
  return runs;
}

for (const flow of ["a step", "an answer"]) {
  for (const what of ["staged", "journaled"] as const) {
    test(`a probe that fails does not say that the token of ${flow} is gone, where it was ${what}`, async () => {
      for (const run of await unanswered(flow, what, 1, SOON)) {
        const { status, tokens, kept, probesSince } = run.ended;
        assert.ok(probesSince > 0, `${said(run)}: nobody looked`);
        assert.equal(status, "success", said(run));
        assert.equal(tokens.length, 1, `${said(run)}: it was given again`);
        assert.deepEqual(kept.token, tokens[0], said(run));
      }
    });

    test(`where nobody can look at the token of ${flow} the run does not succeed and drops nothing, where it was ${what}`, async () => {
      for (const run of await unanswered(flow, what, 1_000, HOURS)) {
        const { status, tokens, kept } = run.ended;
        assert.equal(status, "failed", said(run));
        assert.equal(tokens.length, 1, `${said(run)}: it was given again`);
        assert.deepEqual(kept.token, tokens[0], said(run));
      }
    });
  }
}

/** A provider is paid for every question, so these are exact. */
test("a run nobody dies in asks its probes no more than it has to", async () => {
  const asked: Record<string, readonly string[]> = {};
  for (const [name, flow] of Object.entries(flows)) {
    const run = await lapse({ ...inMemory(), flow });
    assert.equal(run.status, "success", name);
    asked[name] = [...run.probes].sort();
  }
  assert.deepEqual(asked, {
    // What is missing is looked for once, and nobody looks at what was given.
    "a step": ["token"],
    "an answer": ["token"],
    "a step before another": ["report", "token"],
    "a step before a page": ["consent", "token"],
    "a probe": ["account", "token"],
  });
});

test("a run whose caller died once its journal said that it is over has ended, and nobody is asked", async () => {
  const every = await everyDeath(inMemory);
  const runs = every.filter(({ ended }) => ended.left[0] === "over");
  assert.ok(runs.length > 0, "no journal says that its run is over");
  for (const run of runs) {
    assert.equal(run.ended.status, "success", said(run));
    assert.equal(run.ended.probesSince, 0, said(run));
    assert.equal(run.ended.tokens.length, 1, said(run));
  }
  // Where all was done and the journal did not say so, somebody looks.
  const unsaid = every.filter(({ ended }) => ended.left[0] === "all done");
  assert.ok(unsaid.length > 0);
  for (const run of unsaid) {
    assert.ok(run.ended.probesSince > 0, `${said(run)}: nobody looked`);
  }
});

/** A key that no probe can check, and a report that is sent with it. */
const sending = (goal: "key" | "report") =>
  defineCeremony({
    id: "sending",
    title: "sending",
    facts: {
      key: fact({ description: "A key is held.", value: of<string>() }),
      report: fact({
        description: "The report is sent.",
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
        idempotent: true,
        attempts: 3,
        outcomes: { made: established("") },
      }),
      send: operator({
        description: "",
        requires: ["key"],
        establishes: ["report"],
        actor: "machine",
        idempotent: true,
        attempts: 3,
        outcomes: { sent: established(""), badKey: invalidates(["key"], "") },
      }),
    },
    goal: [goal],
  }) as unknown as Ceremony;

/**
 * The kernel cannot know that such a value has ended. So no run may end on one,
 * and what a dead caller got is handed to the step that uses it, which can say so.
 */
test("a value no probe can check ends no run, and is left to the step that uses it", async () => {
  assert.throws(() => sending("key"), /goal-observable/);

  for (const diesAt of ["the journal", "the vault"]) {
    const values = new Map<string, unknown>();
    const journal = memoryJournal();
    const vault = memoryVault(values);
    let clock = 0;
    let dead = false;
    let sent: string | undefined;
    const keys: { readonly key: string; readonly until: number }[] = [];
    const used: string[] = [];
    const call = (how: { journal?: Journal; vault?: Vault } = {}) =>
      advance(sending("report"), {
        runId: "run",
        journal,
        vault,
        ...how,
        now: () => clock,
        adapters: {
          probes: {
            report: async () =>
              sent === undefined
                ? { held: false }
                : { held: true, value: sent },
          },
          operators: {
            make: async () => {
              const key = `key ${keys.length + 1}`;
              keys.push({ key, until: clock + SOON });
              return { outcome: "made", values: { key } };
            },
            send: async ({ values: { key } }: { values: { key: string } }) => {
              used.push(key);
              const until = keys.find((one) => one.key === key)?.until ?? 0;
              if (clock >= until) return { outcome: "badKey" };
              sent = `sent with ${key}`;
              return { outcome: "sent", values: { report: sent } };
            },
          },
        } as never,
      });
    const dies = async (): Promise<never> => {
      dead = true;
      throw new Error("the caller died");
    };
    const first = call({
      journal: {
        read: journal.read,
        append: async (entry) =>
          dead ||
          (diesAt === "the journal" &&
            entry.kind === "end" &&
            entry.result.kind === "act")
            ? dies()
            : journal.append(entry),
      },
      vault: {
        ...vault,
        put: async (name, ...rest) =>
          dead || name === "key" ? dies() : vault.put(name, ...rest),
      },
    });
    await assert.rejects(first, /the caller died/);
    assert.ok([...values.keys()].some((name) => name.startsWith("#staged")));
    assert.equal(values.get("key"), undefined);

    clock = HOURS;
    assert.equal((await call()).status, "success", diesAt);
    // It is used as it was left, and made again only once it was found bad.
    assert.deepEqual(used, ["key 1", "key 2"], diesAt);
    assert.equal(values.get("report"), "sent with key 2");
  }
});
