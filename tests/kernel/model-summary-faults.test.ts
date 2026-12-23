/**
 * Named ceremonies for what a summary must not lose, and must not refuse:
 * the effect of one step inside the part landing twice, a fact that rests on
 * what the part makes, and faults that only one kind of use of the goal shows.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  absorb,
  check,
  decide,
  DEFECT,
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  summarize,
  SummaryError,
  type Ceremony,
  type CeremonyDecl,
  type CheckOptions,
  type Controller,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import { doubtsWhatMayHaveLanded } from "./support.js";

const define = (decl: CeremonyDecl): Ceremony =>
  defineCeremony(decl as never) as unknown as Ceremony;

const make = (
  name: string,
  more: Partial<OperatorDecl> = {},
): OperatorDecl => ({
  ...(operator({
    description: `Make ${name}.`,
    establishes: [name],
    actor: "machine",
    idempotent: true,
    outcomes: { made: established("Made.") },
  }) as unknown as OperatorDecl),
  ...more,
});

const broken = (ceremony: Ceremony, options: CheckOptions): string[] => {
  const result = check(ceremony, options);
  assert.equal(result.complete, true);
  return result.violations.map(({ property }) => property);
};

const isOfThePart = (id: string | undefined): boolean =>
  id?.startsWith("a-") === true;

/** The part is refused, and for these properties. */
const refused = (
  part: Ceremony,
  options: CheckOptions,
  properties: readonly string[],
): void => {
  assert.throws(
    () => summarize(part, options),
    (error: unknown) => {
      assert.ok(error instanceof SummaryError);
      assert.deepEqual(
        error.result.violations.map(({ property }) => property),
        properties,
      );
      return true;
    },
  );
};

/* ------------------------------------- one inner effect landing twice */

const registration = fact({
  description: "The account is registered.",
  observable: true,
  discoverable: true,
});
const seat = fact({
  description: "The account has a seat; only its maker learns which.",
  observable: true,
  requires: ["a-reg"],
});
const registers = define({
  id: "registers",
  title: "Register, then take a seat",
  facts: { "a-reg": registration, "a-seat": seat },
  operators: {
    "a-reg": make("a-reg", { idempotent: false, cost: 1000 }),
    "a-seat": make("a-seat", {
      idempotent: false,
      cost: 1000,
      requires: ["a-reg"],
    }),
  },
  goal: ["a-seat"],
});
const around = (operators: Record<string, OperatorDecl>): Ceremony =>
  define({
    id: "around",
    title: "Use the seat",
    facts: {
      ...registers.facts,
      "b-out": fact({ description: "What it is for.", observable: true }),
    },
    operators: {
      ...operators,
      "b-both": make("a-seat", {
        establishes: ["a-seat", "a-reg"],
        attempts: 1,
        cost: 1,
      }),
      "b-use": make("b-out", { requires: ["a-seat"] }),
    },
    goal: ["b-out"],
  });

// It also skips the probe the ranking measure counts on, so with it a run may
// break "terminates" too. Only the other property is looked at here.
const doubts = doubtsWhatMayHaveLanded((id) => id.startsWith("b-"));
const duplicates = (ceremony: Ceremony): string[] => {
  const result = check(ceremony, { controller: doubts });
  assert.equal(result.complete, true);
  return result.violations
    .filter(({ property }) => property === "no-duplicate-effect")
    .map(({ message }) => message.split(" ")[0] as string);
};

test("one step of a part taking effect twice is reported when only some of the part's facts hold", () => {
  // The other way to a seat registers and its reply is lost. The seat it made
  // is held by nobody, the registration stays, and the part registers again.
  assert.deepEqual(duplicates(around(registers.operators)), ["a-reg"]);
  assert.deepEqual(broken(registers, { controller: doubts }), []);
  const summary = summarize(registers, { controller: doubts });
  assert.equal(duplicates(around({ part: summary })).length, 1);
});

test("a part that skips the step whose fact is believed is not reported", () => {
  // Here too the registration holds when the part runs, and is known to.
  assert.deepEqual(broken(around(registers.operators), {}), []);
  assert.deepEqual(broken(around({ part: summarize(registers) }), {}), []);
});

test("a declared step that makes several facts takes effect twice only when all of them hold", () => {
  const declared = make("a-seat", {
    establishes: ["a-seat", "a-reg"],
    idempotent: false,
    cost: 1000,
  });
  assert.deepEqual(duplicates(around({ part: declared })), []);
});

test("a person asked twice inside a part, whose first answer lands late, is reported", () => {
  // A person's step carries no idempotency key, so the kernel asks again only
  // once a probe has found nothing. This controller asks without the probe.
  const seats = define({
    id: "seats",
    title: "Ask for a seat",
    facts: {
      "a-seat": fact({
        description: "A person gave a seat.",
        value: of<string>(z.string()),
        observable: true,
      }),
    },
    operators: {
      "a-ask": make("a-seat", {
        actor: "human",
        idempotent: false,
        cost: 1000,
        interface: {
          title: "Give a seat",
          body: "",
          fields: [{ name: "a-seat", label: "Seat", kind: "text" }],
          actions: [
            { id: "go", label: "Go", outcome: "made", emphasis: "primary" },
          ],
        },
      }),
    },
    goal: ["a-seat"],
  });
  const using = (operators: Record<string, OperatorDecl>): Ceremony =>
    define({
      id: "using",
      title: "Use the seat",
      facts: {
        ...seats.facts,
        "b-out": fact({ description: "What it is for.", observable: true }),
      },
      operators: {
        ...operators,
        "b-find": make("a-seat", { attempts: 1, cost: 1 }),
        "b-use": make("b-out", { requires: ["a-seat"] }),
      },
      goal: ["b-out"],
    });
  assert.deepEqual(duplicates(using(seats.operators)), ["a-ask"]);
  assert.deepEqual(broken(seats, { controller: doubts }), []);
  const summary = summarize(seats, { controller: doubts });
  assert.equal(duplicates(using({ part: summary })).length, 1);
  assert.deepEqual(broken(using(seats.operators), {}), []);
  assert.deepEqual(broken(using({ part: summarize(seats) }), {}), []);
});

/* ------------------------------- a fact that rests on what the part makes */

test("a part that needs an input has a summary though another fact rests on its goal", () => {
  const part = define({
    id: "part",
    title: "Make what something later rests on",
    facts: {
      input: fact({ description: "What the part is given." }),
      out: fact({ description: "What it makes.", observable: true }),
      later: fact({ description: "Rests on it.", requires: ["out"] }),
    },
    operators: { use: make("out", { requires: ["input"] }) },
    goal: ["out"],
  });
  assert.deepEqual(broken(part, {}), []);
  const summary = summarize(part);
  assert.deepEqual(summary.requires, ["input"]);
  assert.deepEqual(summary.establishes, ["out"]);
});

/* ------------------------------------- how the rest may use the goal */

const floor = fact({
  description: "Something that can expire.",
  observable: true,
  volatile: true,
});
const top = fact({
  description: "Rests on the floor.",
  observable: true,
  requires: ["floor"],
});
const roof = { description: "Rests on the top.", requires: ["top"] };
const builds = (facts: CeremonyDecl["facts"]): Ceremony =>
  define({
    id: "builds",
    title: "Build on a floor",
    facts,
    operators: {
      "a-floor": make("floor"),
      "a-top": make("top", {
        requires: ["floor"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["floor"], "No floor."),
        },
      }),
    },
    goal: ["top"],
  });

/** Gives up on the part once a step names two facts of which one is gone. */
const givesUpWhenVague: Controller = {
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act") return next;
    const outcome =
      compiled.operators[observation.op]?.outcomes[observation.outcome];
    if (outcome?.kind !== "invalidates") return next;
    const several = (outcome.facts & (outcome.facts - 1)) !== 0;
    if (!several) return next;
    return compiled.operators
      .filter(({ id }) => isOfThePart(id))
      .reduce(
        (out, op) => ({ ...out, blocked: out.blocked | (1 << op.index) }),
        next,
      );
  },
};

test("a part that is not run again after a step says one of two facts is gone has no summary", () => {
  const controller = givesUpWhenVague;
  const part = builds({ floor, top });
  const whole = define({
    id: "whole",
    title: "Use what was built",
    facts: { floor, top, out: fact({ description: "", observable: true }) },
    operators: {
      ...part.operators,
      use: make("out", {
        requires: ["top"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["floor", "top"], "One of them is gone."),
        },
      }),
    },
    goal: ["out"],
  });
  assert.deepEqual(broken(whole, { controller }), ["recoverable"]);
  assert.deepEqual(broken(part, { controller }), []);
  refused(part, { controller }, ["recoverable"]);
});

test("a part is not refused for a report that lint would not let the rest make", () => {
  const controller = givesUpWhenVague;
  // No probe can check what rests on the top, so no step may be vague about it.
  assert.ok(
    summarize(builds({ floor, top, roof: fact(roof) }), { controller }),
  );
  refused(
    builds({ floor, top, roof: fact({ ...roof, observable: true }) }),
    { controller },
    ["recoverable"],
  );
});

/* ------------------------------- faults in the rest and in the part */

const ticket = fact({ description: "Good for one use.", observable: true });
const issues = define({
  id: "issues",
  title: "Issue a ticket",
  facts: { ticket },
  operators: { "a-issue": make("ticket") },
  goal: ["ticket"],
});

/**
 * Two faults. The step that uses the goal is run before anything else, once,
 * which is a fault in the rest. And once that step has been tried, a lost reply of the
 * part is taken for success.
 */
const twoFaults = (inThePart: boolean): Controller => ({
  decide: (compiled, mind) => {
    const user = compiled.operators.find(
      (op) => (op.establishes & compiled.goal) !== 0,
    );
    return user !== undefined &&
      user.requires !== 0 &&
      mind.terminal === null &&
      mind.staleReports === 0 &&
      mind.attempts[user.index] === 0 &&
      (mind.held & compiled.goal) === 0
      ? { kind: "act", op: user.index, attempt: 1 }
      : decide(compiled, mind);
  },
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act" || observation.outcome !== DEFECT) {
      return next;
    }
    const op = compiled.operators[observation.op];
    const tried = compiled.operators.some(
      ({ id, index }) => !isOfThePart(id) && mind.attempts[index] !== 0,
    );
    if (!inThePart || !tried || op === undefined || !isOfThePart(op.id)) {
      return next;
    }
    return {
      ...next,
      held: next.held | op.establishes,
      absent: next.absent & ~op.establishes,
    };
  },
});

test("a fault in the rest does not hide a different one in the part", () => {
  // The first fault breaks something around the summary as well, so it is left
  // for the check with the summary to report. The second does not.
  assert.deepEqual(broken(issues, { controller: twoFaults(true) }), []);
  assert.ok(summarize(issues, { controller: twoFaults(false) }));
  refused(issues, { controller: twoFaults(true) }, ["belief-sound"]);
});

/* ------------------------------------------- how often a goal can go */

/** Gives up on the part at this many reports of something gone. */
const givesUpAfter = (reports: number): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (
      observation.kind !== "act" ||
      isOfThePart(compiled.operators[observation.op]?.id) ||
      next.staleReports === mind.staleReports ||
      next.staleReports < reports
    ) {
      return next;
    }
    return compiled.operators
      .filter(({ id }) => isOfThePart(id))
      .reduce(
        (out, op) => ({ ...out, blocked: out.blocked | (1 << op.index) }),
        next,
      );
  },
});

for (const [declares, staleReports, reports] of [
  ["as few stale reports as lint lets it", 2, 2],
  ["more stale reports than the step after it needs", 9, 3],
] as const) {
  test(`a part that allows ${declares} is run again as often as in a larger ceremony`, () => {
    const part = define({ ...issues, staleReports });
    const whole = define({
      id: "whole",
      title: "Use the ticket",
      facts: { ticket, out: fact({ description: "", observable: true }) },
      operators: {
        ...part.operators,
        use: make("out", {
          requires: ["ticket"],
          consumes: ["ticket"],
          outcomes: {
            made: established("Made."),
            gone: invalidates(["ticket"], "No ticket."),
          },
        }),
      },
      goal: ["out"],
      // It has one more fact, so lint asks it for one more report.
      staleReports: Math.max(staleReports, 3),
    });
    // The vault drops the ticket all but once, and a lost reply spends it last.
    const bounds = {
      controller: givesUpAfter(reports),
      invalidations: reports - 1,
      faults: reports,
    };
    assert.deepEqual(broken(whole, bounds), ["recoverable"]);
    assert.deepEqual(broken(part, bounds), []);
    refused(part, bounds, ["recoverable"]);
  });
}
