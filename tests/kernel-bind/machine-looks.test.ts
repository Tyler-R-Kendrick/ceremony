/**
 * What the two flows without a person do where a token cannot be looked at, or has
 * ended already, and that the secret of the client stays where the host has it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  asks,
  connectMachine,
  drive,
  machineProvider,
  openMachine,
  TOKEN,
} from "./machine-host.js";
import type { Provider } from "./oauth-host.js";

const KEYS = /\/jwks$/;
const down = () => new Response(null, { status: 503 });

const minted = (api: Provider, expiresInSeconds = 3600) =>
  api.server.mintToken({
    subject: "alice",
    audience: "ceremony",
    expiresInSeconds,
  });

test("a token that has ended already is not sent, and the host is asked for another", async (t) => {
  const api = await machineProvider(t, "token-exchange");
  const [ended, fresh] = [await minted(api, -60), await minted(api)];
  let given = 0;
  const host = openMachine(t, "token-exchange", api, {
    // Asked once whether there is one, and once for the one to send.
    subject: async () => ({ token: (given += 1) <= 2 ? ended : fresh }),
  });
  await connectMachine(host, host.as());
  assert.deepEqual(
    api.server.tokenRequests.map((each) => each.parameters["subject_token"]),
    [fresh],
  );
  // Where there is no other, it is the token that is missing and not the right.
  const without = openMachine(t, "token-exchange", api, {
    subject: async () => ({ token: ended }),
  });
  const over = await drive(without, without.as());
  assert.ok(over.status === "failed", JSON.stringify(over));
  assert.equal(over.failure.kind, "unreachable");
  assert.equal(asks(api), 1);
});

test("while nobody can say whose a token is nothing is sent, and the run goes on after", async (t) => {
  const api = await machineProvider(t, "token-exchange");
  const host = openMachine(t, "token-exchange", api);
  api.instead.push({ path: KEYS, say: down });
  await connectMachine(host, host.as());
  assert.equal(api.instead.length, 0);
  assert.equal(asks(api), 1);
});

test("a new token nobody can look at now is not kept, and another is asked for", async (t) => {
  const api = await machineProvider(t, "token-exchange");
  const token = await minted(api);
  const host = openMachine(t, "token-exchange", api, {
    subject: async () => ({ token, subject: "alice" }),
  });
  api.instead.push({ path: KEYS, say: down });
  const known = new Set(api.secrets);
  await connectMachine(host, host.as());
  assert.equal(api.instead.length, 0);
  assert.equal(asks(api), 2);
  const issued = [...api.secrets].filter((each) => !known.has(each));
  const kept = await host.everything();
  assert.equal(issued.filter((each) => kept.includes(each)).length, 1);
});

test("the secret of the client is written down nowhere, taken or refused", async (t) => {
  for (const isRefused of [false, true]) {
    const api = await machineProvider(t, "client-credentials");
    const [secret] = [...api.secrets];
    assert.ok(secret !== undefined);
    const host = openMachine(t, "client-credentials", api);
    if (isRefused) {
      api.instead.push({
        path: TOKEN,
        say: () => Response.json({ error: "invalid_client" }, { status: 401 }),
      });
    }
    const { status } = await drive(host, host.as());
    assert.equal(status, isRefused ? "failed" : "success");
    assert.ok(!(await host.everything()).includes(secret));
    assert.equal(asks(api), 1);
    // What was refused may be good by now, so the next run sends it.
    await connectMachine(host, host.as());
    assert.equal(asks(api), isRefused ? 2 : 1);
  }
});
