/**
 * A run is over only when the last entry of its journal says so. Whoever comes to any
 * other journal goes on from the middle of somebody's work, and looks at every goal fact
 * before it answers `success`: one that was good for the caller before may have ended.
 *
 * `dying.ts` has the callers and the world. No run here waits for a person or a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  after,
  before,
  begin,
  drive,
  endedOn,
  LONG,
  MINUTE,
  saysOver,
  SHORT,
  small,
  wrongWith,
  type Dies,
  type Small,
  type Where,
} from "./dying.js";
import { options } from "./support.js";

const lives = { token: 10 * MINUTE, badge: 60 * MINUTE, report: Infinity };
/** A token, a badge and a report, each made by a step of its own. */
const three: Small = {
  facts: [
    { name: "token", life: lives.token, requires: [], before: true },
    { name: "badge", life: lives.badge, requires: [], before: true },
    {
      name: "report",
      life: lives.report,
      requires: ["token", "badge"],
      before: true,
    },
  ],
  declared: ["token", "badge", "report"],
  steps: [["token"], ["badge"], ["report"]],
  drops: [],
  dropsIn: [],
  dropsLater: false,
  leased: false,
  waits: [LONG],
};
/** The same without the report, and nothing holds before the run. */
const two: Small = {
  ...three,
  facts: three.facts.slice(0, 2).map((one) => ({ ...one, before: false })),
  declared: ["token", "badge"],
  steps: [["token"], ["badge"]],
};

/** Dies just before it begins to probe this, for the nth time from 0. */
const beforeProbe = (name: string, nth = 0): Dies => {
  let seen = 0;
  return ({ entry }) =>
    entry?.kind === "begin" &&
    entry.work.kind === "probe" &&
    entry.work.fact === name &&
    (seen += 1) > nth
      ? "before"
      : undefined;
};
const atOver =
  (when: "before" | "after"): Dies =>
  ({ entry }) =>
    saysOver(entry) ? when : undefined;

for (const leased of [false, true]) {
  const how = leased ? "a lease" : "no lease";

  test(`a caller that died before it fetched the last goal value leaves a run that is not over, in a journal with ${how} of its own`, async () => {
    // The report holds, so the token and the badge do too. Their values are fetched
    // one after the other, and the token ends before the next caller comes.
    const ended = await drive({ ...three, leased }, [beforeProbe("badge")]);
    assert.ok(ended);
    assert.deepEqual(ended.deaths, [
      { where: "between two fetches", ended: true },
    ]);
    assert.deepEqual(endedOn(ended), []);
    assert.deepEqual(wrongWith(ended), []);
  });

  test(`nor is it over where another run dropped those values, in a journal with ${how} of its own`, async () => {
    // Nothing requires anything here. Both were looked for once, and made.
    const ended = await drive(
      { ...two, drops: ["token", "badge"], dropsIn: [0], leased },
      [beforeProbe("badge", 1)],
    );
    assert.ok(ended);
    assert.deepEqual(ended.deaths, [
      { where: "between two fetches", ended: true },
    ]);
    assert.deepEqual(endedOn(ended), []);
    assert.deepEqual(wrongWith(ended), []);
  });
}

test("a run that succeeds is said to be over once, and then nobody is asked and nothing is written", async () => {
  for (const what of [two, three]) {
    const run = begin(what);
    const first = await run.call();
    assert.ok(!first.died && first.status === "success");
    assert.ok(saysOver(run.entries.at(-1)), "the journal does not say over");
    assert.equal(run.entries.filter(saysOver).length, 1);
    const entries = run.entries.slice();
    const values = new Map(run.values);
    for (let nth = 0; nth < 3; nth += 1) {
      run.wait(1_000 * LONG);
      assert.deepEqual(await run.call(), {
        died: false,
        status: "success",
        probes: [],
        writes: 0,
      });
    }
    assert.ok(!run.holds("token"), "the token was to end");
    assert.deepEqual(run.entries, entries);
    assert.deepEqual(run.values, values);
  }
});

test("a run whose caller could not write that it is over has not ended, and all is looked at", async () => {
  const ended = await drive(two, [atOver("before")]);
  assert.ok(ended, "no entry says that the run is over");
  assert.deepEqual(ended.deaths, [
    { where: "right before the entry that says over", ended: true },
  ]);
  assert.deepEqual(endedOn(ended), []);
  assert.deepEqual(wrongWith(ended), []);
  assert.deepEqual([...new Set(ended.probes)].sort(), ["badge", "token"]);
});

test("a run whose caller wrote that it is over and died has ended", async () => {
  const ended = await drive(two, [atOver("after")]);
  assert.ok(ended, "no entry says that the run is over");
  assert.equal(ended.cameTo, "over");
  assert.deepEqual(ended.gone, ["token"]);
  assert.deepEqual(wrongWith(ended), []);
});

test("a run that was over and lost a value is open again until it is said to be over once more", async () => {
  const run = begin({ ...two, drops: ["badge"] });
  const first = await run.call();
  assert.ok(!first.died && first.status === "success");
  await run.drop();
  // This one fetches the badge and dies before it says that the run is over.
  const second = await run.call(atOver("before"));
  assert.ok(second.died, "no entry says that the run is over once more");
  assert.deepEqual(second.probes, ["badge"]);
  run.wait(LONG);
  assert.ok(!run.holds("token"));
  const third = await run.call();
  assert.ok(!third.died && third.status === "success");
  assert.ok(run.holds("token") && run.holds("badge"));
  assert.deepEqual(run.unlike(), []);
  assert.equal(run.entries.filter(saysOver).length, 2);
  assert.ok(saysOver(run.entries.at(-1)));
});

test("a journal in which no entry could say so is of a run that is open: each goal fact is looked at once", async () => {
  for (const what of [two, three]) {
    const run = begin(what);
    const first = await run.call();
    assert.ok(!first.died && first.status === "success");
    // As it was written before there was such an entry.
    if (saysOver(run.entries.at(-1))) run.entries.pop();
    run.wait(SHORT);
    const next = await run.call();
    assert.ok(!next.died && next.status === "success");
    assert.deepEqual([...next.probes].sort(), [...run.goal].sort());
    assert.ok(saysOver(run.entries.at(-1)), "the journal does not say over");
  }
});

/** Generated ceremonies for each seed. */
const count = Math.ceil(options.numRuns / 40);
/** These come first, so that every place is reached from any seed. */
const chosen: readonly Small[] = [
  { ...three, waits: [LONG, LONG] },
  { ...two, drops: ["token", "badge"], dropsIn: [0], waits: [SHORT, LONG] },
];

for (const seed of [0, 1, 2].map((more) => options.seed + more)) {
  test(`whichever writes two callers die at, no run succeeds on what has ended, from seed ${seed}`, async () => {
    /** Deaths in each place after which a goal fact ended. */
    const reached: Record<Where, number> = {
      "right before the entry that says over": 0,
      "right after the entry that says over": 0,
      "between two looks": 0,
      "between two fetches": 0,
    };
    const ended: string[] = [];
    const wrong: string[] = [];
    let runs = 0;
    /** Goes on until the caller lives, for each of the callers that are to die. */
    const explore = async (
      what: Small,
      dying: readonly Dies[] = [],
      said = "",
    ): Promise<void> => {
      if (dying.length === 2) return;
      for (const dies of [before, after]) {
        for (let at = 0; ; at += 1) {
          const all = [...dying, dies(at)];
          const run = await drive(what, all);
          if (run === undefined) break;
          runs += 1;
          const last = run.deaths.at(-1);
          if (last?.where !== undefined && last.ended) reached[last.where] += 1;
          const now = `${said} died ${dies.name} ${at},`;
          const which = `${JSON.stringify(what)}:${now}`;
          ended.push(...endedOn(run).map((one) => `${which} ${one}`));
          wrong.push(...wrongWith(run).map((one) => `${which} ${one}`));
          await explore(what, all, now);
        }
      }
    };
    const generated = fc.sample(small, { seed, numRuns: count });
    for (const what of [...chosen, ...generated]) await explore(what);
    for (const found of [ended, wrong]) {
      assert.deepEqual(
        found.slice(0, 5),
        [],
        `${found.length} found in ${runs} runs`,
      );
    }
    assert.ok(runs > 1_000, `only ${runs} runs`);
    for (const [where, times] of Object.entries(reached)) {
      assert.ok(times >= 3, `died ${where} ${times} times only`);
    }
  });
}
