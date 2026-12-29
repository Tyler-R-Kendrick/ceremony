/**
 * The journal says of a rest whether the run waits for it. It does where the step that
 * was asked for it is the one to do next, and not once that step is given up.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  retry,
  type Ceremony,
  type JournalEntry,
} from "../../src/kernel/index.js";

const REST = 5_000;
const step = {
  description: "",
  establishes: ["report"],
  actor: "machine",
  idempotent: true,
} as const;

/** A report is posted, twice at most, and mailed after that where `mails` says so. */
async function sent(mails: boolean) {
  const sending = defineCeremony({
    id: "sending",
    title: "sending",
    facts: {
      report: fact({
        description: "It is sent.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      post: operator({
        ...step,
        attempts: 2,
        outcomes: { done: established(""), later: retry("") },
      }),
      ...(mails
        ? {
            mail: operator({
              ...step,
              cost: 50,
              outcomes: { done: established("") },
            }),
          }
        : {}),
    },
    goal: ["report"],
  } as never) as unknown as Ceremony;
  const entries: JournalEntry[] = [];
  const vault = memoryVault();
  let clock = 1_000;
  const call = () =>
    advance(sending, {
      runId: "run",
      journal: memoryJournal(entries),
      vault,
      now: () => clock,
      adapters: {
        probes: { report: async () => ({ held: false }) },
        operators: {
          post: async () => ({ outcome: "later", retryAfter: REST }),
          mail: async () => ({ outcome: "done", values: { report: "r" } }),
        },
      } as never,
    });
  assert.equal((await call()).status, "waiting");
  clock += REST;
  const { status } = await call();
  const rests = entries.flatMap((entry) =>
    entry.kind === "end" && entry.notBefore !== undefined
      ? [{ until: entry.notBefore, goesOn: entry.goesOn }]
      : [],
  );
  return { status, rests };
}

for (const [mails, status] of [
  [false, "failed"],
  [true, "success"],
] as const) {
  test(`the rest of a last attempt keeps nobody waiting where the run ends by ${status}`, async () => {
    assert.deepEqual(await sent(mails), {
      status,
      rests: [
        { until: 1_000 + REST, goesOn: undefined },
        { until: 1_000 + 2 * REST, goesOn: true },
      ],
    });
  });
}
