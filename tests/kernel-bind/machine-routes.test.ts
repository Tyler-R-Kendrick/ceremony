/**
 * What the runs of the two flows without a person have in common: who may begin
 * one, what a second begin does, and that nobody is stranded. `machine-host.ts` says
 * what the routes are.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { MINUTE, open, ORIGIN, RUNS } from "./host.js";
import {
  asks,
  connectMachine,
  drive,
  flows,
  machineProvider,
  openMachine,
  PROFILE_OF,
  RUNS_OF,
  TOKEN,
  wait,
} from "./machine-host.js";
import { held, lostReply, tooMany } from "./oauth-host.js";
import { givenUpOn, outcomes, reset } from "./person.js";

const refuses =
  (error: string, status = 400) =>
  (): Response =>
    Response.json({ error }, { status });

const people: Record<string, Partial<ActorContext>> = {
  "another person": { subjectId: "bob", sessionId: "bob-session" },
  "another session of the person": { sessionId: "another-session" },
  "another tenant": { tenantId: "another-tenant" },
  "an agent of the person": { actorKind: "agent" },
  "a person who may not run anything": { capabilities: ["reviewer"] },
};

for (const flow of flows) {
  const runs = RUNS_OF[flow];

  test(`${flow}: one begin is enough, and the next one finds the token there is`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    const begun = await browser.begin();
    assert.equal(begun.status, "success", JSON.stringify(begun));
    assert.equal((await browser.state(begun.runId)).status, "success");
    assert.deepEqual(outcomes(await host.journal(begun.runId)), [
      flow === "client-credentials" ? "issued" : "exchanged",
    ]);
    assert.equal((await browser.begin()).status, "success");
    const elsewhere = host.as({ sessionId: "another-session" });
    assert.equal((await elsewhere.begin()).status, "success");
    assert.equal(asks(api), 1);
  });

  test(`${flow}: many who begin at a time have the provider asked once`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const sessions = ["alice-session", "alice-session", "second", "third"].map(
      (sessionId) => host.as({ sessionId }),
    );
    await Promise.all(sessions.map((each) => each.begin()));
    for (const each of sessions) await connectMachine(host, each);
    assert.equal(asks(api), 1);
  });

  test(`${flow}: a second begin while the provider is asked is the same run, and asks nobody`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    const out = held(api);
    api.instead.push({ path: TOKEN, say: out.say });
    const first = browser.begin();
    await out.waiting;
    const second = await browser.begin();
    assert.equal(second.status, "busy", JSON.stringify(second));
    assert.equal(asks(api), 1);
    out.release();
    const { runId, status } = await first;
    assert.equal(status, "success");
    assert.equal(second.runId, runId);
    assert.equal((await browser.state(runId)).status, "success");
    assert.equal(asks(api), 1);
  });

  test(`${flow}: a provider that wants to be left alone is, and then the run goes on without anybody`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    api.instead.push({ path: TOKEN, say: tooMany(120) });
    const begun = await browser.begin();
    assert.ok(begun.status === "waiting", JSON.stringify(begun));
    const rest = begun.wakeAt - Date.now();
    assert.ok(Math.abs(rest - 120_000) < 5_000, String(rest));
    host.later(100_000);
    await host.pass();
    assert.deepEqual(await browser.begin(), begun);
    assert.deepEqual(await browser.state(begun.runId), begun);
    assert.equal(asks(api), 1);

    wait(host, begun);
    await host.pass();
    assert.equal(asks(api), 2);
    assert.equal((await browser.state(begun.runId)).status, "success");
    assert.equal(asks(api), 2);
  });

  test(`${flow}: a token that has ended is replaced once, whoever asks and however many`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    const { runId } = await connectMachine(host, browser);
    for (const times of [2, 3]) {
      host.later(61 * MINUTE);
      const sessions = ["alice-session", "second", "third"].map((sessionId) =>
        host.as({ sessionId }),
      );
      await Promise.all(sessions.map((each) => each.begin()));
      for (const each of sessions) await connectMachine(host, each);
      assert.equal(asks(api), times);
    }
    // The page of the first run is no lie either.
    host.later(61 * MINUTE);
    assert.equal((await browser.state(runId)).status, "success");
    assert.equal(asks(api), 4);
  });

  test(`${flow}: whatever goes wrong with a request, the run goes on`, async (t) => {
    for (const what of [
      "the reply with the token is lost",
      "the connection is reset",
      "it is down",
      "a page of somebody in between",
    ] as const) {
      const api = await machineProvider(t, flow);
      const host = openMachine(t, flow, api);
      const say = {
        "the reply with the token is lost": lostReply(api),
        "the connection is reset": reset,
        "it is down": () => new Response(null, { status: 503 }),
        "a page of somebody in between": () =>
          new Response("<html>Hello</html>", {
            headers: { "content-type": "text/html" },
          }),
      }[what];
      api.instead.push({ path: TOKEN, say });
      await connectMachine(host, host.as());
      assert.equal(asks(api), 2, what);
    }
  });

  test(`${flow}: a caller that is given up on leaves the run to the next one`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    const out = held(api);
    api.instead.push({ path: TOKEN, say: out.say });
    const first = browser.begin();
    await out.waiting;
    await givenUpOn({ ...host, as: host.githubAs });
    await connectMachine(host, browser);
    out.release();
    await first;
    await connectMachine(host, browser);
    assert.equal(asks(api), 2);
  });

  test(`${flow}: a provider that stays down is asked a few times, and again by the next begin`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    const down = () => new Response(null, { status: 503 });
    for (let time = 0; time < 10; time += 1) {
      api.instead.push({ path: TOKEN, say: down });
    }
    const over = await drive(host, browser);
    assert.equal(over.status, "failed", JSON.stringify(over));
    assert.ok(asks(api) >= 2 && asks(api) <= 5, String(asks(api)));
    api.instead.length = 0;
    const next = await connectMachine(host, browser);
    assert.notEqual(next.runId, over.runId);
  });

  test(`${flow}: a refusal ends the run, and another configuration begins one`, async (t) => {
    for (const [error, status, reason] of [
      ["unauthorized_client", 400, "request-rejected"],
      ["invalid_scope", 400, "request-rejected"],
      [
        "invalid_client",
        401,
        flow === "token-exchange" ? "client-rejected" : undefined,
      ],
    ] as const) {
      const api = await machineProvider(t, flow);
      const host = openMachine(t, flow, api);
      const browser = host.as();
      for (let time = 0; time < 10; time += 1) {
        api.instead.push({ path: TOKEN, say: refuses(error, status) });
      }
      const over = await drive(host, browser);
      assert.ok(over.status === "failed", JSON.stringify(over));
      if (reason !== undefined) {
        assert.ok(over.failure.kind === "terminal", JSON.stringify(over));
        assert.equal(over.failure.reason, reason);
      }
      // A secret that was refused is not sent again while there is no other.
      assert.equal(asks(api), 1, error);
      api.instead.length = 0;
      host.configure("v2");
      await connectMachine(host, browser);
    }
  });

  test(`${flow}: less than what was asked for is no connection`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    api.instead.push({
      path: TOKEN,
      say: async (request) =>
        Response.json({
          ...((await (await api.own(request)).json()) as object),
          scope: "items.read",
        }),
    });
    const over = await drive(host, host.as());
    assert.ok(over.status === "failed", JSON.stringify(over));
    assert.ok(over.failure.kind === "terminal", JSON.stringify(over));
    assert.equal(over.failure.reason, "request-rejected");
  });

  test(`${flow}: a run is for the session that began it, while the host allows it`, async (t) => {
    const api = await machineProvider(t, flow);
    const seen: unknown[] = [];
    let allowed = true;
    const host = openMachine(t, flow, api, {
      authorize: async (actor, run) => {
        const { subjectId, provider, profile, target, origin } = run;
        seen.push([actor.subjectId, subjectId, provider, profile]);
        assert.deepEqual([target, origin], [api.server.issuer, ORIGIN]);
        return allowed;
      },
    });
    const browser = host.as();
    api.instead.push({ path: TOKEN, say: tooMany(30) });
    const { runId } = await browser.begin();
    host.later(MINUTE);
    const before = await host.kept();
    const refused = async (who: typeof browser, what: string) => {
      const { status } = await who.get(`${runs}/${runId}`);
      assert.ok(status >= 400 && status < 500, `${what}: ${status}`);
      assert.deepEqual(await host.kept(), before, what);
      assert.equal(asks(api), 1, what);
    };
    for (const [what, person] of Object.entries(people)) {
      await refused(host.as(person), what);
    }
    allowed = false;
    await refused(browser, "the host's policy");
    allowed = true;
    host.configure("v2");
    await refused(browser, "another configuration");
    host.configure("v1");
    assert.equal((await browser.state(runId)).status, "success");
    assert.ok(seen.length > 0);
    for (const one of seen) {
      assert.deepEqual(one, ["alice", "alice", "api", PROFILE_OF[flow]]);
    }
  });

  test(`${flow}: only a person who may run things begins one, where the host allows it`, async (t) => {
    const api = await machineProvider(t, flow);
    let allowed = true;
    const host = openMachine(t, flow, api, { authorize: async () => allowed });
    const refused = async (
      person: Partial<ActorContext>,
      what: string,
      headers?: Readonly<Record<string, string>>,
    ) => {
      const body = { provider: "api" };
      const { status } = await host.as(person).post(runs, body, headers);
      assert.ok([401, 403].includes(status), `${what}: ${status}`);
      assert.deepEqual(await host.kept(), [], what);
      assert.deepEqual(api.calls, [], what);
    };
    for (const what of [
      "an agent of the person",
      "a person who may not run anything",
    ]) {
      await refused(people[what] ?? {}, what);
    }
    await refused({}, "another site", { origin: "https://elsewhere.example" });
    allowed = false;
    await refused({}, "the host's policy");
    allowed = true;
    await connectMachine(host, host.as());
    // A token that is there already is for nobody the host refuses.
    allowed = false;
    const again = await host.as().post(runs, { provider: "api" });
    assert.equal(again.status, 403);
  });

  test(`${flow}: a run is for a provider the host names, and there is nothing to answer`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    for (const [body, status] of [
      [{ provider: "nobody" }, 404],
      [{ provider: "api", scopes: ["admin"] }, 400],
      [{ provider: "api", audience: "another" }, 400],
      [{ provider: "api", subjectToken: "made-up" }, 400],
      [{}, 400],
    ] as const) {
      const response = await browser.post(runs, body);
      assert.equal(response.status, status, JSON.stringify(body));
    }
    assert.deepEqual(await host.kept(), []);
    assert.deepEqual(api.calls, []);

    api.instead.push({ path: TOKEN, say: tooMany(30) });
    const { runId } = await browser.begin();
    const before = await host.kept();
    const answer = { requestId: `${runId}:requestToken:1`, action: "done" };
    for (const response of [
      await browser.post(`${runs}/${runId}/answer`, answer),
      await browser.get(`${runs}/${runId}/human`),
      await browser.get(`${runs.replace(/runs$/, "return")}?code=1&state=2`),
    ]) {
      assert.equal(response.status, 404);
    }
    assert.deepEqual(await host.kept(), before);
    assert.equal(asks(api), 1);
  });

  test(`${flow}: its runs are its own, and one timer wakes them beside the others`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    const browser = host.as();
    api.instead.push({ path: TOKEN, say: tooMany(30) });
    const { runId } = await browser.begin();
    const github = await host.githubAs().begin();
    const other = flows.find((each) => each !== flow)!;
    for (const address of [
      `${RUNS}/${runId}`,
      `/api/v1/kernel/oauth/runs/${runId}`,
      `/api/v1/kernel/device/runs/${runId}`,
      `${RUNS_OF[other]}/${runId}`,
      `${runs}/${github.runId}`,
    ]) {
      const { status } = await browser.get(address);
      assert.ok(status >= 400 && status < 500, `${address}: ${status}`);
    }
    host.later(61 * MINUTE);
    await host.pass();
    assert.deepEqual(outcomes(await host.journal(github.runId)), ["abandoned"]);
    assert.equal(asks(api), 2);
    assert.equal(outcomes(await host.journal(runId)).length, 2);
  });

  test(`${flow}: without a word from the host there are no such runs, and it needs no GitHub`, async (t) => {
    const without = open(t);
    const response = await without.as().post(runs, { provider: "api" });
    assert.equal(response.status, 404);
    assert.deepEqual(await without.kept(), []);
    const api = await machineProvider(t, flow);
    const alone = openMachine(t, flow, api, { githubEnabled: false });
    await connectMachine(alone, alone.as());
  });
}
