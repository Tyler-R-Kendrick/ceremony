/**
 * What the routes are told while a request is under way: by the host, whether a run
 * may go on, and by GitHub, whether the app is there that the person is sent to.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostsOn,
  runsOf,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import {
  Caller,
  type HostSays,
} from "../../verification/kernel-routes/turns.js";
import {
  asked,
  type Browser,
  GitHub,
  type Host,
  MINUTE,
  RUNS,
} from "./host.js";

const QUESTIONS: ReadonlySet<string> = new Set([
  "configuration",
  "policy",
  "admission",
]);
/** The host never allows the runs of `v1`, and always those of `v2`. */
const REFUSES: HostSays = { configurationVersion: "v1", allows: false };
const ALLOWS: HostSays = { configurationVersion: "v2", allows: true };

interface Scene {
  readonly host: Host;
  readonly browser: Browser;
  readonly runId: string;
  readonly back: string;
  readonly requestId: string;
}
type Request = (scene: Scene) => Promise<Response | undefined>;
const REQUESTS: Readonly<Record<string, Request>> = {
  state: ({ browser, runId }) => browser.get(`${RUNS}/${runId}`),
  human: ({ browser, runId }) => browser.get(`${RUNS}/${runId}/human`),
  begin: ({ browser }) => browser.post(RUNS, {}),
  made: ({ browser, back }) => browser.get(back),
  cancel: ({ browser, runId, requestId }) =>
    browser.post(`${RUNS}/${runId}/answer`, { requestId, action: "cancel" }),
  // The outbox is asked again for what a pass could not do.
  wake: async ({ host }) => {
    await host.pass().catch(() => undefined);
    return undefined;
  },
};

for (const [what, request] of Object.entries(REQUESTS)) {
  for (const atOnce of [false, true]) {
    // A host that is asked two things may move on between them. One that also moves
    // back cannot be told from one that allows the run, unless it says both at once.
    const when = atOnce
      ? "moves on and back, and gives both answers at once"
      : "moves on between any two of its answers";
    test(`a run the host refuses is not gone on with where it ${when}: ${what}`, async (t) => {
      const opens = await hostsOn(t, "SQLite");
      const wrong: string[] = [];
      /** The host moves on before this question, and back before that one. */
      const meets = async (from: number, to: number): Promise<number> => {
        const { host, says, close } = await opens({ atOnce });
        const [{ browser, runId, back }, other] = await twoApps(host);
        const { requestId } = asked(await browser.state(runId), "registerApp");
        // Then the hour of the request has passed, and the run is to be woken.
        if (what === "wake") host.later(61 * MINUTE);
        // A wake-up is for the run of the other session too, and either may be first.
        const journals = () =>
          Promise.all([runId, other.runId].map((id) => host.journal(id)));
        const before = await journals();
        Object.assign(says, REFUSES);
        const caller = await Caller.of(() =>
          request({ host, browser, runId, back, requestId }),
        );
        let questions = 0;
        while (!caller.over) {
          if (QUESTIONS.has(caller.place)) {
            if (questions === from) Object.assign(says, ALLOWS);
            if (questions === to) Object.assign(says, REFUSES);
            questions += 1;
          }
          await caller.steps(1);
        }
        const response = await caller.finish();
        const goesOn: string[] = [];
        if (response?.status === 200 && what === "begin") {
          // It may begin a run of the configuration that is allowed, and no other.
          const { runId: begun } = (await response.json()) as State;
          const run = (await runsOf(host)).find(({ id }) => id === begun);
          if (run?.configurationVersion !== "v2") goesOn.push("it is answered");
        } else if (response !== undefined && response.status !== 403) {
          goesOn.push(`it is answered with ${response.status}`);
        }
        try {
          assert.deepEqual(await journals(), before);
        } catch {
          goesOn.push("a journal has changed");
        }
        if (goesOn.length > 0) {
          const until = to < Infinity ? `, and back before ${to}` : "";
          wrong.push(
            `on before question ${from}${until}: ${goesOn.join(", ")}`,
          );
        }
        await close();
        return questions;
      };
      // With `to` behind the last question the host does not move back.
      let most = await meets(Infinity, Infinity);
      for (let from = 0; from < most; from += 1) {
        const last = atOnce ? most : from + 1;
        for (let to = from + 1; to <= last; to += 1) {
          most = Math.max(most, await meets(from, atOnce ? to : Infinity));
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
}
type State = { readonly runId: string };

test("the person is sent to the address of an app that GitHub knew when it was asked", async (t) => {
  const opens = await hostsOn(t, "SQLite");
  const wrong: string[] = [];
  let sentBack = 0;
  let sentToNew = 0;
  /**
   * The app is deleted before this turn of the page, and there is another by that
   * one. Whether it is deleted counts only for what GitHub is asked next, so it
   * goes there alone: answers nothing where the page does something else.
   */
  const meets = async (
    deleted: number,
    made: number,
  ): Promise<boolean | undefined> => {
    const known = new Set<string>();
    const github = new GitHub();
    const { fetch } = github;
    Object.assign(github, {
      fetch: (async (input, init) => {
        const response = await fetch(input, init);
        const { url } = input instanceof Request ? input : { url: `${input}` };
        if (new URL(url).pathname === "/app" && response.ok) {
          known.add(((await response.clone().json()) as { slug: string }).slug);
        }
        return response;
      }) satisfies typeof globalThis.fetch,
    });
    const { host, close } = await opens({}, github);
    const [a, b] = await twoApps(host);
    await a.browser.get(a.back);
    asked(await a.browser.state(a.runId), "installApp");
    known.clear();
    const page = await Caller.of(() =>
      a.browser.get(`${RUNS}/${a.runId}/human`),
    );
    let isUnderWay = await page.steps(deleted);
    if (isUnderWay && deleted > 0 && !page.place.startsWith("/")) {
      await page.finish();
      await close();
      return undefined;
    }
    if (isUnderWay) {
      github.apps.shift();
      isUnderWay = await page.steps(made - deleted);
    }
    if (isUnderWay) {
      // Another session makes a new one, and it is kept over the old one.
      await b.browser.get(b.back);
      const response = await page.finish();
      assert.ok(response && response.status < 500);
      const to = response.headers.get("location") ?? "";
      const [, slug] = /^https:\/\/github\.com\/apps\/([^/]+)\//.exec(to) ?? [];
      if (slug === undefined) sentBack += 1;
      else {
        if (github.apps.some((app) => app.slug === slug)) sentToNew += 1;
        if (!known.has(slug)) {
          wrong.push(`deleted before turn ${deleted}, another before ${made}`);
        }
      }
      // Whoever was sent back, or to an app that has gone since, loads it again:
      // their run then asks for an app, or is handed over to one that has it.
      let again = "";
      for (let left = 3; left > 0 && !again.includes("/apps/"); left -= 1) {
        again = await a.browser.installAt(a.runId);
      }
      assert.ok(again.includes(`/apps/${github.apps[0]?.slug}/`), again);
    }
    await close();
    return isUnderWay;
  };
  for (let deleted = 0; ; deleted += 1) {
    const isUnderWay = await meets(deleted, deleted);
    if (isUnderWay === undefined) continue;
    if (!isUnderWay) break;
    for (let made = deleted + 1; await meets(deleted, made); made += 1);
  }
  assert.ok(sentBack > 0, "the app is found to be gone, and another is made");
  assert.ok(sentToNew > 0, "another app is there by the look");
  assert.deepEqual(wrong, []);
});
