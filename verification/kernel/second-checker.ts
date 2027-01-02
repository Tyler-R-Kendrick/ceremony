/**
 * Two checkers, one answer.
 *
 *   node --no-experimental-webstorage --import tsx verification/kernel/second-checker.ts
 *
 * `check` and TLC are each asked about the same ceremony under the same
 * bounds: which endings can be reached, which declared outcomes are reported
 * and which properties break. TLC reads the module `toTla` makes. Any
 * difference is a mistake in one of the two and fails the run.
 *
 * What is compared:
 * - every flow in src/kernel/flows. A flow of more than MOST_STATES states is
 *   compared for every combination of up to FAULT_DEPTH faults, and its line
 *   says so;
 * - some flows under other bounds than the defaults;
 * - generated declarations, sound ones and ones the lint rules refuse, in
 *   which properties do break;
 * - a controller with one mistake, for each property.
 *
 * JOBS sets how many TLC runs go side by side (default 3), FUZZ_SEED what is
 * generated, ONLY a part of the name of the rows to run.
 */
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  check,
  toTla,
  type Ceremony,
  type CeremonyDecl,
  type OperatorDecl,
  type TlaMistake,
  type TlaOptions,
} from "../../src/kernel/index.js";
import * as exported from "../../src/kernel/flows/index.js";
import { unchecked, wellFormedDecl } from "../../tests/kernel/support.js";
import { mistakes } from "./mistakes.js";
import { answerOf, answerOfCheck, breaks, differences } from "./tlc.js";

const MOST_STATES = 100_000;
const FAULT_DEPTH = 4;
/** Most states of a generated ceremony, and how many of each kind there are. */
const SMALL = 4_000;
const SOUND = 12;
const UNSOUND = 6;

interface Outcome {
  readonly wrong: readonly string[];
  readonly said: string;
}

interface Row {
  readonly name: string;
  readonly run: () => Promise<Outcome>;
}

const list = (items: readonly string[]): string =>
  items.length === 0 ? "nothing" : items.join(", ");

async function compare(
  ceremony: Ceremony,
  options: TlaOptions,
): Promise<Outcome> {
  const result = check(ceremony, options);
  const expected = answerOfCheck(ceremony.compiled, result);
  const answer = await answerOf(toTla(ceremony, options));
  return {
    wrong: differences(answer, expected),
    said: `${expected.endings.length} endings, ${expected.outcomes.length} outcomes, ${list(expected.violated)} violated`,
  };
}

const isCeremony = (value: unknown): value is Ceremony =>
  typeof value === "object" &&
  value !== null &&
  "compiled" in value &&
  "goal" in value;

const flows = new Map<string, Ceremony>();
for (const [name, value] of [
  ...Object.entries(exported),
  ...Object.entries(exported.catalog),
]) {
  if (isCeremony(value)) flows.set(name, value as unknown as Ceremony);
}
assert.ok(flows.size > Object.keys(exported.catalog).length);

const flow = (name: string): Ceremony => {
  const found = flows.get(name);
  assert.ok(found, `no flow is called ${name}`);
  return found;
};

const flowRows: Row[] = [...flows].map(([name, ceremony]) => ({
  name,
  run: async () => {
    const whole = check(ceremony, { maxStates: MOST_STATES }).complete;
    const { wrong, said } = await compare(
      ceremony,
      whole ? {} : { faultDepth: FAULT_DEPTH },
    );
    return {
      wrong,
      said: `${whole ? "every run" : `every run of up to ${FAULT_DEPTH} faults`}: ${said}`,
    };
  },
}));

const otherBounds: readonly (readonly [string, TlaOptions])[] = [
  ["passkey", { invalidations: 2 }],
  ["federatedSignIn", { invalidations: 3 }],
  ["githubAppAccess", { invalidations: 0 }],
  ["publicAccess", { attempts: 1, invalidations: 2 }],
  ["webBotAuth", { attempts: 3 }],
  ["totpEnrolment", { faultDepth: 2, faults: 2 }],
  ["authMdClaim", { faultDepth: 3, faults: 2 }],
  ["oauthAuthorizationCode", { worlds: [["client", "refreshToken"]] }],
];

const boundRows: Row[] = otherBounds.map(([name, options]) => ({
  name: `${name} ${JSON.stringify(options)}`,
  run: () => compare(flow(name), options),
}));

/** The declaration with every operator changed. */
const each = (
  decl: CeremonyDecl,
  change: (op: OperatorDecl) => OperatorDecl,
): CeremonyDecl => ({
  ...decl,
  operators: Object.fromEntries(
    Object.entries(decl.operators).map(([id, op]) => [id, change(op)]),
  ),
});

/** Ways to break a lint rule, each of which lets a property break. */
const spoil: readonly ((decl: CeremonyDecl) => CeremonyDecl)[] = [
  // No operator can say that what it was given is gone.
  (decl) =>
    each(decl, (op) => ({
      ...op,
      outcomes: Object.fromEntries(
        Object.entries(op.outcomes).filter(
          ([, outcome]) => outcome.effect.kind !== "invalidates",
        ),
      ),
    })),
  // Every input is spent, whoever else needs it.
  (decl) => each(decl, (op) => ({ ...op, consumes: op.requires })),
];

const seed = Number(process.env.FUZZ_SEED ?? 20261116);
assert.ok(Number.isInteger(seed));

function* generated(): Generator<Row> {
  const left = { sound: SOUND, unsound: UNSOUND };
  // An operator that does more than give and take is worth a run.
  const worth = (ceremony: Ceremony): string[] | null => {
    const result = check(ceremony, { maxStates: SMALL });
    if (!result.complete || result.states < 100) return null;
    return result.violations.map((violation) => violation.property);
  };
  const row = (kind: string, index: number, ceremony: Ceremony): Row => ({
    name: `generated ${kind} ${index}`,
    run: () => compare(ceremony, {}),
  });
  for (const [index, decl] of fc
    .sample(wellFormedDecl, { seed, numRuns: 1_000 })
    .entries()) {
    if (left.sound === 0 && left.unsound === 0) return;
    const sound = unchecked(decl);
    if (left.sound > 0 && worth(sound) !== null) {
      left.sound -= 1;
      yield row("sound", index, sound);
    }
    const way = spoil[left.unsound % spoil.length] as (typeof spoil)[number];
    const spoilt = unchecked(way(decl));
    if (left.unsound > 0 && (worth(spoilt) ?? []).length > 0) {
      left.unsound -= 1;
      yield row("unsound", index, spoilt);
    }
  }
  assert.deepEqual(left, { sound: 0, unsound: 0 }, "too few were generated");
}

const mistakeRows: Row[] = (Object.keys(mistakes) as TlaMistake[]).map(
  (mistake) => ({
    name: `mistake ${mistake}`,
    run: async () => {
      const { breaks: property, controller } = mistakes[mistake];
      const ceremony = flow("totpEnrolment");
      const bounds = { faultDepth: 3 };
      const wrong: string[] = [];
      if (
        !check(ceremony, { ...bounds, controller }).violations.some(
          (violation) => violation.property === property,
        )
      ) {
        wrong.push(`check does not find a violation of ${property}`);
      }
      if (!(await breaks(toTla(ceremony, { ...bounds, mistake }), property))) {
        wrong.push(`TLC does not find a violation of ${property}`);
      }
      return { wrong, said: `both find ${property} violated` };
    },
  }),
);

const only = process.env.ONLY ?? "";
const waiting = [
  ...flowRows,
  ...boundRows,
  ...generated(),
  ...mistakeRows,
].filter((row) => row.name.includes(only));
assert.ok(waiting.length > 0, `no row is called ${only}`);

let failed = 0;
const total = waiting.length;
async function work(): Promise<void> {
  for (let row = waiting.shift(); row !== undefined; row = waiting.shift()) {
    let outcome: Outcome;
    try {
      outcome = await row.run();
    } catch (error) {
      outcome = {
        wrong: (error instanceof Error ? error.message : String(error)).split(
          "\n",
        ),
        said: "",
      };
    }
    if (outcome.wrong.length === 0) {
      console.log(`ok    ${row.name}: ${outcome.said}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${row.name}`);
      for (const line of outcome.wrong) console.log(`      ${line}`);
    }
  }
}
await Promise.all(
  Array.from({ length: Number(process.env.JOBS ?? 3) }, () => work()),
);
console.log(
  failed === 0
    ? `The two checkers agree on all ${total} rows.`
    : `The two checkers differ on ${failed} of ${total} rows. One of them is wrong.`,
);
process.exitCode = failed === 0 ? 0 : 1;
