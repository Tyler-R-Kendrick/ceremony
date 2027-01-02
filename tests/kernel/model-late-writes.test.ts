/**
 * Writes that land late: the effect of a lost reply may happen after any later
 * step, the end of the run included. The checker has to catch a controller
 * that asks again as if the first request were dead, and the kernel's own
 * controller has to be safe from it, by a probe or by the idempotency key.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  absorb,
  advance,
  check,
  decide,
  DEFECT,
  defineCeremony,
  established,
  fact,
  freshMind,
  invalidates,
  memoryJournal,
  memoryVault,
  of,
  operator,
  replay,
  retry,
  unsure,
  type Ceremony,
  type Controller,
  type JournalEntry,
  type Mind,
} from "../../src/kernel/index.js";

const LANDS_LATE = /^create: the effect of a lost reply lands late$/;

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
        busy: retry("Try again."),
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
    create: operator({
      description: "Place the order.",
      establishes: ["order"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        created: established("Placed."),
        timedOut: unsure("No reply."),
        busy: retry("Try again."),
      },
    }),
  },
  goal: ["order"],
}) as unknown as Ceremony;

const create = appWithKey.compiled.operatorIndex.get("create") as number;
const createBit = 1 << create;

function wasLost(
  compiled: Ceremony["compiled"],
  op: number,
  outcome: number,
): boolean {
  return (
    outcome === DEFECT ||
    compiled.operators[op]?.outcomes[outcome]?.kind === "unsure"
  );
}

/** Asks again at once, as a new request, without a probe in between. */
const impatient: Controller = {
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (
      observation.kind !== "act" ||
      !wasLost(compiled, observation.op, observation.outcome)
    ) {
      return next;
    }
    const made = compiled.operators[observation.op]?.establishes ?? 0;
    return { ...next, absent: next.absent | made, unsettled: 0 };
  },
};

test("a non-idempotent operator retried without a probe in between lands twice when the first write is late", () => {
  const result = check(appWithKey, { controller: impatient });
  assert.equal(result.complete, true);
  const found = result.violations.find(
    (violation) => violation.property === "no-duplicate-effect",
  );
  assert.ok(found, "the late write was not reported");
  // The first request was still on its way, the second took effect, and only
  // then did the first land.
  const lost = found.trace.findIndex((line) =>
    /^create: .*\(nothing happened yet\)$/.test(line),
  );
  const created = found.trace.indexOf("create: created");
  const landed = found.trace.findIndex((line) => LANDS_LATE.test(line));
  assert.ok(
    lost >= 0 && lost < created && created < landed,
    found.trace.join("\n"),
  );
  assert.ok(
    !found.trace.slice(lost, created).some((line) => line.startsWith("probe")),
    found.trace.join("\n"),
  );
});

test("the kernel's controller is safe from a late write no probe has settled", () => {
  const result = check(appWithKey);
  assert.equal(result.complete, true);
  assert.deepEqual(result.violations, []);
});

test("a write may land after the run has ended", () => {
  const last = defineCeremony({
    id: "last",
    title: "last",
    facts: {
      app: appWithKey.facts.app,
      receipt: fact({
        description: "The receipt is held.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      create: operator({
        description: "Create the app and take its receipt.",
        establishes: ["app", "receipt"],
        actor: "machine",
        idempotent: false,
        outcomes: { created: established(""), timedOut: unsure("") },
      }),
    },
    goal: ["app", "receipt"],
  } as never) as unknown as Ceremony;
  const result = check(last, { controller: impatient, worlds: [[]] });
  const found = result.violations.find(
    (violation) => violation.property === "no-duplicate-effect",
  );
  assert.ok(found, "the late write was not reported");
  assert.match(found.trace.at(-1) as string, LANDS_LATE);
  // The attempt before it met the goal, so nothing was left to run.
  assert.equal(found.trace.at(-2), "create: created");
  assert.deepEqual(check(last).violations, []);
});

test("an absent answer from a probe settles a lost write, so a new request is safe", () => {
  // The real controller always looks here, and needs no key to be safe.
  const keyless: Controller = {
    decide,
    absorb: (compiled, mind, observation) => ({
      ...absorb(compiled, mind, observation),
      unsettled: 0,
    }),
  };
  assert.deepEqual(check(order).violations, []);
  assert.deepEqual(check(order, { controller: keyless }).violations, []);
  // Where nothing can be looked up, dropping the key is what breaks it.
  assert.ok(
    check(appWithKey, { controller: keyless }).violations.some(
      (violation) => violation.property === "no-duplicate-effect",
    ),
  );
});

test("a lost reply leaves the operator unsettled until it succeeds or a probe finds its fact absent", () => {
  const compiled = appWithKey.compiled;
  const op = compiled.operators[create];
  const app = compiled.factIndex.get("app") as number;
  const token = compiled.factIndex.get("token") as number;
  const act = (mind: Mind, tag: string): Mind =>
    absorb(compiled, mind, {
      kind: "act",
      op: create,
      outcome: op?.outcomeIndex.get(tag) ?? DEFECT,
    });
  const look = (
    mind: Mind,
    seen: number,
    result: "held" | "absent" | "error",
  ): Mind => absorb(compiled, mind, { kind: "probe", fact: seen, result });

  const fresh = freshMind(compiled);
  assert.equal(act(fresh, "busy").unsettled, 0);
  assert.equal(act(fresh, "created").unsettled, 0);
  for (const tag of ["timedOut", "#defect"]) {
    const lost = act(fresh, tag);
    assert.equal(lost.unsettled, createBit, tag);
    // None of these says what became of the first request.
    assert.equal(act(lost, "busy").unsettled, createBit);
    assert.equal(look(lost, app, "error").unsettled, createBit);
    assert.equal(look(lost, app, "held").unsettled, createBit);
    assert.equal(look(lost, token, "absent").unsettled, createBit);
    // These do.
    assert.equal(look(lost, app, "absent").unsettled, 0);
    assert.equal(act(lost, "created").unsettled, 0);
  }
});

/** Every list of `length` items taken from `of`. */
function lists<T>(items: readonly T[], length: number): T[][] {
  if (length === 0) return [[]];
  return lists(items, length - 1).flatMap((rest) =>
    items.map((item) => [...rest, item]),
  );
}

/** Every call the interpreter makes to `create`, with where its begin entry sits. */
async function callsOf(
  ceremony: Ceremony,
  replies: readonly ("lost" | "busy" | "created")[],
  looks: readonly ("held" | "absent" | "error")[],
): Promise<{
  readonly entries: readonly JournalEntry[];
  readonly calls: readonly { readonly key: string; readonly at: number }[];
}> {
  const entries: JournalEntry[] = [];
  const calls: { key: string; at: number }[] = [];
  let reply = 0;
  let seen = 0;
  let minted = 0;
  const look = async () => {
    const result = looks[seen++ % looks.length];
    if (result === "error") throw new Error("no answer");
    return result === "held" ? { held: true, value: "app" } : { held: false };
  };
  await advance(ceremony, {
    runId: "run",
    journal: memoryJournal(entries),
    vault: memoryVault(),
    adapters: {
      probes: { app: look, order: look, token: async () => ({ held: false }) },
      operators: {
        create: async ({ idempotencyKey }: { idempotencyKey: string }) => {
          calls.push({ key: idempotencyKey, at: entries.length - 1 });
          const result = replies[reply++];
          if (result === "lost") throw new Error("reply lost");
          return result === "busy"
            ? { outcome: "busy" }
            : {
                outcome: "created",
                values: { app: "app", key: "key", order: "order" },
              };
        },
        mint: async () =>
          minted++ === 0
            ? { outcome: "revoked" }
            : { outcome: "minted", values: { token: "token" } },
      },
    } as never,
  });
  return { entries, calls };
}

test("after a lost reply the controller calls the operator unsettled exactly when the interpreter repeats its key", async () => {
  let repeated = 0;
  let renewed = 0;
  for (const ceremony of [appWithKey, order]) {
    const compiled = ceremony.compiled;
    const bit = 1 << (compiled.operatorIndex.get("create") as number);
    for (const replies of lists(["lost", "busy", "created"] as const, 3)) {
      for (const looks of lists(["held", "absent", "error"] as const, 3)) {
        const { entries, calls } = await callsOf(ceremony, replies, looks);
        for (let i = 1; i < calls.length; i += 1) {
          const { key, at } = calls[i] as (typeof calls)[number];
          const same = key === calls[i - 1]?.key;
          const mind = replay(compiled, entries.slice(0, at));
          const unsettled = (mind.unsettled & bit) !== 0;
          const where = `${ceremony.id}: ${replies.join(",")} / ${looks.join(",")}, call ${i + 1}`;
          if (replies[i - 1] === "lost") {
            assert.equal(unsettled, same, where);
            if (same) repeated += 1;
            else renewed += 1;
          } else if (unsettled) {
            assert.ok(same, where);
          }
        }
      }
    }
  }
  // Both cases were met.
  assert.ok(repeated > 0 && renewed > 0, `${repeated}, ${renewed}`);
});
