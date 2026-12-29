/**
 * One browser session has one open run at a time, whoever comes in between: the
 * person in another tab, another session of theirs, or a host that changes its mind.
 *
 * A request stops before each of its store transactions, questions to the host and
 * calls to GitHub, and somebody else goes on there. Every place is tried, and each
 * test says how many of them were the hard case, so that none passes by missing it.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  hostsOn,
  STORES,
  twoApps,
  wrongWith,
} from "../../verification/kernel-routes/scenes.js";
import {
  Caller,
  comesTo,
  type HostSays,
} from "../../verification/kernel-routes/turns.js";
import { asked, type Browser, RUNS, withApp } from "./host.js";

const SESSION = "session-a";
const QUESTIONS: ReadonlySet<string> = new Set([
  "configuration",
  "policy",
  "admission",
]);

/** In another tab the person cancels the run, and begins again. */
async function cancelsAndBegins(browser: Browser, runId: string) {
  const { requestId } = asked(await browser.state(runId), "registerApp");
  return async (): Promise<{ readonly isAnother: boolean }> => {
    const cancel = await Caller.of(() =>
      browser.post(`${RUNS}/${runId}/answer`, { requestId, action: "cancel" }),
    );
    // Where the request has the run at this moment, they are told that it is busy.
    await cancel.finish();
    const begin = await Caller.of(() => browser.post(RUNS, {}));
    const second = (await (await begin.finish())?.json()) as { runId: string };
    return { isAnother: second.runId !== runId };
  };
}

for (const name of STORES) {
  test(`a page that was slow does not hand over a run that has ended, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const wrong: string[] = [];
    let ended = 0;
    for (let at = 0; ; at += 1) {
      const { host, close } = await opens();
      const browser = host.as({ sessionId: SESSION });
      const { runId } = await browser.begin();
      const cancels = await cancelsAndBegins(browser, runId);
      // Another session of the person has made the app.
      await withApp(host);
      const page = await Caller.of(() => browser.get(`${RUNS}/${runId}/human`));
      const isUnderWay = await page.steps(at);
      if (isUnderWay) {
        if ((await cancels()).isAnother) ended += 1;
        const response = await page.finish();
        assert.ok(response && response.status < 500);
        const what = await wrongWith(host, browser, SESSION);
        if (what) wrong.push(`stopped before turn ${at}: ${what}`);
      }
      await close();
      if (!isUnderWay) break;
    }
    assert.ok(ended > 1, "the run ends while the page is under way");
    assert.deepEqual(wrong, []);
  });

  test(`a return that finds the app of another run does not hand over a run that has ended, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const wrong: string[] = [];
    let ended = 0;
    for (let at = 0; ; at += 1) {
      const { host, close } = await opens();
      const [a, b] = await twoApps(host);
      await b.browser.get(b.back);
      const cancels = await cancelsAndBegins(a.browser, a.runId);
      const back = await Caller.of(() => a.browser.get(a.back));
      const isUnderWay = await back.steps(at);
      if (isUnderWay) {
        if ((await cancels()).isAnother) ended += 1;
        const response = await back.finish();
        assert.ok(response && response.status < 500);
        const what = await wrongWith(host, a.browser, SESSION);
        if (what) wrong.push(`stopped before turn ${at}: ${what}`);
      }
      await close();
      if (!isUnderWay) break;
    }
    assert.ok(ended > 1, "the run ends while the return is under way");
    assert.deepEqual(wrong, []);
  });

  test(`a run whose configuration comes back is not open beside the one begun since, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const { host, says, close } = await opens();
    const browser = host.as({ sessionId: SESSION });
    await browser.begin();
    const wrong: string[] = [];
    // It comes back more than once, and each time there is a run begun since.
    for (const version of ["v2", "v1", "v2", "v1"]) {
      says.configurationVersion = version;
      const what = await wrongWith(host, browser, SESSION);
      if (what) wrong.push(`back at ${version}: ${what}`);
    }
    await close();
    assert.deepEqual(wrong, []);
  });

  test(`a run that was refused once is not open beside the one begun since, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const { host, says, close } = await opens();
    const browser = host.as({ sessionId: SESSION });
    const first = await browser.begin();
    const begin = await Caller.of(() => browser.post(RUNS, {}));
    await begin.until("policy");
    says.allows = false;
    await begin.step();
    says.allows = true;
    const second = (await (await begin.finish())?.json()) as { runId: string };
    assert.notEqual(second.runId, first.runId);
    const what = await wrongWith(host, browser, SESSION);
    await close();
    assert.equal(what, undefined);
  });
}

for (const [how, away] of [
  ["refuses", { allows: false }],
  ["has another configuration", { configurationVersion: "v2" }],
] as const) {
  test(`a session has one open run wherever its host ${how} for a while during a beginning`, async (t) => {
    const opens = await hostsOn(t, "SQLite");
    const wrong: string[] = [];
    let another = 0;
    /** Has the host change before this question, and change back before that one. */
    const meets = async (from: number, to: number) => {
      const { host, says, close } = await opens();
      const browser = host.as({ sessionId: SESSION });
      const first = await browser.begin();
      const begin = await Caller.of(() => browser.post(RUNS, {}));
      let questions = 0;
      while (!begin.over) {
        if (QUESTIONS.has(begin.place)) {
          if (questions === from) Object.assign(says, away);
          if (questions === to) Object.assign(says, HOST);
          questions += 1;
        }
        await begin.steps(1);
      }
      Object.assign(says, HOST);
      const response = await begin.finish();
      if (response?.status === 200) {
        const { runId } = (await response.json()) as { runId: string };
        if (runId !== first.runId) another += 1;
      } else assert.equal(response?.status, 403);
      const what = await wrongWith(host, browser, SESSION);
      if (what) wrong.push(`from question ${from} to ${to}: ${what}`);
      await close();
      return questions;
    };
    let most = await meets(Infinity, Infinity);
    for (let from = 0; from < most; from += 1) {
      for (let to = from + 1; to <= most; to += 1) {
        most = Math.max(most, await meets(from, to));
      }
    }
    assert.ok(another > 0, "a run is begun in place of the first");
    assert.deepEqual(wrong, []);
  });
}
const HOST: HostSays = { configurationVersion: "v1", allows: true };

for (const other of ["begin", "state", "human", "made"] as const) {
  test(`a beginning that takes the place of a run the host refused leaves one open run, whenever another request for that run comes: ${other}`, async (t) => {
    const opens = await hostsOn(t, "SQLite");
    const wrong: string[] = [];
    let another = 0;
    for (let at = 0; ; at += 1) {
      const { host, says, close } = await opens();
      const [a] = await twoApps(host);
      const { browser, runId } = a;
      const begin = await Caller.of(() => browser.post(RUNS, {}));
      await begin.until("policy");
      says.allows = false;
      await begin.step();
      says.allows = true;
      const isUnderWay = await begin.steps(at);
      if (isUnderWay) {
        const comes = await Caller.of(
          {
            begin: () => browser.post(RUNS, {}),
            state: () => browser.get(`${RUNS}/${runId}`),
            human: () => browser.get(`${RUNS}/${runId}/human`),
            made: () => browser.get(a.back),
          }[other],
        );
        const response = await comes.finish();
        assert.ok(response && response.status < 500);
        const begun = await begin.finish();
        assert.equal(begun?.status, 200);
        const second = (await begun.json()) as { runId: string };
        if (second.runId !== runId) another += 1;
        const what = await wrongWith(host, browser, SESSION);
        if (what) wrong.push(`stopped ${at} turns after its refusal: ${what}`);
      }
      await close();
      if (!isUnderWay) break;
    }
    assert.ok(another > 0, "a run is begun in place of the first");
    assert.deepEqual(wrong, []);
  });
}

/**
 * On PostgreSQL two transactions are under way at once, and each waits for the rows
 * the other has read. So here a request stops within its transactions too.
 */
test("a beginning and a page that take the place of one run at once leave one open run, on PostgreSQL", async (t) => {
  const opens = await hostsOn(t, "PostgreSQL", comesTo);
  const wrong: string[] = [];
  for (const stops of ["page", "begin"] as const) {
    for (let at = 0; ; at += 1) {
      const { host, says, close } = await opens();
      const browser = host.as({ sessionId: SESSION });
      const { runId } = await browser.begin();
      await withApp(host);
      // GitHub has said that the app is there, so the page hands the run over.
      const page = await Caller.of(() => browser.get(`${RUNS}/${runId}/human`));
      await page.until("/app");
      await page.step();
      // The host refuses the run once, so a beginning takes its place too.
      const begin = await Caller.of(() => browser.post(RUNS, {}));
      await begin.until("policy");
      says.allows = false;
      await begin.step();
      says.allows = true;
      const [one, other] = stops === "page" ? [page, begin] : [begin, page];
      const isUnderWay = await one.steps(at);
      if (isUnderWay) {
        const second = other.finish();
        // It may wait for a row that the first one has. The time decides only how
        // far it comes, and what is asserted holds however far that is.
        await Promise.race([second, delay(100)]);
        for (const response of await Promise.all([one.finish(), second])) {
          if (!response || response.status >= 500) {
            wrong.push(
              `the ${stops} stopped ${at} turns later: ${response?.status}`,
            );
          }
        }
        const what = await wrongWith(host, browser, SESSION);
        if (what) wrong.push(`the ${stops} stopped ${at} turns later: ${what}`);
      }
      await close();
      if (!isUnderWay) break;
    }
  }
  assert.deepEqual(wrong, []);
});
