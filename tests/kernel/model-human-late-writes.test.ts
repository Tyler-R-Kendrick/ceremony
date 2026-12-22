/**
 * A person's step carries no idempotency key, so nothing lets the provider
 * recognise a second hand-off as the first one again. After a lost reply the
 * controller may ask for a non-idempotent one again only once a probe has
 * found its fact absent.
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
  memoryJournal,
  memoryVault,
  of,
  operator,
  unsure,
  type Ceremony,
  type Compiled,
  type Controller,
  type JournalEntry,
  type Mind,
} from "../../src/kernel/index.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import { options, wellFormedDecl } from "./support.js";

const appAccess = githubAppAccess as unknown as Ceremony;
const userAccess = githubUserAccess as unknown as Ceremony;

/** Where a copy of a person's unsettled steps is kept out of the checker's sight. */
const ASIDE = 15;

/**
 * The same controller, seen by a checker that takes every attempt at a
 * person's step for a new request. The checker reads `unsettled` as "carries
 * the same key", which is not so for these steps, so their bits are kept where
 * only the controller looks.
 */
function keylessForPeople(controller: Controller): Controller {
  const people = (compiled: Compiled): number =>
    compiled.operators.reduce(
      (mask, op) => (op.human ? mask | (1 << op.index) : mask),
      0,
    );
  const bring = (mind: Mind): Mind => ({
    ...mind,
    unsettled:
      (mind.unsettled & ((1 << ASIDE) - 1)) | (mind.unsettled >> ASIDE),
  });
  return {
    decide: (compiled, mind) => controller.decide(compiled, bring(mind)),
    absorb: (compiled, mind, observation) => {
      assert.ok(compiled.operators.length <= ASIDE);
      const next = controller.absorb(compiled, bring(mind), observation);
      const aside = next.unsettled & people(compiled);
      return {
        ...next,
        unsettled: (next.unsettled & ~aside) | (aside << ASIDE),
      };
    },
  };
}

const kernel = keylessForPeople({ decide, absorb });

/** Leaves a step in the plan whatever became of its last attempt. */
const asksAgain = keylessForPeople({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act") return next;
    const op = compiled.operators[observation.op];
    const spent = (next.attempts[observation.op] ?? 0) >= (op?.attempts ?? 0);
    return spent
      ? next
      : { ...next, blocked: next.blocked & ~(1 << observation.op) };
  },
});

test("asking a person again after a lost hand-off can leave two GitHub Apps", () => {
  const result = check(appAccess, { controller: asksAgain, faultDepth: 2 });
  assert.equal(result.complete, true);
  const found = result.violations.find(
    (violation) => violation.property === "no-duplicate-effect",
  );
  assert.ok(found, "the second app was not reported");
  assert.match(found.message, /^registerApp /);
  assert.deepEqual(found.trace.slice(-3), [
    "registerApp: abandoned (nothing happened yet)",
    "registerApp: created",
    "registerApp: the effect of a lost reply lands late",
  ]);
});

test("the checker itself takes every attempt at a person's step for a new request", () => {
  // The kernel's own controller, only left asking: no wrapper hides its key.
  const controller: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      if (observation.kind !== "act") return next;
      const op = compiled.operators[observation.op];
      const spent = (next.attempts[observation.op] ?? 0) >= (op?.attempts ?? 0);
      return spent
        ? next
        : { ...next, blocked: next.blocked & ~(1 << observation.op) };
    },
  };
  const result = check(appAccess, { controller, faultDepth: 2 });
  assert.equal(result.complete, true);
  assert.ok(
    result.violations.some(
      (violation) =>
        violation.property === "no-duplicate-effect" &&
        violation.message.startsWith("registerApp "),
    ),
  );
});

test("the kernel's controller never leaves two, without any key for a person's step", () => {
  for (const invalidations of [0, 1, 2]) {
    const result = check(appAccess, { controller: kernel, invalidations });
    assert.equal(result.complete, true);
    assert.deepEqual(result.violations, []);
  }
  const user = check(userAccess, { controller: kernel, faultDepth: 2 });
  assert.equal(user.complete, true);
  assert.deepEqual(user.violations, []);
});

test("every well-formed ceremony is safe without any key for a person's step", () => {
  fc.assert(
    fc.property(wellFormedDecl, (decl) => {
      const result = check(
        defineCeremony(decl as never) as unknown as Ceremony,
        {
          controller: kernel,
          maxStates: 400_000,
        },
      );
      fc.pre(result.complete);
      assert.deepEqual(result.violations, []);
    }),
    options,
  );
});

/** A person places an order; whether a probe can see it is the only difference. */
const orderBy = (observable: boolean): Ceremony =>
  defineCeremony({
    id: "order",
    title: "order",
    facts: {
      order: fact({
        description: "An order is placed.",
        value: of<string>({
          "~standard": {
            version: 1,
            vendor: "test",
            validate: (value: unknown) =>
              typeof value === "string"
                ? { value }
                : { issues: [{ message: "not a string" }] },
          },
        }),
        observable,
        discoverable: observable,
      }),
      receipt: fact({
        description: "The receipt is held.",
        value: of<string>(),
        requires: observable ? ["order"] : [],
        observable: true,
      }),
    },
    operators: {
      place: operator({
        description: "Ask the person to place the order.",
        establishes: ["order"],
        actor: "human",
        idempotent: false,
        outcomes: { placed: established(""), abandoned: unsure("") },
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
      }),
      fetch: operator({
        description: "Fetch the receipt.",
        establishes: ["receipt"],
        requires: ["order"],
        actor: "machine",
        idempotent: true,
        outcomes: { fetched: established("") },
      }),
    },
    goal: ["receipt"],
  } as never) as unknown as Ceremony;

for (const observable of [true, false]) {
  test(`an abandoned hand-off is ${observable ? "asked for again once a probe finds nothing came of it" : "not asked for again where no probe can tell what came of it"}`, async () => {
    const ceremony = orderBy(observable);
    const entries: JournalEntry[] = [];
    const deps = {
      runId: "run",
      journal: memoryJournal(entries),
      vault: memoryVault(),
      adapters: {
        probes: {
          order: async () => ({ held: false }),
          receipt: async () => ({ held: false }),
        },
        operators: { fetch: async () => ({ outcome: "fetched" }) },
      },
    } as never;
    const first = await advance(ceremony, deps);
    assert.ok(first.status === "awaiting");
    const lostAt = entries.length;
    const after = await advance(ceremony, deps, {
      requestId: first.request.requestId,
      outcome: "abandoned",
    } as never);
    if (observable) {
      assert.ok(after.status === "awaiting");
      assert.equal(after.request.operator, "place");
      assert.ok(
        entries
          .slice(lostAt)
          .some(
            (entry) =>
              entry.kind === "end" &&
              entry.result.kind === "probe" &&
              entry.result.fact === "order" &&
              entry.result.result === "absent",
          ),
      );
      return;
    }
    assert.ok(after.status === "failed");
    assert.deepEqual(after.leftBehind, ["place"]);
    assert.deepEqual(after.failure, {
      kind: "unreachable",
      missing: ["receipt"],
      blocked: [
        {
          operator: "place",
          because: "its last attempt may still take effect",
        },
      ],
    });
  });
}
