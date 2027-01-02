/**
 * An API key and HTTP Basic on the kernel: what a person is asked, where their secret
 * goes and where it does not, and that nobody is stranded. `credential-host.ts` says
 * what the routes are.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { apiKey, httpBasic } from "../../src/kernel/flows/catalog.js";
import type { RunRecord } from "../../src/server/commands.js";
import {
  Api,
  CANARY,
  collecting,
  connect,
  flows,
  held,
  openCredential,
  RUNS_OF,
  says,
  type Secret,
  secretOf,
} from "./credential-host.js";
import { MINUTE, open, ORIGIN, RUNS, type State } from "./host.js";
import { givenUpOn, outcomes, reset } from "./person.js";

const people: Record<string, Partial<ActorContext>> = {
  "another person": { subjectId: "bob", sessionId: "bob-session" },
  "another session of the person": { sessionId: "another-session" },
  "another tenant": { tenantId: "another-tenant" },
  "an agent of the person": { actorKind: "agent" },
  "a person who may not run anything": { capabilities: ["reviewer"] },
};

/** How a run failed. */
const failure = (state: State) => {
  assert.ok(state.status === "failed", JSON.stringify(state));
  return state.failure;
};

for (const flow of flows) {
  const runs = RUNS_OF[flow];
  const good = secretOf(flow);
  const wrong = secretOf(flow, "Wrong");
  const other = secretOf(flow, "Other");
  /** A provider that knows the good secret. */
  const apiOf = (name?: string): Api => {
    const api = new Api(flow, name);
    api.knows(good);
    return api;
  };

  test(`${flow}: the person is asked once, and the next begin finds what they entered`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const request = collecting(begun);
    const { operators } = flow === "api-key" ? apiKey : httpBasic;
    assert.deepEqual(
      request.interface,
      JSON.parse(JSON.stringify(operators.collect.interface)),
    );
    // An agent on the page is never given a secret to type.
    assert.equal((request as { agentAnswers?: boolean }).agentAnswers, false);
    assert.deepEqual(await browser.begin(), begun);
    assert.deepEqual(await browser.state(begun.runId), begun);
    assert.equal(api.seen.length, 0);

    const over = await browser.enter(begun, good);
    assert.equal(over.status, "success", JSON.stringify(over));
    assert.equal(over.runId, begun.runId);
    assert.equal(api.times(good), 1);
    assert.deepEqual(outcomes(await host.journal(begun.runId)), [
      "entered",
      "accepted",
    ]);
    assert.equal((await browser.state(begun.runId)).status, "success");

    assert.equal((await browser.begin()).status, "success");
    const elsewhere = host.as({ sessionId: "another-session" });
    assert.equal((await elsewhere.begin()).status, "success");
    assert.equal(api.times(good), api.seen.length);
  });

  test(`${flow}: a secret is in the vault alone, and what was entered is gone when the run is over`, async (t) => {
    const written: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      t.mock.method(console, method, (...said: unknown[]) => {
        written.push(...said);
      });
    }
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    api.instead.push(says(429, { "retry-after": "120" }));
    const waiting = await browser.enter(await browser.begin(), good);
    assert.equal(waiting.status, "waiting", JSON.stringify(waiting));
    const during = await host.secretsIn();
    assert.ok(during.length > 0, "it is kept until it can be tried");
    assert.deepEqual([...new Set(during)], ["kernel-vault"]);

    host.later(2 * MINUTE);
    assert.equal((await browser.state(waiting.runId)).status, "success");
    await host.journal(waiting.runId);
    assert.deepEqual(await host.secretsIn(), ["kernel-vault"]);
    const said = inspect(written, { depth: Infinity, maxStringLength: null });
    assert.ok(!said.includes(CANARY));
  });

  test(`${flow}: a secret the provider refuses is dropped, and the person is asked again`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const again = await browser.enter(begun, wrong);
    assert.equal(again.runId, begun.runId);
    assert.notEqual(collecting(again).requestId, collecting(begun).requestId);
    assert.equal(api.times(wrong), 1);
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal((await browser.enter(again, good)).status, "success");
    assert.deepEqual(outcomes(await host.journal(begun.runId)), [
      "entered",
      "rejected",
      "entered",
      "accepted",
    ]);
  });

  test(`${flow}: however often it was wrong, the person can enter another one`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    let failed = 0;
    for (let time = 0; time < 8; time += 1) {
      const state = await browser.enter(await browser.begin(), wrong);
      if (state.status === "failed") failed += 1;
      assert.deepEqual(await host.secretsIn(), []);
    }
    assert.ok(failed > 0, "a run does not go on for ever");
    assert.equal(await connect(host, browser, good), 1);
  });

  for (const [what, status] of [
    ["its holder may do nothing here", 403],
    ["something nobody has declared", 400],
    ["there is nothing at its address", 404],
  ] as const) {
    test(`${flow}: where the provider says ${what}, the run ends, nothing is kept, and the next one asks again`, async (t) => {
      const api = apiOf();
      const host = openCredential(t, flow, [api]);
      const browser = host.as();
      for (let time = 0; time < 10; time += 1) api.instead.push(says(status));
      const over = await browser.enter(await browser.begin(), other);
      const { kind } = failure(over);
      if (status === 403) {
        assert.equal(kind, "terminal");
        assert.equal(api.seen.length, 1);
      }
      assert.deepEqual(await host.secretsIn(), []);
      api.instead.length = 0;
      const next = await browser.begin();
      collecting(next);
      assert.equal((await browser.enter(next, good)).status, "success");
      assert.equal(api.times(good), 1);
    });
  }

  test(`${flow}: a provider that wants to be left alone is, and then the run goes on without anybody`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    api.instead.push(says(429, { "retry-after": "120" }));
    const state = await browser.enter(await browser.begin(), good);
    assert.ok(state.status === "waiting", JSON.stringify(state));
    const rest = state.wakeAt - Date.now();
    assert.ok(Math.abs(rest - 120_000) < 5_000, String(rest));
    host.later(100_000);
    await host.pass();
    assert.deepEqual(await browser.begin(), state);
    assert.equal(api.seen.length, 1);

    host.later(21_000);
    await host.pass();
    assert.equal(api.seen.length, 2);
    assert.equal((await browser.state(state.runId)).status, "success");
    assert.equal(api.seen.length, 2);
  });

  test(`${flow}: whatever goes wrong with a request, the person is not asked again`, async (t) => {
    for (const say of [reset, says(500), says(503)]) {
      const api = apiOf();
      const host = openCredential(t, flow, [api]);
      api.instead.push(say);
      assert.equal(await connect(host, host.as(), good), 1);
      assert.equal(api.seen.length, 2);
    }
  });

  test(`${flow}: a provider that stays down is asked a few times, and the person is not stranded`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    for (let time = 0; time < 20; time += 1) api.instead.push(says(503));
    let state = await browser.enter(await browser.begin(), good);
    for (let turn = 0; turn < 10 && state.status === "waiting"; turn += 1) {
      host.later(Math.max(0, state.wakeAt - Date.now()) + 1);
      state = await browser.state(state.runId);
    }
    failure(state);
    assert.ok(api.seen.length <= 5, String(api.seen.length));
    assert.deepEqual(await host.secretsIn(), []);
    api.instead.length = 0;
    assert.equal(await connect(host, browser, good), 1);
  });

  test(`${flow}: a caller that is given up on leaves the secret to the next one, which asks nobody again`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const out = held(api);
    api.instead.push(out.say);
    const first = browser.send(begun, { action: "submit", fields: good });
    await out.waiting;
    await givenUpOn({ ...host, as: open(t).as });
    assert.equal((await browser.state(begun.runId)).status, "success");
    out.release();
    await first;
    assert.equal(await connect(host, browser, good), 0);
    assert.equal(
      outcomes(await host.journal(begun.runId)).filter(
        (each) => each === "entered",
      ).length,
      1,
    );
  });

  test(`${flow}: an answer that comes twice counts once`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const both = await Promise.all(
      [good, other].map((fields) =>
        browser.send(begun, { action: "submit", fields }),
      ),
    );
    assert.deepEqual(
      both.map(({ status }) => status),
      [200, 200],
    );
    assert.equal(api.seen.length, 1);
    // A page that never heard back sends it once more.
    const before = await browser.state(begun.runId);
    const late = await browser.send(begun, { action: "submit", fields: other });
    assert.deepEqual(await late.json(), before);
    assert.equal(api.seen.length, 1);
    assert.equal(
      outcomes(await host.journal(begun.runId)).filter(
        (each) => each === "entered",
      ).length,
      1,
    );
  });

  test(`${flow}: what one session has entered is tried for that session, and what the provider took is for all of them`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const [one, two] = [host.as(), host.as({ sessionId: "second" })];
    const [first, second] = [await one.begin(), await two.begin()];
    assert.notEqual(first.runId, second.runId);
    const out = held(api);
    api.instead.push(out.say);
    const entering = one.enter(first, good);
    await out.waiting;
    // Nobody knows yet whether it is good.
    collecting(await two.state(second.runId));
    collecting(await host.as({ sessionId: "third" }).begin());
    assert.equal(api.seen.length, 1);
    out.release();
    assert.equal((await entering).status, "success");
    // The request that is open there is answered by now.
    assert.equal((await two.state(second.runId)).status, "success");
    assert.equal((await two.begin()).status, "success");
  });

  test(`${flow}: a secret that was withdrawn is not taken for a connection, and is dropped`, async (t) => {
    const api = apiOf();
    api.knows(other);
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    api.forgets(good);
    const next = await browser.begin();
    collecting(next);
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal((await browser.enter(next, other)).status, "success");
  });

  test(`${flow}: a provider that does not answer a look takes nothing from the person`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    for (let time = 0; time < 20; time += 1) api.instead.push(says(503));
    await browser.begin();
    assert.ok((await host.secretsIn()).length > 0, "it is still there");
    api.instead.length = 0;
    const state = await browser.begin();
    // A run that was begun meanwhile may have asked. A new session finds it.
    const elsewhere = host.as({ sessionId: "another-session" });
    assert.equal((await elsewhere.begin()).status, "success");
    assert.equal((await browser.state(state.runId)).status, "success");
  });

  test(`${flow}: a secret for one configuration is sent nowhere under another`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    const sent = api.seen.length;
    host.configure("v2");
    const next = await browser.begin();
    collecting(next);
    assert.equal(api.seen.length, sent);
    assert.equal((await browser.enter(next, good)).status, "success");
  });

  test(`${flow}: an answer to a run whose configuration has changed is refused, and its secret goes nowhere`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    host.configure("v2");
    const answer = await browser.send(begun, {
      action: "submit",
      fields: good,
    });
    assert.equal(answer.status, 403);
    assert.equal(api.seen.length, 0);
    assert.deepEqual(await host.secretsIn(), []);
  });

  test(`${flow}: each provider has a secret of its own, and each person theirs`, async (t) => {
    const [api, second] = [apiOf(), apiOf("second")];
    const host = openCredential(t, flow, [api, second]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    const response = await browser.post(runs, { provider: "second" });
    assert.equal(response.status, 200);
    collecting((await response.json()) as State);
    for (const person of [
      { subjectId: "bob", sessionId: "bob-session" },
      { tenantId: "another-tenant" },
    ]) {
      collecting(await host.as(person).begin());
    }
    assert.equal(second.seen.length, 0);
  });

  test(`${flow}: the person may decline, and may come back`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const answer = await browser.send(begun, { action: "cancel" });
    assert.equal(answer.status, 200);
    const ended = failure((await answer.json()) as State);
    assert.ok(ended.kind === "terminal" && ended.reason === "declined");
    assert.equal(api.seen.length, 0);
    assert.equal(await connect(host, browser, good), 1);
  });

  test(`${flow}: an answer that cannot be used is refused, and leaves the request open`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const submit = { action: "submit" };
    const names = Object.keys(good);
    const fields: unknown[] = [
      undefined,
      null,
      {},
      [good],
      `${CANARY}Text`,
      { ...good, more: `${CANARY}More` },
      ...names.flatMap((name) => [
        Object.fromEntries(Object.entries(good).filter(([n]) => n !== name)),
        { ...good, [name]: "" },
        { ...good, [name]: 5 },
        { ...good, [name]: [`${CANARY}List`] },
        // Each would end a header, or be no letter of one.
        { ...good, [name]: `${CANARY}\r\nx-admin: 1` },
        { ...good, [name]: `${CANARY}\0` },
        { ...good, [name]: CANARY.padEnd(4097, "x") },
      ]),
      ...(flow === "http-basic"
        ? // RFC 7617, section 2.
          [{ ...good, username: `${CANARY}:User` }]
        : [{ key: "   " }]),
    ];
    for (const each of fields) {
      const body = each === undefined ? submit : { ...submit, fields: each };
      const answer = await browser.send(begun, body);
      assert.equal(answer.status, 400, JSON.stringify(each)?.slice(0, 80));
    }
    for (const body of [
      { action: "elsewhere", fields: good },
      { outcome: "entered", values: { entered: good } },
      { ...submit, fields: good, values: { credential: good } },
      { ...submit, outcome: "entered", fields: good },
    ]) {
      const answer = await browser.send(begun, body);
      assert.equal(answer.status, 400, Object.keys(body).join());
    }
    assert.equal(api.seen.length, 0);
    assert.deepEqual(await host.secretsIn(), []);
    assert.deepEqual(await browser.state(begun.runId), begun);
    assert.equal((await browser.enter(begun, good)).status, "success");
  });

  test(`${flow}: a secret of 4,096 characters is one like any other`, async (t) => {
    const api = new Api(flow);
    const long = Object.fromEntries(
      Object.keys(good).map((name) => [name, CANARY.padEnd(4096, "x")]),
    );
    api.knows(long);
    const host = openCredential(t, flow, [api]);
    assert.equal(await connect(host, host.as(), long), 1);
  });

  test(`${flow}: a run is of the session that began it, and an agent begins none`, async (t) => {
    const api = apiOf();
    const host = openCredential(t, flow, [api]);
    const begun = await host.as().begin();
    const { requestId } = collecting(begun);
    const address = `${runs}/${begun.runId}`;
    for (const [who, person] of Object.entries(people)) {
      const browser = host.as(person);
      assert.equal((await browser.get(address)).status, 403, who);
      assert.equal((await browser.get(`${address}/human`)).status, 403, who);
      const answer = await browser.post(`${address}/answer`, {
        requestId,
        action: "submit",
        fields: good,
      });
      assert.equal(answer.status, 403, who);
    }
    for (const who of [
      "an agent of the person",
      "a person who may not run anything",
    ]) {
      const browser = host.as(people[who]);
      const answer = await browser.post(runs, { provider: api.name });
      assert.equal(answer.status, 403, who);
    }
    for (const origin of ["https://elsewhere.example", "null"]) {
      const answer = await host
        .as()
        .post(
          `${address}/answer`,
          { requestId, action: "submit", fields: good },
          { origin },
        );
      assert.equal(answer.status, 403, origin);
    }
    assert.equal(api.seen.length, 0);
    assert.deepEqual(await host.secretsIn(), []);
    assert.deepEqual(await host.as().state(begun.runId), begun);
  });

  test(`${flow}: the host is asked about each run, and a secret for one it refuses goes nowhere`, async (t) => {
    const api = apiOf();
    const about: RunRecord[] = [];
    let allowed = true;
    const host = openCredential(t, flow, [api], {
      authorize: async (_actor, run) => {
        about.push(run);
        return allowed;
      },
    });
    const browser = host.as();
    const begun = await browser.begin();
    assert.ok(about.length > 0);
    for (const run of about) {
      assert.equal(run.provider, api.name);
      assert.equal(run.profile, flow);
      assert.equal(run.target, new URL(api.check).origin);
      assert.equal(run.origin, ORIGIN);
      assert.equal(run.subjectId, "alice");
    }
    allowed = false;
    const answer = await browser.send(begun, {
      action: "submit",
      fields: good,
    });
    assert.equal(answer.status, 403);
    assert.equal(api.seen.length, 0);
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal(
      (await browser.post(runs, { provider: api.name })).status,
      403,
    );
  });

  test(`${flow}: without a word of the host there are no such routes, and with it only these`, async (t) => {
    const without = open(t);
    const body = { provider: "api" };
    assert.equal((await without.as().post(runs, body)).status, 404);
    assert.equal((await without.as().post(RUNS, {})).status, 200);

    const host = openCredential(t, flow, [apiOf()]);
    const browser = host.as();
    for (const each of flows) {
      const { status } = await browser.post(RUNS_OF[each], body);
      assert.equal(status, each === flow ? 200 : 404, each);
    }
    assert.equal((await browser.post(runs, { provider: "no" })).status, 404);
    const { runId } = await browser.begin();
    assert.equal((await browser.get(runs)).status, 405);
    assert.equal((await browser.get(`${runs}/${runId}/answer`)).status, 405);
    assert.equal((await browser.get(`${runs}/${runId}/other`)).status, 404);
  });
}

test("a key is taken without the space around it, and a username and a password as they are", async (t) => {
  for (const [flow, typed, meant] of [
    ["api-key", { key: `  ${CANARY}Key\t\n` }, { key: `${CANARY}Key` }],
    [
      "http-basic",
      { username: `${CANARY} User `, password: ` ${CANARY} Word ` },
      { username: `${CANARY} User `, password: ` ${CANARY} Word ` },
    ],
  ] as const satisfies readonly (readonly [string, Secret, Secret])[]) {
    const api = new Api(flow);
    api.knows(meant);
    const host = openCredential(t, flow, [api]);
    assert.equal(await connect(host, host.as(), typed), 1, flow);
    assert.equal(api.times(meant), api.seen.length, flow);
  }
});
