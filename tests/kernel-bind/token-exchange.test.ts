/**
 * Token exchange on the kernel: the host trades a token of the signed-in person for
 * one that is good elsewhere. What it trades is written down nowhere, and what it
 * gets has to be for that person and for whom it was asked for.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { tokenTypeIdentifiers } from "../../src/server/connectors/auth/policy.js";
import type { SubjectToken } from "../../src/server/kernel/token-exchange-routes.js";
import { MINUTE } from "./host.js";
import {
  asks,
  AUDIENCE,
  connectMachine,
  drive,
  machineProvider,
  type MachineHost,
  openMachine,
  TOKEN,
  wait,
} from "./machine-host.js";
import { held, type Provider, tooMany } from "./oauth-host.js";
import { reset } from "./person.js";

const FLOW = "token-exchange";

/** The tokens that were sent to be traded, in order. */
const traded = (api: Provider): (string | undefined)[] =>
  api.server.tokenRequests.map(({ parameters }) => parameters["subject_token"]);

/** Tokens that name the person, each another one. */
const minted = (api: Provider, subject = "alice") =>
  api.server.mintToken({ subject, audience: "ceremony" });

/** The provider answers with this token in place of its own, however often. */
const answersWith = (api: Provider, token: string): void => {
  api.secrets.add(token);
  for (let time = 0; time < 10; time += 1) {
    api.instead.push({
      path: TOKEN,
      say: async (request) =>
        Response.json({
          ...((await (await api.own(request)).json()) as object),
          access_token: token,
        }),
    });
  }
};

async function assertNotIn(host: MachineHost, token: string, when: string) {
  assert.ok(!(await host.everything()).includes(token), when);
}

test("the token that is traded is written down nowhere, at no time", async (t) => {
  const api = await machineProvider(t, FLOW);
  const token = await minted(api);
  const host = openMachine(t, FLOW, api, { subject: async () => ({ token }) });
  const browser = host.as();

  // While the provider wants to be left alone, and has not had it yet.
  api.instead.push({ path: TOKEN, say: tooMany(120) });
  const resting = await browser.begin();
  assert.equal(resting.status, "waiting", JSON.stringify(resting));
  await assertNotIn(host, token, "between two requests");

  // While the request is out, when nobody could take it away if the host died.
  const out = held(api);
  api.instead.push({ path: TOKEN, say: out.say });
  wait(host, resting);
  const going = browser.state(resting.runId);
  await out.waiting;
  await assertNotIn(host, token, "while the provider is asked");
  out.release();
  assert.equal((await going).status, "success");
  await assertNotIn(host, token, "after the exchange");
  assert.deepEqual(traded(api), [token]);

  // The same look finds what is kept: the token the exchange got.
  const kept = await host.everything();
  const got = [...api.secrets].filter(
    (secret) => secret !== token && kept.includes(secret),
  );
  assert.equal(got.length, 1);
});

test("a token is written down nowhere when the exchange fails either", async (t) => {
  for (const [say, most] of [
    // What was refused is not sent again while the host has no other.
    [() => Response.json({ error: "invalid_grant" }, { status: 400 }), 1],
    [() => Response.json({ error: "invalid_request" }, { status: 400 }), 1],
    [() => Response.json({ error: "invalid_target" }, { status: 400 }), 1],
    [() => Response.json({ error: "something_new" }, { status: 400 }), 5],
    [() => new Response(null, { status: 500 }), 5],
    [reset, 5],
  ] as const) {
    const api = await machineProvider(t, FLOW);
    const token = await minted(api);
    const host = openMachine(t, FLOW, api, {
      subject: async () => ({ token }),
    });
    for (let time = 0; time < 10; time += 1) {
      api.instead.push({ path: TOKEN, say });
    }
    const over = await drive(host, host.as());
    assert.equal(over.status, "failed", JSON.stringify(over));
    assert.ok(asks(api) >= 1 && asks(api) <= most, String(asks(api)));
    await assertNotIn(host, token, JSON.stringify(over));
  }
});

test("the host is asked for the token each time one is to be sent, for the same person", async (t) => {
  const api = await machineProvider(t, FLOW);
  const tokens = [await minted(api), await minted(api)] as const;
  let current: string = tokens[0];
  const host = openMachine(t, FLOW, api, {
    subject: async () => ({ token: current }),
  });
  const browser = host.as();
  api.instead.push({ path: TOKEN, say: tooMany(120) });
  const begun = await browser.begin();
  // The person's token was replaced meanwhile, and the timer goes on for them.
  current = tokens[1];
  wait(host, begun);
  await host.pass();
  assert.deepEqual(traded(api), [tokens[1]]);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.ok(host.askedFor.length >= 2);
  for (const { tenantId, subjectId, sessionId } of host.askedFor) {
    assert.deepEqual(
      [tenantId, subjectId, sessionId],
      ["tenant", "alice", "alice-session"],
    );
  }
  assert.equal(host.askedFor[0]?.actorKind, "human");
  assert.equal(host.askedFor.at(-1)?.actorKind, "system");
});

test("a token the provider does not take is asked for anew", async (t) => {
  for (const error of ["invalid_request", "invalid_grant"]) {
    const api = await machineProvider(t, FLOW);
    const [old, fresh] = [await minted(api), await minted(api)];
    let asked = 0;
    const host = openMachine(t, FLOW, api, {
      subject: async () => ({ token: asks(api) === 0 ? old : fresh }),
    });
    api.instead.push({
      path: TOKEN,
      say: async (request) => {
        const sent = new URLSearchParams(await request.text());
        assert.equal(sent.get("subject_token"), old);
        asked += 1;
        return Response.json({ error }, { status: 400 });
      },
    });
    await connectMachine(host, host.as());
    assert.equal(asked, 1);
    assert.deepEqual(traded(api), [fresh], error);
  }
});

test("where the host has no token of the person nothing is sent, and it may have one later", async (t) => {
  const api = await machineProvider(t, FLOW);
  let token: string | undefined;
  const host = openMachine(t, FLOW, api, {
    subject: async () => (token === undefined ? undefined : { token }),
  });
  const browser = host.as();
  const over = await drive(host, browser);
  assert.ok(over.status === "failed", JSON.stringify(over));
  assert.equal(over.failure.kind, "unreachable");
  assert.equal(asks(api), 0);
  token = await minted(api);
  await connectMachine(host, browser);
});

test("what one person's token was traded for is there for nobody else", async (t) => {
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  await connectMachine(host, host.as());
  await connectMachine(
    host,
    host.as({ subjectId: "bob", sessionId: "bob-session" }),
  );
  const subjects = traded(api).map(
    (token) =>
      JSON.parse(
        Buffer.from(token?.split(".")[1] ?? "", "base64url").toString(),
      ).sub,
  );
  assert.deepEqual(subjects, ["alice", "bob"]);
});

test("the provider is asked for the audience and the scopes of the host", async (t) => {
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  await connectMachine(host, host.as());
  const { subject_token: _, ...sent } =
    api.server.tokenRequests[0]?.parameters ?? {};
  const { client_id: _id, client_secret: _secret, ...asked } = sent;
  assert.deepEqual(asked, {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token_type: tokenTypeIdentifiers.accessToken,
    requested_token_type: tokenTypeIdentifiers.accessToken,
    audience: AUDIENCE,
    scope: "items.read items.write",
  });
});

test("a token for somebody else, for another audience or by another issuer is no connection, and is not kept", async (t) => {
  for (const wrong of [
    { subject: "mallory", audience: AUDIENCE },
    { subject: "alice", audience: "another" },
    {
      subject: "alice",
      audience: AUDIENCE,
      issuer: "https://elsewhere.example",
    },
    "signed by nobody",
  ] as const) {
    const api = await machineProvider(t, FLOW);
    const host = openMachine(t, FLOW, api);
    const what = JSON.stringify(wrong);
    let token: string;
    if (typeof wrong === "string") {
      const real = await api.server.mintToken({
        subject: "alice",
        audience: AUDIENCE,
      });
      token = [
        ...real.split(".").slice(0, 2),
        Buffer.alloc(64, 1).toString("base64url"),
      ].join(".");
    } else {
      token = await api.server.mintToken(wrong);
    }
    answersWith(api, token);
    const over = await drive(host, host.as());
    assert.equal(over.status, "failed", what);
    assert.ok(asks(api) >= 1 && asks(api) <= 5, `${what}: ${asks(api)}`);
    await assertNotIn(host, token, what);
  }
  // The same way with a token that is right.
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  answersWith(
    api,
    await api.server.mintToken({ subject: "alice", audience: AUDIENCE }),
  );
  await connectMachine(host, host.as());
});

test("a token that does not say whose it is needs a word from the host, before anything is sent", async (t) => {
  const opaque = "canaryOpaqueSubject0123456789";
  const api = await machineProvider(t, FLOW);
  const elsewhere = await api.server.mintToken({
    subject: "alice",
    audience: "ceremony",
    issuer: "https://elsewhere.example",
  });
  for (const token of [opaque, elsewhere]) {
    const host = openMachine(t, FLOW, api, {
      subject: async () => ({ token }),
    });
    const over = await drive(host, host.as());
    assert.ok(over.status === "failed", JSON.stringify(over));
    assert.ok(over.failure.kind === "terminal", JSON.stringify(over));
    assert.equal(over.failure.reason, "not-permitted");
    assert.equal(asks(api), 0);
  }

  // What this provider gives for an opaque token is for `subject`.
  const named = await machineProvider(t, FLOW, { subject: "alice-there" });
  const as = async (said: Omit<SubjectToken, "token">) => {
    const host = openMachine(t, FLOW, named, {
      subject: async () => ({ token: opaque, ...said }),
    });
    return (await drive(host, host.as())).status;
  };
  assert.equal(await as({ subject: "alice-there" }), "success");
  assert.equal(await as({ subject: "alice" }), "failed");
});

test("a policy that asks for no such check takes a token of anybody", async (t) => {
  const api = await machineProvider(
    t,
    FLOW,
    {},
    {
      tokenExchange: {
        enabled: true,
        audiences: [AUDIENCE],
        subjectCheck: "none",
      },
    },
  );
  const host = openMachine(t, FLOW, api, {
    subject: async () => ({ token: "canaryOpaqueSubject0123456789" }),
  });
  await connectMachine(host, host.as());
});

test("what the host's policy does not allow is not asked for", async (t) => {
  for (const [tokenExchange, type] of [
    [{ enabled: false, audiences: [AUDIENCE] }, undefined],
    [{ enabled: true, audiences: ["another"] }, undefined],
    [
      { enabled: true, audiences: [AUDIENCE] },
      tokenTypeIdentifiers.refreshToken,
    ],
  ] as const) {
    const api = await machineProvider(
      t,
      FLOW,
      {},
      {
        tokenExchange: {
          ...tokenExchange,
          audiences: [...tokenExchange.audiences],
        },
      },
    );
    const host = openMachine(t, FLOW, api, {
      subject: async () => ({
        token: await minted(api),
        ...(type === undefined ? {} : { type }),
      }),
    });
    const over = await drive(host, host.as());
    const what = JSON.stringify([tokenExchange, type, over]);
    assert.ok(over.status === "failed", what);
    assert.ok(over.failure.kind === "terminal", what);
    assert.equal(over.failure.reason, "not-permitted", what);
    assert.equal(asks(api), 0, what);
  }
});

test("a token that was traded is good for its own life, whatever becomes of the first one", async (t) => {
  const api = await machineProvider(t, FLOW);
  let token: string | undefined = await minted(api);
  const host = openMachine(t, FLOW, api, {
    subject: async () => (token === undefined ? undefined : { token }),
  });
  const browser = host.as();
  await connectMachine(host, browser);
  token = undefined;
  host.later(30 * MINUTE);
  await connectMachine(host, browser);
  assert.equal(asks(api), 1);
  // Once it has ended there is nothing to trade, and nobody is told otherwise.
  host.later(31 * MINUTE);
  assert.equal((await drive(host, browser)).status, "failed");
});
