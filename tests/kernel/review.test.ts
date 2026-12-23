/**
 * Regressions from an independent review of the kernel. Each test is one of
 * its confirmed findings, stated as the behaviour that now holds. The last
 * test is not from that review: it covers journals written before or after a
 * declaration gained a deadline.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { z } from "zod";
import {
  absorb,
  advance,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  JournalConflict,
  JournalMismatch,
  memoryJournal,
  memoryVault,
  of,
  operator,
  replay,
  retry,
  unsure,
  validate,
  type Ceremony,
  type CeremonyDecl,
  type Controller,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  exact,
  interval,
  type Interval,
} from "../../src/kernel/interface/algebras.js";
import { prove } from "../../src/kernel/interface/prove.js";
import {
  measure,
  proveSheet,
  sheetLayout,
  wrappedLines,
} from "../../src/kernel/interface/sheet.js";
import { run, Tape } from "../../src/kernel/interface/tape.js";
import { options } from "./support.js";

const errors = (decl: CeremonyDecl): string[] =>
  validate(decl)
    .issues.filter((issue) => issue.severity === "error")
    .map((issue) => issue.rule);

test("an invalidation that names several facts is refused when something resting on them cannot be probed", () => {
  const decl = {
    id: "files",
    title: "files",
    facts: {
      session: fact({ description: "", observable: true, volatile: true }),
      account: fact({ description: "", observable: true, volatile: true }),
      key: fact({ description: "", requires: ["account"] }),
      file: fact({ description: "", observable: true }),
    },
    operators: {
      signIn: operator({
        description: "",
        establishes: ["session"],
        actor: "machine",
        idempotent: true,
        outcomes: { ok: established("") },
      }),
      open: operator({
        description: "",
        establishes: ["account"],
        actor: "machine",
        idempotent: true,
        outcomes: { ok: established("") },
      }),
      issueKey: operator({
        description: "",
        establishes: ["key"],
        requires: ["account"],
        actor: "machine",
        idempotent: false,
        outcomes: {
          ok: established(""),
          gone: invalidates(["account"], ""),
        },
      }),
      upload: operator({
        description: "",
        establishes: ["file"],
        requires: ["session", "account", "key"],
        actor: "machine",
        idempotent: true,
        outcomes: {
          ok: established(""),
          unauthorized: invalidates(["session", "account"], ""),
          keyGone: invalidates(["key"], ""),
        },
      }),
    },
    goal: ["file"],
  } as unknown as CeremonyDecl;
  assert.ok(errors(decl).includes("ambiguous-invalidation"));
});

test("the stale budget must exceed the number of facts, and a long chain recovers from losing its root", () => {
  const {
    compiled: _c,
    warnings: _w,
    ...github
  } = githubAppAccess as unknown as Ceremony;
  assert.ok(errors({ ...github, staleReports: 1 }).includes("bounds"));

  const chain = (observable: boolean): CeremonyDecl => {
    const facts: Record<string, unknown> = {};
    const operators: Record<string, unknown> = {};
    for (let i = 0; i < 9; i += 1) {
      facts[`f${i}`] = fact({
        description: "",
        requires: i === 0 ? [] : [`f${i - 1}`],
        volatile: i === 0,
        observable,
      });
      operators[`make${i}`] = operator({
        description: "",
        establishes: [`f${i}`],
        requires: i === 0 ? [] : [`f${i - 1}`],
        actor: "machine",
        idempotent: true,
        outcomes:
          i === 0
            ? { ok: established("") }
            : { ok: established(""), lost: invalidates([`f${i - 1}`], "") },
      });
    }
    return {
      id: "chain",
      title: "chain",
      facts,
      operators,
      goal: ["f8"],
    } as unknown as CeremonyDecl;
  };
  // The chain the review used, with nothing observable, is no longer accepted.
  assert.ok(errors(chain(false)).includes("goal-observable"));
  // With probes it is, and losing the root costs no more than the budget.
  assert.deepEqual(errors(chain(true)), []);
  const result = check(
    defineCeremony(chain(true) as never) as unknown as Ceremony,
    { invalidations: 1, faultDepth: 2 },
  );
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.violations.map((violation) => violation.property),
    [],
  );
});

const orders = defineCeremony({
  id: "orders",
  title: "orders",
  facts: {
    order: fact({
      description: "An order is placed.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    place: operator({
      description: "Place the order.",
      establishes: ["order"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        placed: established("Placed."),
        timedOut: unsure("No reply."),
        busy: retry("Try again."),
      },
    }),
  },
  goal: ["order"],
});

test("a controller that takes a lost reply for a failure lands a non-idempotent effect twice, and the checker says so", () => {
  const forgetful: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      if (observation.kind !== "act") return next;
      const outcome =
        compiled.operators[observation.op]?.outcomes[observation.outcome];
      const established = compiled.operators[observation.op]?.establishes ?? 0;
      return outcome === undefined || outcome.kind === "unsure"
        ? { ...next, absent: next.absent | established }
        : next;
    },
  };
  const result = check(orders as unknown as Ceremony, {
    controller: forgetful,
    attempts: 3,
  });
  assert.ok(
    result.violations.some(
      (violation) => violation.property === "no-duplicate-effect",
    ),
  );
  assert.deepEqual(
    check(orders as unknown as Ceremony, { attempts: 3 }).violations,
    [],
  );
});

test("a controller that keeps believing what rested on a fact it saw gone breaks belief-sound", () => {
  const stubborn: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      return observation.kind === "probe" && observation.result === "absent"
        ? {
            ...next,
            held: next.held | (mind.held & ~(1 << observation.fact)),
            absent: next.absent & ~(mind.held & ~(1 << observation.fact)),
          }
        : next;
    },
  };
  // A consent code held from an earlier run rests on the app. When the app
  // is found gone, believing in the code has no excuse left.
  const result = check(githubUserAccess as unknown as Ceremony, {
    controller: stubborn,
    invalidations: 1,
    faultDepth: 2,
  });
  assert.ok(
    result.violations.some(
      (violation) => violation.property === "belief-sound",
    ),
    result.violations.map((violation) => violation.property).join(", "),
  );
});

function deps(
  journal: JournalEntry[],
  vault: Vault,
  operators: Record<string, (context: never) => Promise<unknown>>,
  probes: Record<string, (context: never) => Promise<unknown>>,
  runId = "run",
) {
  return {
    runId,
    adapters: { probes, operators } as never,
    journal: memoryJournal(journal),
    vault,
  };
}

test("values staged by one run are not taken by another, nor promoted for a different outcome", async () => {
  const values = new Map<string, unknown>();
  const vault = memoryVault(values);
  const probes = new Proxy({}, { get: () => async () => ({ held: false }) });

  // Another run died after staging an answer at the same journal position.
  values.set("#staged:run-1:chooseTarget:11", {
    outcome: "chosen",
    values: { target: { login: "from-run-1", kind: "User" } },
  });
  const journal: JournalEntry[] = [];
  const second = deps(journal, vault, {}, probes, "run-2");
  const first = await advance(githubAppAccess, second);
  assert.equal(first.status, "awaiting");
  assert.deepEqual(await advance(githubAppAccess, second), first);
  assert.equal(values.get("target"), undefined);

  // Two answers raced: one staged "chosen", the other committed "declined"
  // and died before tidying up. The stage is for another outcome: dropped.
  assert.ok(first.status === "awaiting");
  const opened = Number(first.request.requestId.split(":").pop());
  values.set(`#staged:run-2:chooseTarget:${opened}`, {
    outcome: "chosen",
    values: { target: { login: "other-tab", kind: "User" } },
  });
  journal.push({
    seq: journal.length,
    kind: "end",
    result: { kind: "act", operator: "chooseTarget", outcome: "declined" },
  });
  const ended = await advance(githubAppAccess, second);
  assert.equal(ended.status, "failed");
  assert.equal(values.get("target"), undefined);
  assert.equal(values.get(`#staged:run-2:chooseTarget:${opened}`), undefined);
});

test("a person can only choose what the interface offers", async () => {
  const journal: JournalEntry[] = [];
  const probes = new Proxy({}, { get: () => async () => ({ held: false }) });
  const d = deps(journal, memoryVault(), {}, probes);
  const open = await advance(githubAppAccess, d);
  assert.ok(open.status === "awaiting");
  const length = journal.length;
  const ignored = await advance(githubAppAccess, d, {
    requestId: open.request.requestId,
    action: "abandoned",
  });
  assert.deepEqual(ignored, open);
  assert.equal(journal.length, length);

  const stopped = await advance(githubAppAccess, d, {
    requestId: open.request.requestId,
    action: "cancel",
  });
  assert.equal(stopped.status, "failed");
});

test("a probe that says held and gives no value is a failed probe, and the run ends", async () => {
  const journal: JournalEntry[] = [];
  const status = await advance(
    orders,
    deps(
      journal,
      memoryVault(),
      { place: async () => ({ outcome: "placed", values: { order: "o-1" } }) },
      { order: async () => ({ held: true, value: undefined }) },
    ),
  );
  assert.equal(status.status, "failed");
  assert.ok(status.status === "failed");
  assert.equal(status.failure.kind, "unobservable");
  assert.ok(journal.length < 40);
});

test("a vault that drops a value ends the run instead of placing the order for ever", async () => {
  const kept = new Map<string, unknown>();
  const inner = memoryVault(kept);
  const leaky: Vault = {
    ...inner,
    put: async (...change) => {
      const done = await inner.put(...change);
      kept.delete("order");
      return done;
    },
  };
  let placed = 0;
  const status = await advance(
    orders,
    deps(
      [],
      leaky,
      {
        place: async () => {
          placed += 1;
          return { outcome: "placed", values: { order: `o-${placed}` } };
        },
      },
      {
        order: async () =>
          placed > 0 ? { held: true, value: `o-${placed}` } : { held: false },
      },
    ),
  );
  assert.equal(status.status, "failed");
  assert.ok(status.status === "failed");
  assert.equal(status.failure.kind, "unstable");
  // The order is there all along; only its value is not kept.
  assert.equal(placed, 1);
});

test("the idempotency key is kept across a lost reply and changes once a probe settles it", async () => {
  const keys: string[] = [];
  let calls = 0;
  const status = await advance(
    orders,
    deps(
      [],
      memoryVault(),
      {
        place: async (context: never) => {
          keys.push((context as { idempotencyKey: string }).idempotencyKey);
          calls += 1;
          if (calls === 1) throw new Error("connection reset");
          return { outcome: "placed", values: { order: "o-2" } };
        },
      },
      { order: async () => ({ held: false }) },
    ),
  );
  assert.equal(status.status, "success");
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
});

/** Callers of one order whose first probe and first placing wait to be let go. */
function twoCallers(held: "probe" | "act") {
  const journal: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  let clock = 0;
  let waiting = true;
  let reached = (): void => {};
  let release = (): void => {};
  const out = new Promise<void>((resolve) => (reached = resolve));
  const go = new Promise<void>((resolve) => (release = resolve));
  const wait = async (): Promise<void> => {
    if (!waiting) return;
    waiting = false;
    reached();
    await go;
  };
  let seen = 0;
  const shared = deps(
    journal,
    memoryVault(values),
    {
      place: async () => {
        if (held === "act") await wait();
        return { outcome: "placed", values: { order: "placed" } };
      },
    },
    {
      order: async () => {
        seen += 1;
        const mine = seen;
        if (held === "probe") await wait();
        return mine === 1 ? probed : { held: true, value: "current" };
      },
    },
  );
  let probed: unknown = { held: false };
  return {
    journal,
    values,
    out,
    release: () => release(),
    firstProbe: (result: unknown) => (probed = result),
    at: (time: number) => (clock = time),
    call: () => advance(orders, { ...shared, now: () => clock }),
  };
}

for (const [says, late] of [
  ["held", { held: true, value: "outdated" }],
  ["gone", { held: false }],
] as const) {
  test(`a probe is leased, and one that says ${says} after its lease ran out leaves the vault alone`, async () => {
    const two = twoCallers("probe");
    two.firstProbe(late);
    const first = two.call();
    await two.out;
    const waiting = await two.call();
    assert.ok(waiting.status === "busy");
    assert.equal(two.journal.length, 2);

    two.at(waiting.until);
    assert.equal((await two.call()).status, "success");
    assert.deepEqual([...two.values], [["order", "current"]]);
    const settled = two.journal.slice();

    two.release();
    await assert.rejects(first, JournalConflict);
    assert.deepEqual([...two.values], [["order", "current"]]);
    assert.deepEqual(two.journal, settled);
  });
}

test("a reply refused because its lease ran out leaves nothing staged", async () => {
  const two = twoCallers("act");
  const first = two.call();
  await two.out;
  const waiting = await two.call();
  assert.ok(waiting.status === "busy");
  two.at(waiting.until);
  assert.equal((await two.call()).status, "success");
  two.values.set = () => {
    throw new Error("a caller that was given up on wrote to the vault");
  };
  two.release();
  await assert.rejects(first, JournalConflict);
  assert.deepEqual([...two.values], [["order", "current"]]);
});

test("every machine step names its owner and its lease, and a person's step has none", async () => {
  const journal: JournalEntry[] = [];
  const probes = new Proxy({}, { get: () => async () => ({ held: false }) });
  const open = await advance(
    githubAppAccess,
    deps(journal, memoryVault(), {}, probes),
  );
  assert.equal(open.status, "awaiting");
  const begun = journal.flatMap((entry) =>
    entry.kind === "begin" ? [entry] : [],
  );
  const asked = begun.pop();
  assert.equal(asked?.work.kind, "act");
  assert.equal(asked?.lease, undefined);
  assert.ok(begun.length > 0);
  const owners = new Set(begun.map((entry) => entry.lease?.owner));
  assert.equal(owners.size, 1);
  assert.ok(![...owners].includes(undefined));
});

/** An account no longer there, a key that rests on it, and a file. */
const keyed = defineCeremony({
  id: "keyed",
  title: "keyed",
  facts: {
    account: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
      volatile: true,
    }),
    key: fact({ description: "", value: of<string>(), requires: ["account"] }),
    file: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    open: operator({
      description: "",
      establishes: ["account"],
      actor: "machine",
      idempotent: true,
      outcomes: { opened: established("") },
    }),
    makeKey: operator({
      description: "",
      establishes: ["key"],
      requires: ["account"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        made: established(""),
        noAccount: invalidates(["account"], ""),
      },
    }),
    upload: operator({
      description: "",
      establishes: ["file"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      outcomes: { sent: established(""), badKey: invalidates(["key"], "") },
    }),
  },
  goal: ["file"],
});

/**
 * Callers of `keyed` on one journal and one vault. The first time the vault is
 * asked to do `op` to `name`, that call waits until it is let go, and so does
 * the next one after `again`.
 */
function slowVault(op: "put" | "delete", name: string, replies: string[] = []) {
  const journal: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const inner = memoryVault(values);
  let clock = 0;
  let waiting = true;
  let reached = (): void => {};
  let release = (): void => {};
  const again = (): Promise<void> => {
    waiting = true;
    return new Promise<void>((resolve) => (reached = resolve));
  };
  const out = again();
  const go = new Promise<void>((resolve) => (release = resolve));
  const wait = async (did: string, to: string): Promise<void> => {
    if (!waiting || did !== op || to !== name) return;
    waiting = false;
    reached();
    await go;
  };
  const there = new Map<string, string>();
  const sent: string[] = [];
  let made = 0;
  const look = (fact: string) => async () =>
    there.has(fact) ? { held: true, value: there.get(fact) } : { held: false };
  const shared = deps(
    journal,
    {
      ...inner,
      put: async (to, value, ...rest) => {
        await wait("put", to);
        return inner.put(to, value, ...rest);
      },
      delete: async (to, ...rest) => {
        await wait("delete", to);
        return inner.delete(to, ...rest);
      },
    },
    {
      open: async () => {
        there.set("account", "a");
        return { outcome: "opened", values: { account: "a" } };
      },
      makeKey: async () => {
        made += 1;
        return { outcome: "made", values: { key: `k${made}` } };
      },
      upload: async (context: never) => {
        sent.push((context as { values: { key: string } }).values.key);
        const reply = replies.shift() ?? "sent";
        if (reply !== "sent") return { outcome: reply };
        there.set("file", "f");
        return { outcome: "sent", values: { file: "f" } };
      },
    },
    { account: look("account"), file: look("file") },
  );
  return {
    journal,
    values,
    out,
    again,
    sent,
    made: () => made,
    release: () => release(),
    at: (time: number) => (clock = time),
    call: () => advance(keyed, { ...shared, now: () => clock }),
  };
}

for (const [what, op, name, replies, keys] of [
  ["dropping what an absent fact held up", "delete", "key", [], 1],
  ["storing the values of a result", "put", "key", [], 1],
  ["dropping a key reported bad", "delete", "key", ["badKey"], 2],
] as const) {
  test(`a caller still ${what} is not run beside`, async () => {
    const s = slowVault(op, name, [...replies]);
    const first = s.call();
    await s.out;
    assert.equal(s.journal.at(-1)?.kind, "end");
    const before = structuredClone([s.journal, [...s.values]]);
    const second = await s.call();
    assert.ok(second.status === "busy");
    assert.ok(second.until > 0);
    assert.deepEqual([s.journal, [...s.values]], before);
    s.release();
    assert.equal((await first).status, "success");
    assert.equal(s.made(), keys);
    assert.equal(new Set(s.sent).size, keys);
    assert.equal((await s.call()).status, "success");
    assert.deepEqual(
      [...s.values.keys()].filter((key) => key.startsWith("#")),
      [],
    );
  });
}

test("a caller that dies while storing values is waited for, and the next one stores them", async () => {
  const s = slowVault("put", "key");
  void s.call();
  await s.out;
  const waiting = await s.call();
  assert.ok(waiting.status === "busy");
  s.at(waiting.until - 1);
  assert.deepEqual(await s.call(), waiting);
  s.at(waiting.until);
  assert.equal((await s.call()).status, "success");
  assert.equal(s.made(), 1);
  assert.deepEqual(s.sent, ["k1"]);
});

test("a caller that finishes storing for a dead one is waited for in its turn", async () => {
  const s = slowVault("put", "key");
  void s.call();
  await s.out;
  const waiting = await s.call();
  assert.ok(waiting.status === "busy");
  s.at(waiting.until);
  const storing = s.again();
  void s.call();
  await storing;
  const third = await s.call();
  assert.ok(third.status === "busy");
  assert.ok(third.until > waiting.until);
});

test("a caller that fails gives up its own lease and no one else's", async () => {
  const journal: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  let placed = 0;
  let failing = true;
  const shared = deps(
    journal,
    memoryVault(values),
    {
      place: async () => {
        placed += 1;
        return { outcome: "placed", values: { order: "o" } };
      },
    },
    {
      order: async () =>
        placed > 0 ? { held: true, value: "o" } : { held: false },
    },
  );
  const store = shared.journal;
  const call = () =>
    advance(orders, {
      ...shared,
      now: () => 0,
      journal: {
        read: store.read,
        append: async (entry) => {
          if (failing && entry.kind === "end" && entry.result.kind === "act") {
            failing = false;
            throw new Error("disk full");
          }
          await store.append(entry);
        },
      },
    });
  await assert.rejects(call(), /disk full/);
  const tail = journal.at(-1);
  assert.ok(tail?.kind === "begin" && tail.lease !== undefined);

  // The same step, had it been begun by a caller that is still at work.
  const theirs = {
    ...tail,
    lease: { ...tail.lease, owner: "another caller" },
  };
  journal[journal.length - 1] = theirs;
  assert.deepEqual(await call(), { status: "busy", until: tail.lease.until });
  journal[journal.length - 1] = tail;

  assert.equal((await call()).status, "success");
  assert.equal(placed, 1);
  assert.deepEqual([...values], [["order", "o"]]);
});

for (const [then, moved] of [
  ["died before storing it", false],
  ["went on", true],
] as const) {
  test(`values are staged until they are stored, when another caller journaled the same outcome and ${then}`, async () => {
    const journal: JournalEntry[] = [];
    const values = new Map<string, unknown>();
    const base = deps(
      journal,
      memoryVault(values),
      { place: async () => ({ outcome: "placed", values: { order: "o" } }) },
      { order: async () => ({ held: false }) },
    );
    const store = base.journal;
    let clock = 0;
    let raced = false;
    const shared = {
      ...base,
      now: () => clock,
      journal: {
        read: store.read,
        append: async (entry: JournalEntry) => {
          if (!raced && entry.kind === "end" && entry.result.kind === "act") {
            raced = true;
            await store.append(entry);
            if (moved) {
              await store.append({
                seq: entry.seq + 1,
                kind: "begin",
                work: { kind: "probe", fact: "order" },
              });
            }
          }
          await store.append(entry);
        },
      },
    };
    await assert.rejects(advance(orders, shared), JournalConflict);
    const left = [...values.keys()].filter((key) => key.startsWith("#staged"));
    assert.equal(left.length, moved ? 0 : 1);
    if (moved) return;
    const waiting = await advance(orders, shared);
    assert.ok(waiting.status === "busy");
    clock = waiting.until;
    assert.equal((await advance(orders, shared)).status, "success");
    assert.deepEqual([...values], [["order", "o"]]);
  });
}

/**
 * Callers of `keyed` whose every journal, vault and provider operation waits
 * for its turn. The vault starts with a key whose account is gone.
 */
function turns() {
  const journal: JournalEntry[] = [];
  const values = new Map<string, unknown>([["key", "old"]]);
  const store = memoryJournal(journal);
  const vault = memoryVault(values);
  const there = new Map<string, string>();
  const made: string[] = [];
  const queue: { caller: string; what: string; go: (how: Turn) => void }[] = [];
  type Turn = "runs" | "dies" | "fails";
  let clock = 0;
  const turn = async <T>(
    caller: string,
    what: string,
    act: () => T | Promise<T>,
  ): Promise<T> => {
    const how = await new Promise<Turn>((go) =>
      queue.push({ caller, what, go }),
    );
    if (how === "dies") await new Promise(() => {});
    if (how === "fails") throw new Error(`${what} failed`);
    return act();
  };
  const call = (caller: string) => {
    const at = <T>(what: string, act: () => T | Promise<T>) =>
      turn(caller, what, act);
    const look = (fact: string) => () =>
      at(`look ${fact}`, () =>
        there.has(fact)
          ? { held: true, value: there.get(fact) }
          : { held: false },
      );
    return advance(keyed, {
      ...deps(
        journal,
        {
          ...vault,
          get: (name) => at(`get ${name}`, () => vault.get(name)),
          put: (name, ...rest) =>
            at(`put ${name}`, () => vault.put(name, ...rest)),
          delete: (name, ...rest) =>
            at(`delete ${name}`, () => vault.delete(name, ...rest)),
        },
        {
          open: () =>
            at("open", () => {
              there.set("account", "a");
              return { outcome: "opened", values: { account: "a" } };
            }),
          makeKey: () =>
            at("makeKey", () => {
              made.push(caller);
              return {
                outcome: "made",
                values: { key: `k${made.length}` },
              };
            }),
          upload: () =>
            at("upload", () => {
              there.set("file", "f");
              return { outcome: "sent", values: { file: "f" } };
            }),
        },
        { account: look("account"), file: look("file") },
      ),
      journal: {
        read: () => at("read", () => store.read()),
        append: (entry) => at("append", () => store.append(entry)),
      },
      now: () => clock,
    });
  };
  /** Let everything that can happen without a turn happen. */
  const quiet = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Let the operations in `queue` go one at a time until none is left. */
  const drain = async (
    pick: (waiting: readonly { caller: string; what: string }[]) => number,
    how: () => Turn = () => "runs",
  ): Promise<void> => {
    for (await quiet(); queue.length > 0; await quiet()) {
      queue.splice(pick(queue), 1)[0]?.go(how());
    }
  };
  return {
    journal,
    values,
    made,
    call,
    drain,
    later: () => (clock += 60_000),
  };
}

for (const how of ["dies", "fails"] as const) {
  test(`when a caller ${how} before its last change, two that resume at once do not undo each other`, async () => {
    const t = turns();
    let next = "";
    t.call("first").catch(() => {});
    await t.drain(
      (waiting) => {
        next = waiting[0]?.what ?? "";
        return 0;
      },
      () => (next === "delete key" ? how : "runs"),
    );
    if (how === "dies") t.later();
    const both = Promise.allSettled([t.call("second"), t.call("third")]);
    // The third reads all it wants, and changes nothing while the second runs.
    await t.drain((waiting) => {
      const reads = waiting.findIndex(
        ({ caller, what }) =>
          caller === "third" && (what === "read" || what.startsWith("get")),
      );
      const second = waiting.findIndex(({ caller }) => caller === "second");
      return Math.max(0, reads === -1 ? second : reads);
    });
    const [second, third] = await both;
    assert.deepEqual(second, {
      status: "fulfilled",
      value: { status: "success", leftBehind: [] },
    });
    assert.ok(third.status === "rejected");
    assert.ok(third.reason instanceof JournalConflict);
    assert.deepEqual(t.made, ["second"]);
    assert.equal(t.values.get("key"), "k1");
  });
}

test("whenever a caller stops, those that resume at once make one key between them", async () => {
  let resumed = 0;
  let finished = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.nat({ max: 40 }),
      fc.constantFrom("dies" as const, "fails" as const),
      fc.integer({ min: 2, max: 3 }),
      // Who goes on, and for how many turns before someone else does.
      fc.infiniteStream(
        fc.record({ who: fc.nat({ max: 2 }), turns: fc.nat({ max: 25 }) }),
      ),
      async (stop, how, callers, picks) => {
        const t = turns();
        let left = stop;
        t.call("first").catch(() => {});
        await t.drain(
          () => 0,
          () => (left-- === 0 ? how : "runs"),
        );
        // A key that was made before the caller stopped is kept if the caller
        // got to stage it. Otherwise nobody can know it was made.
        const kept =
          t.values.get("key") === "k1" ||
          [...t.values.values()].some((value) =>
            JSON.stringify(value).includes("k1"),
          );
        const before = t.made.length;
        t.later();
        const ended = Promise.allSettled(
          Array.from({ length: callers }, (_, n) => t.call(`next ${n}`)),
        );
        let going = picks.next().value;
        let turnsLeft = going.turns;
        await t.drain((waiting) => {
          if (turnsLeft-- <= 0) {
            going = picks.next().value;
            turnsLeft = going.turns;
          }
          const index = waiting.findIndex(
            ({ caller }) => caller === `next ${going.who}`,
          );
          return Math.max(0, index);
        });
        for (const one of await ended) {
          if (one.status === "fulfilled") {
            assert.notEqual(one.value.status, "failed");
          } else assert.ok(one.reason instanceof JournalConflict);
        }
        const more = t.made.length - before;
        assert.ok(more <= (kept ? 0 : 1), `${more} more keys were made`);
        if (more > 0) resumed += 1;
        if (kept) finished += 1;

        t.later();
        const last = t.call("last");
        await t.drain(() => 0);
        assert.equal((await last).status, "success");
        assert.equal(t.values.get("key"), `k${t.made.length}`);
        assert.equal(t.made.length, before + more);
        assert.deepEqual(
          [...t.values.keys()].filter((key) => key.startsWith("#staged")),
          [],
        );
      },
    ),
    { ...options, numRuns: options.numRuns * 10 },
  );
  assert.ok(resumed > 0 && finished > 0);
});

for (const winner of ["chosen", "declined"] as const) {
  test(`when two answers race and "${winner}" is journaled by a caller that then dies, that answer is kept whole`, async () => {
    const journal: JournalEntry[] = [];
    const values = new Map<string, unknown>();
    const vault = memoryVault(values);
    const probes = new Proxy({}, { get: () => async () => ({ held: false }) });
    const base = deps(journal, vault, {}, probes);
    const open = await advance(githubAppAccess, base);
    assert.ok(open.status === "awaiting");
    const { requestId } = open.request;
    const target = (login: string) => ({ target: { login, kind: "User" } });
    const answers = {
      chosen: { requestId, outcome: "chosen", values: target("mine") },
      declined: { requestId, outcome: "declined" },
    };
    const other = { requestId, outcome: "chosen", values: target("theirs") };

    // Both have seen that nothing is staged before either stages its answer.
    // The loser stages last, and the winner journals first and dies.
    const signal = () => {
      let fire = (): void => {};
      const fired = new Promise<void>((resolve) => (fire = resolve));
      return { fired, fire: () => fire() };
    };
    const looked = signal();
    const winnerStaged = signal();
    const loserStaged = signal();
    const journaled = signal();
    const lost = advance(
      githubAppAccess,
      {
        ...base,
        vault: {
          ...vault,
          put: async (...change) => {
            looked.fire();
            await winnerStaged.fired;
            return vault.put(...change);
          },
        },
        journal: {
          read: base.journal.read,
          append: async (entry) => {
            loserStaged.fire();
            await journaled.fired;
            await base.journal.append(entry);
          },
        },
      },
      other,
    );
    void advance(
      githubAppAccess,
      {
        ...base,
        vault: {
          ...vault,
          put: async (...change) => {
            await looked.fired;
            return vault.put(...change);
          },
        },
        journal: {
          read: base.journal.read,
          append: async (entry) => {
            await looked.fired;
            winnerStaged.fire();
            await loserStaged.fired;
            await base.journal.append(entry);
            journaled.fire();
            await new Promise(() => {});
          },
        },
      },
      answers[winner],
    );
    await assert.rejects(lost, JournalConflict);
    const after = await advance(githubAppAccess, {
      ...base,
      now: () => Date.now() + 61_000,
    });
    if (winner === "chosen") {
      assert.deepEqual(values.get("target"), { login: "mine", kind: "User" });
    } else {
      assert.equal(after.status, "failed");
      assert.equal(values.get("target"), undefined);
    }
    assert.ok(!JSON.stringify([...values]).includes("theirs"));
  });
}

test("a caller that fails to take over from one that failed leaves nobody waiting", async () => {
  const t = turns();
  let next = "";
  const pick = (waiting: readonly { what: string }[]) => {
    next = waiting[0]?.what ?? "";
    return 0;
  };
  const first = t.call("first");
  first.catch(() => {});
  await t.drain(pick, () => (next === "delete key" ? "fails" : "runs"));
  await assert.rejects(first, /delete key failed/);
  const second = t.call("second");
  second.catch(() => {});
  await t.drain(pick, () => (next === "append" ? "fails" : "runs"));
  await assert.rejects(second, /append failed/);
  const third = t.call("third");
  await t.drain(() => 0);
  assert.equal((await third).status, "success");
});

test("an answer staged by a caller that could not journal it is taken up by the next, which is not told it again", async () => {
  const values = new Map<string, unknown>();
  const probes = new Proxy({}, { get: () => async () => ({ held: false }) });
  const base = deps([], memoryVault(values), {}, probes);
  const open = await advance(githubAppAccess, base);
  assert.ok(open.status === "awaiting");
  const failing = {
    ...base,
    journal: {
      read: base.journal.read,
      append: async () => {
        throw new Error("disk full");
      },
    },
  };
  const target = { login: "octo", kind: "User" };
  const answer = {
    requestId: open.request.requestId,
    outcome: "chosen",
    values: { target },
  };
  await assert.rejects(advance(githubAppAccess, failing, answer), /disk full/);
  assert.equal(values.get("target"), undefined);
  const next = await advance(githubAppAccess, base);
  assert.ok(next.status === "awaiting");
  assert.notEqual(next.request.requestId, open.request.requestId);
  assert.deepEqual(values.get("target"), target);
  assert.deepEqual(
    [...values.keys()].filter((key) => key.startsWith("#staged")),
    [],
  );
});

test("a caller whose entry was written and then refused keeps its stage for the one that claimed it", async () => {
  const journal: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const base = deps(
    journal,
    memoryVault(values),
    { place: async () => ({ outcome: "placed", values: { order: "o" } }) },
    { order: async () => ({ held: false }) },
  );
  const store = base.journal;
  const lease = { owner: "claimant", until: 5 };
  const racing = {
    ...base,
    now: () => 0,
    journal: {
      read: store.read,
      append: async (entry: JournalEntry) => {
        await store.append(entry);
        if (entry.kind === "end" && entry.result.kind === "act") {
          await store.append({ seq: entry.seq + 1, kind: "claim", lease });
          throw new JournalConflict(entry.seq, entry.seq + 2);
        }
      },
    },
  };
  await assert.rejects(advance(orders, racing), JournalConflict);
  // The claimant dies before it stores anything.
  const at = (time: number) => advance(orders, { ...base, now: () => time });
  assert.deepEqual(await at(4), { status: "busy", until: 5 });
  assert.equal((await at(5)).status, "success");
  assert.deepEqual([...values], [["order", "o"]]);
});

test("a machine step is leased for one minute", async () => {
  const two = twoCallers("act");
  two.at(5);
  void two.call();
  await two.out;
  assert.deepEqual(await two.call(), { status: "busy", until: 60_005 });
});

test("a journal written for another declaration is refused", () => {
  assert.throws(
    () =>
      replay(orders.compiled, [
        {
          seq: 0,
          kind: "end",
          result: { kind: "probe", fact: "token", result: "held" },
        },
      ]),
    JournalMismatch,
  );
});

test("a range that is not finite is refused, and a quantity that overflows is not proved", () => {
  const tape = new Tape();
  const x = tape.input("x");
  const y = tape.input("y");
  const quantity = tape.affine(tape.mul(tape.mul(x, x), y), -1, -1);
  assert.throws(() => prove(tape, quantity, { x: [0, Infinity], y: [0, 1] }));
  assert.throws(() => prove(tape, quantity, { x: [NaN, NaN], y: [0, 1] }));
  assert.throws(() => prove(tape, quantity, { x: [2, 1], y: [0, 1] }));
  assert.notEqual(
    prove(tape, quantity, { x: [0, 1e200], y: [0, 1] }).status,
    "proved",
  );
});

const real = fc.double({ min: -100, max: 100, noNaN: true });

test("a maximum, a minimum and a blend are bounded for the numbers the renderer really computes", () => {
  fc.assert(
    fc.property(real, real, real, real, real, (a, b, c, scale, bias) => {
      const tape = new Tape();
      const x = tape.input("x");
      const y = tape.input("y");
      const z = tape.input("z");
      const outs = [
        tape.affine(tape.max(x, y), scale, bias),
        tape.affine(tape.min(x, y), scale, bias),
        tape.mul(tape.blend(tape.step(z), x, y), tape.max(y, z)),
      ];
      const at = { x: a, y: b, z: c };
      const values = run(tape, exact, at);
      const bounds = run(tape, interval, {
        x: { lo: a, hi: a },
        y: { lo: b, hi: b },
        z: { lo: c, hi: c },
      });
      for (const out of outs) {
        const bound = bounds[out] as Interval;
        const value = values[out] as number;
        assert.ok(bound.lo <= value && value <= bound.hi);
      }
    }),
    { ...options, numRuns: options.numRuns * 10 },
  );
  const tape = new Tape();
  const x = tape.input("x");
  const y = tape.input("y");
  const larger = tape.max(x, y);
  assert.equal(run(tape, exact, { x: 0.1, y: -100 })[larger], 0.1);
});

test("a field's label wraps like any other text, so a long label on a narrow phone is given its lines", () => {
  const spec = catalog.passwordSignIn.operators.enterPassword.interface;
  assert.ok(spec);
  const layout = sheetLayout(spec);
  assert.equal(proveSheet(layout).status, "proved");
  const narrow = measure(layout, { width: 320, scale: 2, advance: 0.62 });
  const wide = measure(layout, { width: 1280, scale: 1, advance: 0.62 });
  const lineHeight = 1.5 * 16 * 2;
  assert.ok(
    (narrow.boxes["field:identifier"]?.height ?? 0) >= 2 * lineHeight + 88,
  );
  assert.ok((wide.boxes["field:identifier"]?.height ?? 0) < 24 * 2 + 44 + 8);
});

test("text breaks after a hyphen or a slash before it breaks mid-word", () => {
  assert.equal(wrappedLines("aaaa-bbbbbbbbbbbb", 10), 3);
  assert.equal(wrappedLines("aaaa-bbbb", 10), 1);
  assert.equal(wrappedLines("github.com/login/device", 12), 2);
  assert.equal(wrappedLines("one two", 3), 2);
});

test("a request has a deadline only where both the journal and the declaration give it one", async () => {
  const ceremony = (expires: boolean): Ceremony =>
    defineCeremony({
      id: "naming",
      title: "naming",
      facts: {
        name: fact({
          description: "",
          value: of<string>(z.string()),
          observable: true,
        }),
      },
      operators: {
        ask: operator({
          description: "",
          establishes: ["name"],
          actor: "human",
          idempotent: true,
          outcomes: { named: established(""), ranOut: retry("") },
          interface: {
            title: "",
            body: "",
            actions: [
              { id: "ok", label: "", outcome: "named", emphasis: "primary" },
            ],
          },
          ...(expires ? { expires: { after: 10, outcome: "ranOut" } } : {}),
        }),
      },
      goal: ["name"],
    } as never) as unknown as Ceremony;
  for (const openedWith of [true, false]) {
    const entries: JournalEntry[] = [];
    let clock = 0;
    const call = (declared: boolean) =>
      advance(ceremony(declared), {
        runId: "run",
        journal: memoryJournal(entries),
        vault: memoryVault(),
        now: () => clock,
        adapters: {
          probes: { name: async () => ({ held: false }) },
          operators: {},
        } as never,
      });
    const open = await call(openedWith);
    assert.ok(open.status === "awaiting");
    assert.equal(open.wakeAt, openedWith ? 10 : undefined);
    clock = 1_000;
    const length = entries.length;
    assert.deepEqual(await call(!openedWith), {
      status: "awaiting",
      request: open.request,
    });
    assert.equal(entries.length, length);
  }
});
