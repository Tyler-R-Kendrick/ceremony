/**
 * A caller dies in the middle of its work, and values it got end before the next one
 * comes. Every goal fact is looked at, wherever it is declared and whichever of them
 * ended. That a provider asked for a rest excuses nobody but the step it was asked of.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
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
  retry,
  type Ceremony,
  type HumanAnswer,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";

const MINUTE = 60_000;
const HOURS = 180 * MINUTE;

const seen = (description: string) =>
  fact({
    description,
    value: of<string>(z.string()),
    observable: true,
    discoverable: true,
  });
const step = {
  description: "",
  actor: "machine",
  idempotent: true,
  attempts: 3,
} as const;

/** What a write is, for a caller that dies just before it makes one. */
type Write =
  | { readonly entry: JournalEntry }
  | { readonly name: string; readonly value?: unknown };
interface Reply {
  readonly outcome: string;
  /** What it gives, and how long each is good for. */
  readonly gives?: Readonly<Record<string, number>>;
  readonly retryAfter?: number;
}

/** A run kept in memory, in a world that knows when each value ends. */
function world(
  ceremony: Ceremony,
  replies: Readonly<Record<string, (nth: number) => Reply>>,
) {
  const values = new Map<string, unknown>();
  const entries: JournalEntry[] = [];
  const kept = memoryVault(values);
  const log = memoryJournal(entries);
  const good = new Map<string, { value: string; until: number }>();
  const probes: string[] = [];
  const calls: string[] = [];
  const at = { clock: 1_000 };
  const holds = (name: string) => at.clock < (good.get(name)?.until ?? 0);
  const gives = (what: Readonly<Record<string, number>>) =>
    Object.fromEntries(
      Object.entries(what).map(([name, life]) => {
        const value = `${name} ${calls.length}`;
        good.set(name, { value, until: at.clock + life });
        return [name, value];
      }),
    );
  /** One call of `advance`. It dies before the first write that `dies` picks. */
  const call = async (
    dies: (write: Write) => boolean = () => false,
    answer?: HumanAnswer,
  ) => {
    let dead = false;
    const write = async <T>(what: Write, make: () => Promise<T>) => {
      dead ||= dies(what);
      if (dead) throw new Error("the caller died");
      return make();
    };
    const vault: Vault = {
      ...kept,
      put: (name, value, over) =>
        write({ name, value }, () => kept.put(name, value, over)),
      delete: (name, over) => write({ name }, () => kept.delete(name, over)),
    };
    return advance(
      ceremony,
      {
        runId: "run",
        vault,
        journal: {
          read: log.read,
          append: (entry) => write({ entry }, () => log.append(entry)),
        },
        now: () => at.clock,
        adapters: {
          probes: Object.fromEntries(
            Object.keys(ceremony.facts).map((name) => [
              name,
              async () => {
                probes.push(name);
                return holds(name)
                  ? { held: true, value: good.get(name)?.value }
                  : { held: false };
              },
            ]),
          ),
          operators: Object.fromEntries(
            Object.entries(replies).map(([name, reply]) => [
              name,
              async () => {
                calls.push(name);
                const nth = calls.filter((one) => one === name).length;
                const { gives: what, ...rest } = reply(nth);
                return { ...rest, ...(what && { values: gives(what) }) };
              },
            ]),
          ),
        } as never,
      },
      answer,
    );
  };
  return { at, call, calls, entries, gives, good, holds, probes, values };
}

const lives = { account: Infinity, token: 10 * MINUTE, badge: 60 * MINUTE };
const orders = [
  ["account", "token", "badge"],
  ["account", "badge", "token"],
  ["token", "account", "badge"],
  ["token", "badge", "account"],
  ["badge", "account", "token"],
  ["badge", "token", "account"],
] as const;

for (const order of orders) {
  test(`every goal fact is looked at, declared as ${order.join(", ")}`, async () => {
    const ceremony = defineCeremony({
      id: "issuing",
      title: "issuing",
      facts: Object.fromEntries(order.map((name) => [name, seen(name)])),
      operators: {
        issue: operator({
          ...step,
          establishes: [...order],
          outcomes: { done: established("") },
        }),
      },
      goal: [...order],
    }) as unknown as Ceremony;

    // The token ends first, and the badge with it only when hours pass.
    for (const passes of [20 * MINUTE, HOURS]) {
      const left = { staged: 0, journaled: 0 };
      for (let nth = 0; ; nth += 1) {
        const run = world(ceremony, {
          issue: () => ({ outcome: "done", gives: lives }),
        });
        let writes = 0;
        const first = run.call(() => {
          writes += 1;
          return writes > nth;
        });
        const died = await first.then(
          () => false,
          () => true,
        );
        if (!died) break;
        // Until it had something, nothing can end. `run-over.test.ts` has the deaths
        // that come once all is stored.
        const staged = [...run.values].some(
          ([, value]) =>
            typeof value === "object" &&
            value !== null &&
            "values" in value &&
            Object.keys(value.values as object).length > 0,
        );
        if (!staged) continue;
        const said = run.entries.some(
          (entry) => entry.kind === "end" && entry.result.kind === "act",
        );
        left[said ? "journaled" : "staged"] += 1;

        run.at.clock += passes;
        assert.ok(!run.holds("token"));
        const { status } = await run.call();
        const where = `died before write ${nth}, then ${passes} ms`;
        assert.equal(status, "success", where);
        for (const name of order) {
          assert.ok(run.holds(name), `${where}: success without a ${name}`);
          assert.equal(run.values.get(name), run.good.get(name)?.value, where);
        }
      }
      assert.ok(left.staged > 0 && left.journaled > 1, JSON.stringify(left));
    }
  });
}

/** Two ways to send a report, for which a token is needed. */
const twoWays = defineCeremony({
  id: "two-ways",
  title: "two ways",
  facts: { token: seen("A token is held."), report: seen("It is sent.") },
  operators: {
    issue: operator({
      ...step,
      establishes: ["token"],
      outcomes: { done: established("") },
    }),
    post: operator({
      ...step,
      attempts: 1,
      requires: ["token"],
      establishes: ["report"],
      outcomes: { done: established(""), later: retry("") },
    }),
    mail: operator({
      ...step,
      requires: ["token"],
      establishes: ["report"],
      outcomes: { done: established(""), later: retry("") },
    }),
  },
  goal: ["token", "report"],
}) as unknown as Ceremony;

const issue = () => ({
  outcome: "done",
  gives: { token: 10 * MINUTE },
});
const sent = { outcome: "done", gives: { report: Infinity } };
const begins = (name: string, attempt: number) => (write: Write) =>
  "entry" in write &&
  write.entry.kind === "begin" &&
  write.entry.work.kind === "act" &&
  write.entry.work.operator === name &&
  write.entry.work.attempt === attempt;

/** What the first caller of a run was told last, before it died. */
function lastSaid(entries: readonly JournalEntry[]) {
  const last = entries.at(-1);
  assert.ok(last?.kind === "end" && last.result.kind === "act");
  const { operator: name, outcome } = last.result;
  return { name, outcome, rests: last.notBefore !== undefined };
}

test("a rest that one step was asked for does not excuse a caller that died before another", async () => {
  const run = world(twoWays, {
    issue,
    post: () => ({ outcome: "later", retryAfter: 5_000 }),
    mail: () => sent,
  });
  const before = begins("mail", 0);
  const alsoBefore = begins("mail", 1);
  await assert.rejects(
    run.call((write) => before(write) || alsoBefore(write)),
    /died/,
  );
  assert.deepEqual(lastSaid(run.entries), {
    name: "post",
    outcome: "later",
    rests: true,
  });
  run.at.clock += HOURS;
  assert.equal((await run.call()).status, "success");
  assert.ok(run.holds("token"), "success without a token");
  assert.deepEqual(
    run.calls.filter((name) => name === "issue"),
    ["issue", "issue"],
  );
});

test("nor does an answer to try again that asked for no rest", async () => {
  const run = world(twoWays, {
    issue,
    post: () => ({ outcome: "later" }),
    mail: (nth) => (nth === 1 ? { outcome: "later" } : sent),
  });
  let begun = 0;
  const dies = run.call((write) => {
    const mails = [0, 1, 2, 3].some((nth) => begins("mail", nth)(write));
    if (mails) begun += 1;
    return begun === 2;
  });
  await assert.rejects(dies, /died/);
  assert.deepEqual(lastSaid(run.entries), {
    name: "mail",
    outcome: "later",
    rests: false,
  });
  run.at.clock += HOURS;
  assert.equal((await run.call()).status, "success");
  assert.ok(run.holds("token"), "success without a token");
});

test("a run that was over and whose value is gone from the vault asks for that value only", async () => {
  const run = world(twoWays, { issue, post: () => sent, mail: () => sent });
  assert.equal((await run.call()).status, "success");
  run.probes.length = 0;
  run.values.delete("token");
  assert.equal((await run.call()).status, "success");
  assert.deepEqual(run.probes, ["token"]);
  assert.ok(run.entries.every((entry) => !("resumes" in entry)));
  assert.equal(run.values.get("token"), run.good.get("token")?.value);
});

test("a run whose page was open when its caller died waits for the person, and nobody looks at what it holds", async () => {
  const ceremony = defineCeremony({
    id: "asking",
    title: "asking",
    facts: { token: seen("A token is held."), consent: seen("They agree.") },
    operators: {
      issue: operator({
        ...step,
        establishes: ["token"],
        outcomes: { done: established("") },
      }),
      ask: operator({
        ...step,
        actor: "human",
        requires: ["token"],
        establishes: ["consent"],
        interface: {
          title: "Go on",
          body: "May we go on?",
          actions: [
            { id: "ok", label: "OK", outcome: "done", emphasis: "primary" },
          ],
        },
        outcomes: { done: established("") },
      }),
    },
    goal: ["token", "consent"],
  }) as unknown as Ceremony;
  const run = world(ceremony, { issue });
  // Nobody hears that the page is open: the caller dies with its answer.
  assert.equal((await run.call()).status, "awaiting");
  run.probes.length = 0;
  run.at.clock += HOURS;
  const status = await run.call();
  assert.ok(status.status === "awaiting");
  const values = run.gives({ consent: Infinity });
  const { requestId } = status.request;
  const answer = { requestId, action: "ok", values };
  assert.equal((await run.call(undefined, answer)).status, "success");
  assert.deepEqual(run.probes, []);
  assert.deepEqual(run.calls, ["issue"]);
  assert.ok(!run.holds("token"));
});

/**
 * A step that could make the token and the report, asked by the caller that resumed.
 * Its answer gives nothing, so it says nothing of the token that was found before.
 */
const givesNothing = {
  "asks to try again": { outcome: "later" },
  "says that the account is not good": { outcome: "refused" },
};

for (const [what, reply] of Object.entries(givesNothing)) {
  test(`a step that could make a goal fact and ${what} has not looked at it`, async () => {
    const ceremony = defineCeremony({
      id: "both-or-one",
      title: "both or one",
      facts: {
        account: seen("An account is good."),
        token: seen("A token is held."),
        draft: seen("The report is written."),
        report: seen("It is sent."),
      },
      operators: {
        both: operator({
          ...step,
          attempts: 1,
          requires: ["account"],
          establishes: ["token", "report"],
          outcomes: {
            done: established(""),
            later: retry(""),
            refused: invalidates(["account"], ""),
          },
        }),
        // One step more this way, so `both` is asked first.
        write: operator({
          ...step,
          establishes: ["draft"],
          outcomes: { done: established("") },
        }),
        only: operator({
          ...step,
          requires: ["draft"],
          establishes: ["report"],
          outcomes: { done: established("") },
        }),
        issue: operator({
          ...step,
          establishes: ["token"],
          outcomes: { done: established("") },
        }),
      },
      goal: ["token", "report"],
    }) as unknown as Ceremony;
    const run = world(ceremony, {
      both: () => {
        if (reply.outcome === "refused") run.good.delete("account");
        return reply;
      },
      write: () => ({ outcome: "done", gives: { draft: Infinity } }),
      only: () => sent,
      issue,
    });
    // These were there before the run. The report was not.
    run.gives({ account: Infinity, token: 10 * MINUTE });
    await assert.rejects(run.call(begins("both", 1)), /died/);
    assert.ok(run.probes.includes("token") && run.values.has("token"));
    assert.deepEqual(run.calls, []);

    run.at.clock += HOURS;
    assert.ok(!run.holds("token"));
    run.probes.length = 0;
    const { status } = await run.call();
    // The hard case: `both` was asked after the death, and another step sent the report.
    assert.deepEqual(run.calls.slice(0, 3), ["both", "write", "only"]);
    assert.ok(run.probes.includes("token"), "nobody looked at the token");
    assert.equal(status, "success");
    assert.ok(run.holds("token"), "success without a token");
    assert.equal(run.values.get("token"), run.good.get("token")?.value);
    assert.deepEqual(run.calls, ["both", "write", "only", "issue"]);
  });
}
