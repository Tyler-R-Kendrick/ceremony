import assert from "node:assert/strict";
import fc from "fast-check";
import { z } from "zod";
import {
  absorb,
  decide,
  defineCeremony,
  of,
  validate,
  type Ceremony,
  type CeremonyDecl,
  type Controller,
  type FactDecl,
  type OperatorDecl,
  type OutcomeDecl,
} from "../../src/kernel/index.js";
import { bits } from "../../src/kernel/ceremony.js";
import { measure, sheetLayout } from "../../src/kernel/interface/sheet.js";

export const options = {
  seed: Number(process.env.FUZZ_SEED ?? 20261116),
  numRuns: Number(process.env.FUZZ_RUNS ?? 200),
};
assert.ok(Number.isInteger(options.seed));
assert.ok(Number.isInteger(options.numRuns) && options.numRuns > 0);

/**
 * What the layout keeps beside the label of a button for the page's padding
 * and border, both sides together, in pixels. It is read off a button in a
 * row, whose width is this much and a multiple of what a character takes, so
 * the tests need no number of their own. That the page draws exactly this much
 * is checked in `tests/browser/kernel-harness.spec.ts`.
 */
export function buttonSides(): number {
  const layout = sheetLayout({
    title: "Connect",
    body: "",
    actions: [
      {
        id: "go",
        label: "Connect an account",
        outcome: "ok",
        emphasis: "primary",
      },
    ],
  });
  const wide = (advance: number): number =>
    measure(layout, { width: 1280, scale: 1, advance }).boxes["action:go"]
      ?.width ?? Number.NaN;
  return 2 * wide(0.5) - wide(1);
}

/** Compile a declaration without refusing it, to show what each lint rule prevents. */
export function unchecked(decl: CeremonyDecl): Ceremony {
  const { compiled } = validate(decl);
  assert.ok(compiled !== null);
  return { ...decl, compiled, warnings: [] };
}

/**
 * The same ceremony with every value checked only as a string, for scripted
 * worlds that make up their values. The rest of the declaration is unchanged.
 */
export function withStringValues(ceremony: Ceremony): Ceremony {
  const facts: Record<string, FactDecl> = {};
  for (const [name, declared] of Object.entries(ceremony.facts)) {
    facts[name] = { ...declared, value: of<string>(z.string()) };
  }
  const decl: CeremonyDecl = {
    id: ceremony.id,
    title: ceremony.title,
    facts,
    operators: ceremony.operators,
    goal: ceremony.goal,
    ...(ceremony.probeAttempts === undefined
      ? {}
      : { probeAttempts: ceremony.probeAttempts }),
    ...(ceremony.staleReports === undefined
      ? {}
      : { staleReports: ceremony.staleReports }),
  };
  return defineCeremony(decl as never) as unknown as Ceremony;
}

interface FactShape {
  readonly requires: readonly number[];
  readonly volatile: boolean;
  readonly observable: boolean;
  readonly discoverable: boolean;
}

interface OperatorShape {
  readonly establishes: number;
  readonly alsoEstablishes: number | null;
  readonly requires: readonly number[];
  readonly consumesFirst: boolean;
  readonly human: boolean;
  readonly idempotent: boolean;
  readonly cost: number;
  readonly attempts: number;
  readonly vague: boolean;
  readonly extras: readonly ("retry" | "unsure" | "blocked" | "terminal")[];
}

const factName = (index: number): string => `f${index}`;

function closure(
  facts: readonly FactShape[],
  seed: readonly number[],
): number[] {
  const out = new Set<number>();
  const visit = (f: number): void => {
    if (out.has(f)) return;
    out.add(f);
    for (const dep of (facts[f] as FactShape).requires) visit(dep);
  };
  for (const f of seed) visit(f);
  return [...out];
}

function dependents(facts: readonly FactShape[], f: number): number[] {
  return facts
    .map((_, index) => index)
    .filter((index) => closure(facts, [index]).includes(f));
}

function build(
  facts: readonly FactShape[],
  operators: readonly OperatorShape[],
  goal: readonly number[],
): CeremonyDecl {
  const factDecls: Record<string, FactDecl> = {};
  // A goal has to be observable, and what can be observed rests only on what
  // can be observed: so everything a goal rests on is observable too.
  const underGoal = new Set(closure(facts, goal));
  const visible: boolean[] = [];
  facts.forEach((shape, index) => {
    visible[index] =
      underGoal.has(index) ||
      (shape.observable &&
        shape.requires.every((dep) => visible[dep] === true));
  });
  facts.forEach((shape, index) => {
    factDecls[factName(index)] = {
      description: factName(index),
      requires: shape.requires.map(factName),
      volatile: shape.volatile,
      observable: visible[index] === true,
      discoverable: visible[index] === true && shape.discoverable,
      secret: false,
      given: false,
      value: of<string>(z.string()),
    };
  });
  const operatorDecls: Record<string, OperatorDecl> = {};
  const shapes = operators.map((shape) => {
    const establishes = [
      ...new Set(
        shape.alsoEstablishes === null
          ? [shape.establishes]
          : [shape.establishes, shape.alsoEstablishes],
      ),
    ];
    const requires = shape.requires.filter((f) => !establishes.includes(f));
    const needed = closure(facts, [
      ...requires,
      ...closure(facts, establishes).filter((f) => !establishes.includes(f)),
    ]);
    return { shape, establishes, requires, needed };
  });
  const goalNeeds = closure(facts, goal);
  shapes.forEach(({ shape, establishes, requires, needed }, index) => {
    // A single-use fact is an input to exactly one step: not a goal, nothing
    // rests on it, and no other operator reads it.
    const first = requires[0];
    const consumes =
      shape.consumesFirst &&
      first !== undefined &&
      dependents(facts, first).length === 1 &&
      !goalNeeds.includes(first) &&
      shapes.every((other, at) => at === index || !other.needed.includes(first))
        ? [first]
        : [];
    const outcomes: Record<string, OutcomeDecl> = {
      ok: { effect: { kind: "established" }, description: "ok" },
    };
    for (const extra of new Set(shape.extras)) {
      outcomes[extra] =
        extra === "terminal"
          ? {
              effect: { kind: "terminal", reason: `stop-${index}` },
              description: extra,
            }
          : { effect: { kind: extra }, description: extra };
    }
    const fallible = needed.filter(
      (f) =>
        consumes.includes(f) ||
        closure(facts, [f]).some((g) => (facts[g] as FactShape).volatile),
    );
    for (const f of fallible) {
      outcomes[`lost-${factName(f)}`] = {
        effect: { kind: "invalidates", facts: [factName(f)] },
        description: "stale",
      };
    }
    // Sometimes an operator can only say "one of these two is gone". That is
    // allowed when a probe can check both and everything resting on them.
    const [one, other] = fallible;
    const checkable = (f: number): boolean =>
      dependents(facts, f).every((g) => visible[g] === true);
    if (
      shape.vague &&
      one !== undefined &&
      other !== undefined &&
      checkable(one) &&
      checkable(other)
    ) {
      outcomes["lost-either"] = {
        effect: {
          kind: "invalidates",
          facts: [factName(one), factName(other)],
        },
        description: "stale",
      };
    }
    operatorDecls[`op${index}`] = {
      description: `op${index}`,
      establishes: establishes.map(factName),
      requires: requires.map(factName),
      consumes: consumes.map(factName),
      actor: shape.human ? "human" : "machine",
      idempotent: shape.idempotent,
      cost: shape.cost,
      attempts: shape.attempts,
      outcomes,
      ...(shape.human
        ? {
            interface: {
              title: `op${index}`,
              body: "",
              actions: [
                { id: "go", label: "Go", outcome: "ok", emphasis: "primary" },
              ],
            },
          }
        : {}),
    };
  });
  return {
    id: "generated",
    title: "generated",
    facts: factDecls,
    operators: operatorDecls,
    goal: [...new Set(goal)].map(factName),
  };
}

/** Random declarations that pass every lint rule. */
export const wellFormedDecl: fc.Arbitrary<CeremonyDecl> = fc
  .integer({ min: 2, max: 5 })
  .chain((count) => {
    const fact = (index: number): fc.Arbitrary<FactShape> =>
      fc.record({
        requires:
          index === 0
            ? fc.constant([])
            : fc.uniqueArray(fc.integer({ min: 0, max: index - 1 }), {
                maxLength: 2,
              }),
        volatile: fc.boolean(),
        observable: fc.boolean(),
        discoverable: fc.boolean(),
      });
    const op = (establishes: number): fc.Arbitrary<OperatorShape> =>
      fc.record({
        establishes: fc.constant(establishes),
        alsoEstablishes: fc.option(fc.integer({ min: 0, max: count - 1 }), {
          freq: 5,
          nil: null,
        }),
        requires: fc.uniqueArray(fc.integer({ min: 0, max: count - 1 }), {
          maxLength: 2,
        }),
        consumesFirst: fc.boolean(),
        human: fc.boolean(),
        idempotent: fc.boolean(),
        cost: fc.integer({ min: 1, max: 5 }),
        attempts: fc.integer({ min: 1, max: 3 }),
        vague: fc.boolean(),
        extras: fc.array(
          fc.constantFrom(
            "retry" as const,
            "unsure" as const,
            "blocked" as const,
            "terminal" as const,
          ),
          { maxLength: 3 },
        ),
      });
    return fc
      .record({
        facts: fc.tuple(
          ...Array.from({ length: count }, (_, index) => fact(index)),
        ),
        base: fc.tuple(
          ...Array.from({ length: count }, (_, index) => op(index)),
        ),
        spare: fc.array(
          fc.integer({ min: 0, max: count - 1 }).chain((index) => op(index)),
          { maxLength: 3 },
        ),
        goal: fc.uniqueArray(fc.integer({ min: 0, max: count - 1 }), {
          minLength: 1,
          maxLength: 2,
        }),
      })
      .map(({ facts, base, spare, goal }) =>
        build(facts, [...base, ...spare], goal),
      );
  })
  .filter(
    (decl) =>
      !validate(decl).issues.some((issue) => issue.severity === "error"),
  );

/**
 * Cheapest total cost to reach the goal, computed without the planner: a plain
 * relaxation over every set of facts, written against the declaration's names.
 */
export function cheapestCost(
  decl: CeremonyDecl,
  held: readonly string[],
): number {
  const names = Object.keys(decl.facts);
  const below = (seed: readonly string[]): Set<string> => {
    const out = new Set<string>();
    const visit = (name: string): void => {
      if (out.has(name)) return;
      out.add(name);
      for (const dep of (decl.facts[name] as FactDecl).requires) visit(dep);
    };
    for (const name of seed) visit(name);
    return out;
  };
  const above = (name: string): string[] =>
    names.filter((other) => below([other]).has(name));
  const encode = (set: ReadonlySet<string>): number =>
    names.reduce(
      (mask, name, i) => (set.has(name) ? mask | (1 << i) : mask),
      0,
    );
  const decode = (mask: number): Set<string> =>
    new Set(names.filter((_, i) => (mask & (1 << i)) !== 0));
  const size = 1 << names.length;
  const cost = new Array<number>(size).fill(Infinity);
  for (let mask = 0; mask < size; mask += 1) {
    if (decl.goal.every((name) => decode(mask).has(name))) cost[mask] = 0;
  }
  const moves = Object.values(decl.operators).map((op) => {
    const needs = below([
      ...op.requires,
      ...[...below(op.establishes)].filter(
        (name) => !op.establishes.includes(name),
      ),
    ]);
    const removes = new Set(op.consumes.flatMap((name) => above(name)));
    return { op, needs, removes };
  });
  for (let changed = true; changed;) {
    changed = false;
    for (let mask = 0; mask < size; mask += 1) {
      const state = decode(mask);
      for (const { op, needs, removes } of moves) {
        if ([...needs].some((name) => !state.has(name))) continue;
        const next = new Set([...state].filter((name) => !removes.has(name)));
        for (const name of op.establishes) next.add(name);
        const through = op.cost + (cost[encode(next)] as number);
        if (through < (cost[mask] as number)) {
          cost[mask] = through;
          changed = true;
        }
      }
    }
  }
  return cost[encode(below(held))] as number;
}

/**
 * What a starting controller can know of a world: all of it. Probes see what
 * can be observed, and the rest it already holds.
 */
export function knowable(
  decl: CeremonyDecl,
  world: readonly string[],
): string[] {
  const out = new Set<string>();
  const visit = (name: string): void => {
    if (out.has(name)) return;
    out.add(name);
    for (const dep of (decl.facts[name] as FactDecl).requires) visit(dep);
  };
  for (const name of world) visit(name);
  return [...out];
}

/** These facts and everything they cannot hold without. */
export function supports(
  facts: Readonly<Record<string, FactDecl>>,
  seed: readonly string[],
): Set<string> {
  const out = new Set<string>();
  const visit = (name: string): void => {
    if (out.has(name)) return;
    out.add(name);
    for (const dep of (facts[name] as FactDecl).requires) visit(dep);
  };
  for (const name of seed) visit(name);
  return out;
}

/** The names of an operator's declared facts, each one replaced. */
function renameOperator(
  op: OperatorDecl,
  fact: (name: string) => string,
  prefix: string,
): OperatorDecl {
  const outcomes: Record<string, OutcomeDecl> = {};
  for (const [tag, outcome] of Object.entries(op.outcomes)) {
    const { effect } = outcome;
    if (effect.kind === "invalidates") {
      outcomes[tag] = {
        ...outcome,
        effect: { kind: "invalidates", facts: effect.facts.map(fact) },
      };
    } else if (effect.kind === "terminal") {
      outcomes[tag] = {
        ...outcome,
        effect: { kind: "terminal", reason: `${prefix}${effect.reason}` },
      };
    } else {
      outcomes[tag] = outcome;
    }
  }
  return {
    ...op,
    establishes: op.establishes.map(fact),
    requires: op.requires.map(fact),
    consumes: op.consumes.map(fact),
    outcomes,
  };
}

function renameDecl(
  decl: CeremonyDecl,
  prefix: string,
  seam: Readonly<Record<string, string>> = {},
): CeremonyDecl {
  const fact = (name: string): string => seam[name] ?? `${prefix}${name}`;
  return {
    id: prefix,
    title: prefix,
    goal: decl.goal.map(fact),
    facts: Object.fromEntries(
      Object.entries(decl.facts).map(([name, declared]) => [
        fact(name),
        { ...declared, requires: declared.requires.map(fact) },
      ]),
    ),
    operators: Object.fromEntries(
      Object.entries(decl.operators).map(([id, op]) => [
        `${prefix}${id}`,
        renameOperator(op, fact, prefix),
      ]),
    ),
  };
}

/**
 * Two parts of one ceremony. The rest reads one fact the part establishes, its
 * goal, and nothing inside the part. Operators of the part are named `a-`,
 * those of the rest `b-`.
 */
export interface Pair {
  /** A ceremony of its own, whose goal is the seam. */
  readonly part: CeremonyDecl;
  /** Everything else, with the seam and its supports among its facts. */
  readonly rest: CeremonyDecl;
  readonly seam: string;
}

/** The two parts as one ceremony. */
export function wholeOf({ part, rest }: Pair): CeremonyDecl {
  return {
    id: "whole",
    title: "whole",
    facts: { ...part.facts, ...rest.facts },
    operators: { ...part.operators, ...rest.operators },
    goal: rest.goal,
  };
}

/** The same ceremony with one operator, `part`, in place of the part. */
export function wholeWith({ rest }: Pair, summary: OperatorDecl): CeremonyDecl {
  return {
    id: "whole",
    title: "whole",
    facts: rest.facts,
    operators: { part: summary, ...rest.operators },
    goal: rest.goal,
  };
}

function join(
  first: CeremonyDecl,
  second: CeremonyDecl,
  other: boolean,
  dear: boolean,
): Pair {
  const renamed = renameDecl(first, "a-");
  const seam = renamed.goal[0] as string;
  const part: CeremonyDecl = {
    ...renamed,
    goal: [seam],
    operators: Object.fromEntries(
      Object.entries(renamed.operators).map(([id, op]) => [
        id,
        { ...op, cost: dear ? op.cost * 1024 : op.cost / 1024 },
      ]),
    ),
  };
  const above = renameDecl(second, "b-", { f0: seam });
  const under = supports(part.facts, [seam]);
  const facts: Record<string, FactDecl> = { ...above.facts };
  for (const name of under) facts[name] = part.facts[name] as FactDecl;

  const operators: Record<string, OperatorDecl> = {};
  for (const [id, op] of Object.entries(above.operators)) {
    let establishes = op.establishes;
    if (establishes.includes(seam)) {
      // Another way to the seam makes all of it, so the rest never builds on
      // something the part had only half done.
      if (!other || id !== "b-op0") continue;
      establishes = [...new Set([...establishes, ...under])];
    }
    // The seam may be volatile where the fact it stands for was not.
    const needed = new Set([
      ...supports(facts, op.requires),
      ...[...supports(facts, establishes)].filter(
        (name) => !establishes.includes(name),
      ),
    ]);
    const outcomes: Record<string, OutcomeDecl> = { ...op.outcomes };
    for (const name of needed) {
      if (under.has(name) && name !== seam) continue;
      const lossy = [...supports(facts, [name])].some(
        (support) => (facts[support] as FactDecl).volatile,
      );
      if (lossy) {
        outcomes[`lost-${name}`] = {
          effect: { kind: "invalidates", facts: [name] },
          description: "stale",
        };
      }
    }
    operators[id] = { ...op, establishes, outcomes };
  }
  return {
    part,
    rest: { id: "rest", title: "rest", facts, operators, goal: above.goal },
    seam,
  };
}

const accepted = (decl: CeremonyDecl): boolean =>
  !validate(decl).issues.some((issue) => issue.severity === "error");

const smallDecl = wellFormedDecl.filter(
  (decl) =>
    Object.keys(decl.facts).length <= 3 &&
    Object.keys(decl.operators).length <= 4,
);

/**
 * Random pairs whose whole passes every lint rule and whose rest uses the
 * seam, and whose part can make the seam from nothing. In half of them the
 * rest may have another way to the seam. The part
 * costs far less or far more than the rest, so no way through the rest is
 * cheaper than one way through the part and dearer than another: the run would
 * leave the part half way for it and come back, and a summary is one step.
 */
export const wellFormedPair: fc.Arbitrary<Pair> = fc
  .tuple(smallDecl, smallDecl, fc.boolean(), fc.boolean())
  .map(([first, second, other, dear]) => join(first, second, other, dear))
  .filter(
    (pair) =>
      accepted(pair.part) &&
      Number.isFinite(cheapestCost(pair.part, [])) &&
      accepted(wholeOf(pair)) &&
      Object.values(pair.rest.operators).some((op) =>
        supports(pair.rest.facts, [...op.requires, ...op.establishes]).has(
          pair.seam,
        ),
      ),
  );

/**
 * A faulty controller. While the lost reply of one of these steps is unsettled
 * it takes what the step would have made for absent, without asking a probe,
 * and so may make again what the lost write did make.
 */
export function doubtsWhatMayHaveLanded(
  mine: (id: string) => boolean,
): Controller {
  return {
    absorb,
    decide: (compiled, mind) => {
      let doubted = 0;
      for (const index of bits(mind.unsettled)) {
        const op = compiled.operators[index];
        if (op !== undefined && mine(op.id)) doubted |= op.establishes;
      }
      return decide(compiled, {
        ...mind,
        absent: mind.absent | (doubted & ~mind.held),
      });
    },
  };
}
