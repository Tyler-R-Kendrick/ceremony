/**
 * What the flows with a secret of the person keep to at their edges. The answers of the
 * providers here were recorded from nobody, and every credential is made up.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import {
  apiKeyAdapters,
  httpBasicAdapters,
  type ApiKeyCalls,
} from "../../src/server/kernel/credential.js";
import {
  Api,
  CANARY,
  collecting,
  connect,
  flows,
  type Flow,
  held,
  openCredential,
  RUNS_OF,
  says,
  secretOf,
} from "./credential-host.js";
import { ORIGIN, type State } from "./host.js";

const DAY = 24 * 60 * 60_000;

const verify = (flow: Flow, calls: Partial<ApiKeyCalls>) => {
  const all: ApiKeyCalls = {
    check: "https://api.example/v1/me",
    placement: { in: "header", name: "x-api-key" },
    ...calls,
  };
  const { operators } =
    flow === "api-key" ? apiKeyAdapters(all) : httpBasicAdapters(all);
  return operators.verify({
    values: { entered: secretOf(flow) },
    attempt: 1,
    idempotencyKey: "run:verify:0",
  });
};

for (const flow of flows) {
  const good = secretOf(flow);

  test(`${flow}: a provider is left alone for a day at most`, async () => {
    for (const status of [429, 503]) {
      const said = await verify(flow, {
        fetch: async () =>
          says(status, { "retry-after": "864000" })({} as Request),
      });
      assert.equal((said as { retryAfter?: number }).retryAfter, DAY);
    }
  });

  test(`${flow}: the body of an answer is let go of`, async () => {
    let cancelled = 0;
    const body = new ReadableStream({
      cancel: () => {
        cancelled += 1;
      },
    });
    await verify(flow, { fetch: async () => new Response(body) });
    assert.equal(cancelled, 1);
  });

  test(`${flow}: where a secret has no address to go to, what is said of it does not have it`, async () => {
    for (const check of ["http://api.example/v1/me", "no address"]) {
      await assert.rejects(verify(flow, { check }), (error: Error) => {
        assert.match(error.message, /no address/);
        for (const each of Object.values(good)) {
          assert.ok(!`${error.stack} ${String(error.cause)}`.includes(each));
        }
        return true;
      });
    }
  });

  test(`${flow}: what is kept for one provider is not for another at the same address`, async (t) => {
    const [api, second] = [new Api(flow), new Api(flow, "second")];
    Object.assign(second, { check: `${api.check}/second` });
    api.knows(good);
    const host = openCredential(t, flow, [api, second]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    const answer = await browser.post(RUNS_OF[flow], { provider: "second" });
    collecting((await answer.json()) as State);
    assert.equal(second.seen.length, 0);
  });

  test(`${flow}: what is kept for a provider is not sent to another address of it`, async (t) => {
    const api = new Api(flow);
    api.knows(good);
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    assert.equal(await connect(host, browser, good), 1);
    const sent = api.seen.length;
    // A host that forgets to change the version of its configuration with it.
    Object.assign(api, { check: "https://moved.example/v1/me" });
    collecting(await browser.begin());
    assert.equal(api.seen.length, sent);
  });

  test(`${flow}: the page says so while the secret is being checked`, async (t) => {
    const api = new Api(flow);
    api.knows(good);
    const host = openCredential(t, flow, [api]);
    const browser = host.as();
    const begun = await browser.begin();
    const out = held(api);
    api.instead.push(out.say);
    const entering = browser.enter(begun, good);
    await out.waiting;
    const response = await browser.get(`${RUNS_OF[flow]}/${begun.runId}/human`);
    assert.equal(response.status, 409);
    const text = await response.text();
    assert.match(text, /busy/);
    assert.doesNotMatch(text, /<input/);
    out.release();
    assert.equal((await entering).status, "success");
  });

  test(`${flow}: a page that is left keeps nothing that was typed`, async (t) => {
    const host = openCredential(t, flow, [new Api(flow)]);
    const begun = await host.as().begin();
    const address = `${RUNS_OF[flow]}/${begun.runId}/human`;
    const page = await host.as().get(address);
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const tab = await browser.newPage();
    await tab.route("**/*", async (route) =>
      route.fulfill({
        status: page.status,
        headers: Object.fromEntries(page.headers),
        body: await page.clone().text(),
      }),
    );
    await tab.goto(ORIGIN + address);
    const inputs = tab.locator("input");
    const count = await inputs.count();
    assert.equal(count, Object.keys(good).length);
    for (let each = 0; each < count; each += 1) {
      await inputs.nth(each).fill(CANARY);
    }
    const values = await tab.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
      return [...document.querySelectorAll("input")].map(({ value }) => value);
    });
    assert.deepEqual(values, Array(count).fill(""));
  });
}
