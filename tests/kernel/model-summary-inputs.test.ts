/** What a summary takes in: the options it is made with and the facts it uses. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  defineCeremony,
  established,
  fact,
  invalidates,
  operator,
  summarize,
  SummaryError,
  type CheckOptions,
} from "../../src/kernel/index.js";

const ticket = fact({ description: "A single-use ticket.", volatile: true });
const seat = fact({ description: "A seat.", observable: true });

const trade = defineCeremony({
  id: "trade",
  title: "Trade a ticket for a seat",
  facts: { ticket, seat },
  operators: {
    trade: operator({
      description: "Trade the ticket.",
      establishes: ["seat"],
      requires: ["ticket"],
      consumes: ["ticket"],
      actor: "machine",
      idempotent: false,
      outcomes: {
        traded: established("Traded."),
        refused: invalidates(["ticket"], "The ticket was used."),
      },
    }),
  },
  goal: ["seat"],
});

test("a summary spends the single-use facts its part spends, and can say they are gone", () => {
  const summary = summarize(trade);
  assert.deepEqual(summary.requires, ["ticket"]);
  assert.deepEqual(summary.consumes, ["ticket"]);
  assert.equal(summary.idempotent, false);
  assert.deepEqual(summary.outcomes["lost:ticket"]?.effect, {
    kind: "invalidates",
    facts: ["ticket"],
  });
});

test("limits on which runs are explored do not reach a summary", () => {
  const few: CheckOptions = { faultDepth: 0, worlds: [["seat"]] };
  assert.deepEqual(summarize(trade, few), summarize(trade));
});

test("a part that makes none of its goal has no summary", () => {
  const given = defineCeremony({
    id: "given",
    title: "Hold a seat",
    facts: { seat },
    operators: {},
    goal: ["seat"],
  });
  assert.throws(() => summarize(given), SummaryError);
});
