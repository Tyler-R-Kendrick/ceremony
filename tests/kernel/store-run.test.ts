/**
 * What a run keeps in a vault beside the facts, and what becomes of a change
 * that is refused.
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
  JournalConflict,
  memoryJournal,
  memoryVault,
  of,
  operator,
  sameData,
  type Ceremony,
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";

/** A code only its maker knows, shown to the person who confirms it. */
const confirming = defineCeremony({
  id: "confirming",
  title: "confirming",
  facts: {
    code: fact({ description: "", value: of<string>(), longest: 20 }),
    consent: fact({
      description: "",
      value: of<string>(z.string()),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["code"],
      actor: "machine",
      idempotent: true,
      outcomes: { made: established("") },
    }),
    confirm: operator({
      description: "",
      establishes: ["consent"],
      requires: ["code"],
      actor: "human",
      idempotent: true,
      outcomes: {
        confirmed: established(""),
        stale: invalidates(["code"], ""),
      },
      interface: {
        title: "Confirm",
        body: "Is this the code you see?",
        shows: ["code"],
        actions: [
          {
            id: "yes",
            label: "Yes",
            outcome: "confirmed",
            emphasis: "primary",
          },
          { id: "no", label: "No", outcome: "stale", emphasis: "secondary" },
        ],
      },
    }),
  },
  goal: ["consent"],
}) as unknown as Ceremony;

interface Around {
  readonly vault?: Vault;
  readonly journal?: Journal;
  readonly now?: () => number;
}

function shop() {
  const values = new Map<string, unknown>();
  const entries: JournalEntry[] = [];
  const vault = memoryVault(values);
  const journal = memoryJournal(entries);
  let made = 0;
  const call = ({
    answer,
    ...over
  }: Around & { readonly answer?: HumanAnswer } = {}) =>
    advance(
      confirming,
      {
        runId: "run",
        journal,
        vault,
        adapters: {
          probes: { consent: async () => ({ held: false }) },
          operators: {
            make: async () => {
              made += 1;
              return { outcome: "made", values: { code: `code ${made}` } };
            },
          },
        } as never,
        ...over,
      },
      answer,
    );
  const page = async (over: Around = {}) => {
    const status = await call(over);
    assert.ok(status.status === "awaiting", status.status);
    return status.request;
  };
  const pages = () =>
    [...values.keys()].filter((key) => key.startsWith("#page"));
  return { values, entries, vault, journal, call, page, pages };
}

test("a page whose record the vault lost is asked anew, not shown with what is there now", async () => {
  const s = shop();
  const first = await s.page();
  assert.deepEqual(first.shows, { code: "code 1" });
  for (const key of s.pages()) s.values.delete(key);
  s.values.set("code", "changed since");
  const second = await s.page();
  assert.notEqual(second.requestId, first.requestId);
  assert.deepEqual(second.shows, { code: "changed since" });
});

test("an answer to a page whose record the vault lost is still taken", async () => {
  const s = shop();
  const { requestId } = await s.page();
  s.values.clear();
  const answer = { requestId, action: "yes", values: { consent: "given" } };
  assert.equal((await s.call({ answer })).status, "success");
});

test("the journal names a page and never what it shows", async () => {
  const s = shop();
  await s.page();
  assert.ok(!JSON.stringify(s.entries).includes("code 1"));
  assert.equal(s.pages().length, 1);
});

test("a person's report about a page drops what it showed, and nothing stored since", async () => {
  for (const since of [undefined, "code of another run"]) {
    const s = shop();
    const { requestId } = await s.page();
    if (since !== undefined) await s.vault.put("code", since);
    const dropped: unknown[] = [];
    const vault: Vault = {
      ...s.vault,
      delete: async (name, ...rest) => {
        const before = s.values.get(name);
        const done = await s.vault.delete(name, ...rest);
        if (name === "code") dropped.push([before, done, s.values.get(name)]);
        return done;
      },
    };
    const status = await s.call({ vault, answer: { requestId, action: "no" } });
    assert.ok(status.status === "awaiting");
    assert.deepEqual(dropped, [
      since === undefined ? ["code 1", true, undefined] : [since, false, since],
    ]);
  }
});

test("a page is shown as it was wherever the process that opened it stops", async () => {
  let died = true;
  let shown = 0;
  for (let left = 0; died; left += 1) {
    const s = shop();
    died = false;
    let writes = left;
    const write = async <T>(change: () => Promise<T>): Promise<T> => {
      if (writes === 0) died = true;
      if (died) throw new Error("the process died");
      writes -= 1;
      return change();
    };
    const vault: Vault = {
      ...s.vault,
      put: (...given) => write(() => s.vault.put(...given)),
      delete: (...given) => write(() => s.vault.delete(...given)),
    };
    const journal: Journal = {
      read: s.journal.read,
      append: (entry) => write(() => s.journal.append(entry)),
    };
    let clock = 0;
    const now = () => clock;
    await s.call({ vault, journal, now }).catch(() => undefined);
    const open = s.entries.at(-1);
    const opened =
      open?.kind === "begin" &&
      open.work.kind === "act" &&
      open.work.operator === "confirm";
    clock += 24 * 60 * 60 * 1000;
    const request = await s.page({ now });
    if (opened) {
      shown += 1;
      assert.equal(request.requestId, `run:confirm:${open.seq}`);
      assert.deepEqual(request.shows, { code: "code 1" });
    }
    const { requestId } = request;
    const answer = { requestId, action: "yes", values: { consent: "given" } };
    const done = await s.call({ answer, now });
    assert.equal(done.status, "success");
    assert.deepEqual(s.pages(), []);
  }
  assert.ok(shown > 1, `only ${shown} stops with the page open`);
});

test("of two callers that open one page at once, the page shown is the one the journal names", async () => {
  // The second caller stops before each of its calls in turn; meanwhile the
  // first opens the page.
  let stopped = true;
  let races = 0;
  for (let before = 0; stopped; before += 1) {
    const s = shop();
    // Both start where the code has just been made.
    const until: Journal = {
      read: s.journal.read,
      append: async (entry) => {
        if (
          entry.kind === "begin" &&
          entry.work.kind === "act" &&
          entry.work.operator === "confirm"
        ) {
          throw new Error("stop here");
        }
        await s.journal.append(entry);
      },
    };
    await assert.rejects(s.call({ journal: until }), /stop here/);
    let calls = 0;
    let first: Awaited<ReturnType<typeof s.page>> | undefined;
    stopped = false;
    const wait = async (): Promise<void> => {
      calls += 1;
      if (calls !== before + 1) return;
      stopped = true;
      // Another run has a new code by now, so the two pages may differ.
      await s.vault.put("code", "newer");
      first = await s.page();
    };
    const gated = <T extends object>(target: T): T =>
      Object.fromEntries(
        Object.entries(target).map(([key, act]) => [
          key,
          async (...given: unknown[]) => {
            await wait();
            return (act as (...all: unknown[]) => unknown)(...given);
          },
        ]),
      ) as T;
    const second = await s
      .call({ vault: gated(s.vault), journal: gated(s.journal) })
      .catch((error: unknown) => {
        if (!(error instanceof JournalConflict)) throw error;
        return undefined;
      });
    if (first === undefined) continue;
    races += 1;
    const again = await s.page();
    if (second !== undefined) {
      assert.ok(second.status === "awaiting");
      assert.deepEqual(second.request, again);
    }
    assert.deepEqual(again, first, `stopped before call ${before + 1}`);
  }
  assert.ok(races > 5, `only ${races} races`);
});

/** A key that is replaced at a step that also uses it. */
const renewing = defineCeremony({
  id: "renewing",
  title: "renewing",
  facts: {
    key: fact({ description: "", value: of<string>() }),
    file: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    renew: operator({
      description: "",
      establishes: ["key", "file"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      outcomes: { renewed: established(""), spent: invalidates(["key"], "") },
    }),
  },
  goal: ["file"],
});

test("a value just made is stored though another run drops the one it replaces, and never over another's", async () => {
  for (const [change, left] of [
    [(vault: Vault) => vault.delete("key"), "key 2"],
    [(vault: Vault) => vault.put("key", "another's"), "another's"],
  ] as const) {
    const values = new Map<string, unknown>([["key", "key 1"]]);
    const vault = memoryVault(values);
    const status = await advance(renewing as never, {
      runId: "run",
      journal: memoryJournal(),
      vault,
      adapters: {
        probes: { file: async () => ({ held: false }) },
        operators: {
          renew: async () => {
            await change(vault);
            return {
              outcome: "renewed",
              values: { key: "key 2", file: "file" },
            };
          },
        },
      } as never,
    });
    assert.equal(status.status, "success");
    assert.equal(values.get("key"), left);
  }
});

test("a finding equal to what is stored writes nothing", async () => {
  const values = new Map<string, unknown>([
    ["file", { name: "file", at: [1] }],
  ]);
  const inner = memoryVault(values);
  const written: string[] = [];
  const status = await advance(renewing as never, {
    runId: "run",
    journal: memoryJournal(),
    vault: {
      ...inner,
      put: async (name, ...rest) => {
        written.push(name);
        return inner.put(name, ...rest);
      },
    },
    adapters: {
      probes: {
        file: async () => ({ held: true, value: { name: "file", at: [1] } }),
      },
      operators: {},
    } as never,
  });
  assert.equal(status.status, "success");
  assert.deepEqual(written, []);
});

test("only plain data with the same content is the same", () => {
  const equal = [
    [1, 1],
    [NaN, NaN],
    [null, null],
    [undefined, undefined],
    [[], []],
    [
      { a: [1, { b: "c" }], d: undefined },
      { d: undefined, a: [1, { b: "c" }] },
    ],
  ];
  for (const [a, b] of equal) assert.equal(sameData(a, b), true);
  const other = [
    [1, "1"],
    [null, {}],
    [{}, null],
    [{}, []],
    [[1], [1, 2]],
    [{ a: 1 }, { a: 2 }],
    [{ a: undefined }, { b: undefined }],
    [{ a: 1 }, { a: 1, b: 2 }],
    [new Date(0), new Date(1)],
    [new Map([[1, 2]]), new Map()],
  ];
  for (const [a, b] of other) assert.equal(sameData(a, b), false);
});
