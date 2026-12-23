/**
 * More rows for the two checkers second-checker.ts compares: small fault
 * bounds, and each thing the world or the controller may do that a flow does
 * not show.
 *
 *   node --no-experimental-webstorage --import tsx verification/kernel/bounds-and-moves.ts
 *
 * - every flow, for runs in which nothing goes wrong and in which one thing
 *   does. A bound this small leaves out most of what a controller can do, so a
 *   checker that records a step past the bound shows it here;
 * - every deliberate mistake under those bounds and one more. Some are out of
 *   reach there, and then both checkers have to say that they find nothing;
 * - generated declarations under changing bounds, a third of them with a
 *   stale budget of one and a third with every input spent;
 * - for each move in `moves`, a declaration whose answer needs that move. The
 *   move is taken out of the module, and then the two have to differ;
 * - ceremonies in which a lost write brings back what another step spent, by a
 *   step with an idempotency key and by a person's step, which has none.
 *
 * JOBS sets how many TLC runs go side by side (default 3), FUZZ_SEED what is
 * generated, ONLY a part of the name of the rows to run.
 */
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  check,
  established,
  fact,
  invalidates,
  operator,
  toTla,
  type Ceremony,
  type CeremonyDecl,
  type TlaMistake,
  type TlaModule,
  type TlaOptions,
} from "../../src/kernel/index.js";
import * as exported from "../../src/kernel/flows/index.js";
import { unchecked, wellFormedDecl } from "../../tests/kernel/support.js";
import { byHand, vouchers } from "../../tests/kernel/vouchers.js";
import { mistakes } from "./mistakes.js";
import { answerOf, answerOfCheck, breaks, differences } from "./tlc.js";

const GENERATED = 24;
const SMALL = 6_000;

interface Row {
  readonly name: string;
  /** What is wrong, one line each. */
  readonly run: () => Promise<readonly string[]>;
}

const compare = async (
  ceremony: Ceremony,
  options: TlaOptions,
  change: (module: TlaModule) => TlaModule = (module) => module,
): Promise<string[]> =>
  differences(
    await answerOf(change(toTla(ceremony, options))),
    answerOfCheck(ceremony.compiled, check(ceremony, options)),
  );

const flows = new Map<string, Ceremony>();
for (const [name, value] of [
  ...Object.entries(exported),
  ...Object.entries(exported.catalog),
]) {
  if ("compiled" in value && "goal" in value) {
    flows.set(name, value as unknown as Ceremony);
  }
}
assert.ok(flows.size > Object.keys(exported.catalog).length);

const flowRows: Row[] = [...flows].flatMap(([name, ceremony]) =>
  [0, 1].map((faultDepth) => ({
    name: `${name} ${JSON.stringify({ faultDepth })}`,
    run: () => compare(ceremony, { faultDepth }),
  })),
);

const mistakeRows: Row[] = (Object.keys(mistakes) as TlaMistake[]).flatMap(
  (mistake) =>
    [0, 1, 2].map((faultDepth) => ({
      name: `mistake ${mistake} ${JSON.stringify({ faultDepth })}`,
      run: async () => {
        const { breaks: property, controller } = mistakes[mistake];
        const ceremony = flows.get("totpEnrolment") as Ceremony;
        const inCheck = check(ceremony, {
          faultDepth,
          controller,
        }).violations.some((violation) => violation.property === property);
        const inTlc = await breaks(
          toTla(ceremony, { faultDepth, mistake }),
          property,
        );
        return inCheck === inTlc
          ? []
          : [
              `only ${inTlc ? "TLC" : "check"} finds a violation of ${property}`,
            ];
      },
    })),
);

const bounds: readonly TlaOptions[] = [
  { faultDepth: 0 },
  { faultDepth: 1, invalidations: 2 },
  { invalidations: 2 },
  { faultDepth: 2, invalidations: 0 },
  { faultDepth: 2, invalidations: 3 },
  { attempts: 3, faultDepth: 3 },
  { faultDepth: 2, faults: 2 },
];

const ways: readonly (readonly [
  string,
  (decl: CeremonyDecl) => CeremonyDecl,
])[] = [
  ["as it is", (decl) => decl],
  ["one stale report", (decl) => ({ ...decl, staleReports: 1 })],
  [
    "every input spent",
    (decl) => ({
      ...decl,
      operators: Object.fromEntries(
        Object.entries(decl.operators).map(([id, op]) => [
          id,
          { ...op, consumes: op.requires },
        ]),
      ),
    }),
  ],
];

const seed = Number(process.env.FUZZ_SEED ?? 20261116);
assert.ok(Number.isInteger(seed));

function generated(): Row[] {
  const rows: Row[] = [];
  for (const [index, decl] of fc
    .sample(wellFormedDecl, { seed, numRuns: 1_000 })
    .entries()) {
    if (rows.length === GENERATED) return rows;
    // Seven bounds and three ways: 21 rows hold every pair.
    const options = bounds[rows.length % bounds.length] as TlaOptions;
    const [way, change] = ways[
      rows.length % ways.length
    ] as (typeof ways)[number];
    const ceremony = unchecked(change(decl));
    const result = check(ceremony, { ...options, maxStates: SMALL });
    if (!result.complete || result.states < 100) continue;
    rows.push({
      name: `generated ${index}, ${way}, ${JSON.stringify(options)}`,
      run: () => compare(ceremony, options),
    });
  }
  throw new Error("too few were generated");
}

/** A machine step that works or, if it says so, finds a fact gone. */
const step = (
  establishes: readonly string[],
  more: {
    readonly requires?: readonly string[];
    readonly consumes?: readonly string[];
    readonly cost?: number;
    readonly gone?: string;
  } = {},
) =>
  operator({
    description: "A step.",
    establishes,
    requires: more.requires ?? [],
    consumes: more.consumes ?? [],
    actor: "machine",
    idempotent: false,
    cost: more.cost ?? 1,
    outcomes: {
      ok: established("Done."),
      ...(more.gone === undefined
        ? {}
        : { gone: invalidates([more.gone], "It is gone.") }),
    },
  });

const seen = { observable: true, discoverable: true } as const;

/** A line of the module, what stands in its place without the move, and where that shows. */
const moves: Readonly<
  Record<
    string,
    {
      readonly line: string;
      readonly without: string;
      readonly options: TlaOptions;
      readonly decl: Pick<CeremonyDecl, "facts" | "operators" | "goal"> &
        Partial<CeremonyDecl>;
    }
  >
> = {
  "the vault drops a value": {
    line: "\\/ Drop(step)\n",
    without: "\\/ FALSE\n",
    options: {},
    decl: {
      // One stale report ends the run, and only a drop can bring it about.
      staleReports: 1,
      facts: { key: fact({ description: "A key is held.", observable: true }) },
      operators: { make: step(["key"]) },
      goal: ["key"],
    },
  },
  "a lost write lands late": {
    line: "\\/ Landing\n",
    without: "\\/ FALSE\n",
    // Only a step takes anything away here, so only a late one does it unseen.
    options: { invalidations: 0 },
    decl: {
      facts: {
        account: fact({ description: "There is an account.", ...seen }),
        session: fact({
          description: "A session is open.",
          requires: ["account"],
          volatile: true,
          ...seen,
        }),
        token: fact({
          description: "A token is held.",
          requires: ["account"],
          volatile: true,
          observable: true,
        }),
      },
      operators: {
        both: step(["session", "account"], { cost: 2 }),
        // Spends the account it rests on, late if its reply is lost.
        mint: step(["token"], { consumes: ["account"] }),
        open: step(["session"], { cost: 3, gone: "token" }),
        join: step(["account"]),
      },
      goal: ["session", "token"],
    },
  },
  "the environment removes a fact": {
    line: "\\/ Removal\n",
    without: "\\/ FALSE\n",
    options: {},
    decl: {
      facts: {
        key: fact({ description: "A key is held.", volatile: true, ...seen }),
        token: fact({ description: "A token is held.", ...seen }),
      },
      operators: {
        make: step(["key"]),
        mint: step(["token"], { requires: ["key"], gone: "key" }),
      },
      goal: ["token"],
    },
  },
  "what a lost fact rests on is looked at again": {
    line: "(doubted \\cup (BelowAll(suspected) \\cap Observable))",
    without: "doubted",
    options: { faultDepth: 1 },
    decl: {
      facts: {
        account: fact({ description: "There is an account.", ...seen }),
        session: fact({
          description: "A session is open.",
          requires: ["account"],
          volatile: true,
          ...seen,
        }),
        token: fact({
          description: "A token is held.",
          requires: ["session"],
          volatile: true,
          observable: true,
        }),
      },
      operators: { mint: step(["token"], { cost: 5, gone: "session" }) },
      goal: ["token", "account"],
    },
  },
};

const moveRows: Row[] = Object.entries(moves).map(([name, move]) => ({
  name: `needs: ${name}`,
  run: async () => {
    const ceremony = unchecked({ id: "move", title: "move", ...move.decl });
    const wrong = await compare(ceremony, move.options);
    const without = await compare(ceremony, move.options, (module) => {
      const parts = module.text.split(move.line);
      assert.equal(parts.length, 2, `the module has no one line ${move.line}`);
      return { ...module, text: parts.join(move.without) };
    });
    return without.length > 0
      ? wrong
      : [...wrong, "the answers are the same without it"];
  },
}));

const spentRows: Row[] = (
  [
    ["with a key", vouchers],
    ["asked of a person", byHand(true, 3)],
    ["asked of a person once", byHand(false, 3)],
  ] as const
).map(([name, ceremony]) => ({
  name: `spent, then made by a lost write: ${name}`,
  run: () => compare(ceremony, { invalidations: 1 }),
}));

const only = process.env.ONLY ?? "";
const waiting = [
  ...moveRows,
  ...spentRows,
  ...mistakeRows,
  ...generated(),
  ...flowRows,
].filter((row) => row.name.includes(only));
assert.ok(waiting.length > 0, `no row is called ${only}`);

let failed = 0;
const total = waiting.length;
async function work(): Promise<void> {
  for (let row = waiting.shift(); row !== undefined; row = waiting.shift()) {
    const wrong = await row
      .run()
      .catch((error: unknown) =>
        (error instanceof Error ? error.message : String(error)).split("\n"),
      );
    console.log(`${wrong.length === 0 ? "ok   " : "FAIL "} ${row.name}`);
    for (const line of wrong) console.log(`      ${line}`);
    if (wrong.length > 0) failed += 1;
  }
}
await Promise.all(
  Array.from({ length: Number(process.env.JOBS ?? 3) }, () => work()),
);
console.log(
  failed === 0
    ? `All ${total} rows are as they should be.`
    : `${failed} of ${total} rows are not.`,
);
process.exitCode = failed === 0 ? 0 : 1;
