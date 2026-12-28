/**
 * A caller may have answered that its run waits only where the step that is next is the
 * one whose provider asked to be left alone. Where another step is next, or none, or
 * nobody asked for a rest, that caller went on at once. If it died there, what it knew
 * is looked at again.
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

const seen = (description: string) =>
  fact({
    description,
    value: of<string>(),
    observable: true,
    discoverable: true,
  });
const step = { description: "", actor: "machine", idempotent: true } as const;

/** A report is sent with a token: by `send`, or also by `post` where there is one. */
const sending = (attempts: number, post: boolean) => {
  const sends = {
    ...step,
    requires: ["token"],
    establishes: ["report"],
    outcomes: { done: established(""), later: retry("") },
  } as const;
  return defineCeremony({
    id: "sending",
    title: "sending",
    facts: { token: seen("A token is held."), report: seen("It is sent.") },
    operators: {
      issue: operator({
        ...step,
        attempts: 3,
        establishes: ["token"],
        outcomes: { done: established("") },
      }),
      send: operator({ ...sends, attempts }),
      ...(post ? { post: operator({ ...sends, attempts: 3 }) } : {}),
    },
    goal: ["report", "token"],
  }) as unknown as Ceremony;
};

const HOUR = 3_600_000;

/**
 * A caller dies once it has journaled that the first `send` is to be tried later. The
 * token ends, and another caller comes.
 */
async function goneOn(ceremony: Ceremony, retryAfter?: number) {
  const entries: JournalEntry[] = [];
  const inner = memoryJournal(entries);
  const vault = memoryVault();
  const world = new Map<string, string>();
  const probes: string[] = [];
  const steps: string[] = [];
  let clock = 1_000;
  let dies = true;
  const probe = (name: string) => async () => {
    probes.push(name);
    const value = world.get(name);
    return value === undefined ? { held: false } : { held: true, value };
  };
  const make = (step: string, name: string, value: string) => async () => {
    steps.push(step);
    if (step === "send" && dies) return { outcome: "later", retryAfter };
    world.set(name, value);
    return { outcome: "done", values: { [name]: value } };
  };
  let issued = 0;
  const call = () =>
    advance(ceremony, {
      runId: "run",
      vault,
      now: () => clock,
      journal: {
        read: inner.read,
        append: async (entry) => {
          await inner.append(entry);
          if (
            dies &&
            entry.kind === "end" &&
            entry.result.kind === "act" &&
            entry.result.outcome === "later"
          ) {
            throw new Error("died");
          }
        },
      },
      adapters: {
        probes: { token: probe("token"), report: probe("report") },
        operators: {
          issue: () => make("issue", "token", `token ${(issued += 1)}`)(),
          send: make("send", "report", "report"),
          post: make("post", "report", "report"),
        },
      } as never,
    });
  await assert.rejects(call(), /died/);
  dies = false;
  world.delete("token");
  clock += HOUR;
  probes.length = 0;
  steps.length = 0;
  const { status } = await call();
  return { status, probes, steps, token: await vault.get("token") };
}

test("a rest of one step is not waited for by another", async () => {
  const { status, probes, steps, token } = await goneOn(
    sending(1, true),
    5_000,
  );
  assert.equal(status, "success");
  assert.equal(probes[0], "token");
  assert.deepEqual(steps, ["issue", "post"]);
  assert.equal(token, "token 2");
});

test("a step that is to be tried again at once is not waited for", async () => {
  const { status, probes, steps, token } = await goneOn(sending(3, false));
  assert.equal(status, "success");
  assert.equal(probes[0], "token");
  assert.deepEqual(steps, ["issue", "send"]);
  assert.equal(token, "token 2");
});

test("a run that has no step left after a rest has failed", async () => {
  const { status, steps } = await goneOn(sending(1, false), 5_000);
  assert.equal(status, "failed");
  assert.deepEqual(steps, []);
});
