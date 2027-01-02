/**
 * What a run without a person remembers of a refusal, and what it does not ask.
 *
 * The provider is the double of `machine-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import type { State } from "./host.js";
import {
  asks,
  drive,
  machineProvider,
  openMachine,
  TOKEN,
} from "./machine-host.js";

/**
 * Two sessions of a person have a token each, and the provider refuses both. The
 * other begins before the transaction number `at` that the first makes after its
 * refusal, or once the first is over. Answers how many the first made, and how the
 * other's run stood once it had begun.
 */
async function bothRefused(t: TestContext, at: number) {
  const api = await machineProvider(t, "token-exchange");
  const tokens: Readonly<Record<string, string>> = {
    "session-1": "canaryFirstSubject0123456789",
    "session-2": "canaryOtherSubject0123456789",
  };
  const sent: (string | null)[] = [];
  for (let time = 0; time < 20; time += 1) {
    api.instead.push({
      path: TOKEN,
      say: async (request) => {
        const form = new URLSearchParams(await request.text());
        sent.push(form.get("subject_token"));
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      },
    });
  }
  const host = openMachine(t, "token-exchange", api, {
    subject: async ({ sessionId }) => ({
      token: tokens[sessionId]!,
      subject: "alice",
    }),
  });
  const first = host.as({ sessionId: "session-1" });
  const other = host.as({ sessionId: "session-2" });
  const store = host.store as {
    transaction: AsyncCeremonyStore["transaction"];
  };
  const { transaction } = store;
  let made = 0;
  let begun: State | undefined;
  store.transaction = async (work) => {
    if (sent.length > 0 && begun === undefined && made++ === at) {
      store.transaction = transaction;
      begun = await other.begin();
    }
    return transaction(work);
  };
  const over = await drive(host, first);
  store.transaction = transaction;
  assert.equal(over.status, "failed", JSON.stringify(over));
  begun ??= await other.begin();
  // A run that is over is not begun again: the next one may send what was refused.
  const ended = begun.status === "failed" ? begun : await drive(host, other);
  assert.equal(ended.status, "failed", JSON.stringify(ended));
  assert.deepEqual(
    sent.toSorted(),
    Object.values(tokens).toSorted(),
    `before transaction ${at}`,
  );
  return { made, status: begun.status };
}

test("each of two sessions that are refused sends its own token once", async (t) => {
  const { made } = await bothRefused(t, Infinity);
  // Backwards, to where the other has to wait for the first to let go.
  const found: string[] = [];
  for (let at = made - 1; at >= 0 && found.at(-1) !== "waiting"; at -= 1) {
    found.push((await bothRefused(t, at)).status);
  }
  assert.equal(found.at(-1), "waiting", found.join());
  assert.ok(found.length > 3, found.join());
});

test("a client without a secret is no secret of the host, so no step begins", async (t) => {
  const api = await machineProvider(
    t,
    "client-credentials",
    {},
    {
      registration: {
        allowed: ["pre-registered"],
        clientIdConfiguration: "CLIENT_ID",
        clientSecretConfiguration: "CLIENT_SECRET",
        clientAuthentication: "none",
      },
    },
  );
  const host = openMachine(t, "client-credentials", api);
  const over = await drive(host, host.as());
  assert.ok(over.status === "failed", JSON.stringify(over));
  assert.equal(over.failure.kind, "unreachable");
  assert.equal(asks(api), 0);
  const steps = (await host.journal(over.runId)).filter((entry) =>
    JSON.stringify(entry).includes("requestToken"),
  );
  assert.deepEqual(steps, []);
});
