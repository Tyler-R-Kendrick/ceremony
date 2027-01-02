/**
 * What went wrong in the path before the kernel, as scenarios on the kernel's:
 * a person who connects GitHub is never left where nothing they do helps, and
 * no effect lands twice. Each test is named after its finding.
 *
 * - G-F1: the app is made and stored, and the run is stranded.
 * - G-F2: a hand-off whose hour ends while its page is served is stranded.
 * - G-F3: one unanswered call to GitHub strands a step.
 * - G-F4: an app made under another account can be neither replaced nor recovered.
 * - C-F1: a step is run again while its first call is not recorded.
 * - C-F2: the late end of a first call overwrites what a second one completed.
 * - C-F3: a call that is out when the person cancels stays out for ever.
 * - C-F4: looking again reopens a step whose end nobody knows.
 *
 * "Not stranded" is `finish`: the person goes on from wherever they are, by the
 * pages alone, and gets their connection.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  asked,
  assertTaken,
  type Browser,
  GitHub,
  type Host,
  MINUTE,
  open,
  RUNS,
  withApp,
} from "./host.js";
import {
  finish,
  gate,
  givenUpOn,
  lostReply,
  outcomes,
  reset,
} from "./person.js";

/** The person's way from nothing to a connection, as far as it goes at once. */
async function journey(host: Host, browser: Browser): Promise<void> {
  const { github } = host;
  const begun = await browser.begin();
  if (begun.status !== "awaiting") return;
  const { runId } = begun;
  await browser.get(github.create(await browser.page(runId)));
  const state = await browser.state(runId);
  if (state.status !== "awaiting") return;
  if (state.request.operator !== "installApp") return;
  await browser.get(github.install(await browser.installAt(runId)));
}

/** How many calls to GitHub the journey makes, all of them answered. */
async function callsOf(host: Host): Promise<number> {
  await journey(host, host.as());
  const { length } = host.github.calls;
  assert.equal((await host.as().begin()).status, "success");
  return length;
}

test("G-F1 G-F3: whichever call GitHub leaves unanswered, the person gets there with one app", async (t) => {
  const total = await callsOf(open(t));
  assert.ok(total >= 5, String(total));
  const silences: Record<string, () => Response> = {
    "the connection is reset": reset,
    "GitHub is unavailable": () => new Response(null, { status: 503 }),
  };
  for (const [how, say] of Object.entries(silences)) {
    // One call, and every one from there on until the person has been through.
    for (const length of [1, Infinity]) {
      for (let first = 0; first < total; first += 1) {
        const github = new GitHub();
        const answer = github.fetch;
        let calls = 0;
        let silent = 0;
        let over = false;
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const call = calls++;
          if (over || call < first || call >= first + length) {
            return answer(input, init);
          }
          silent += 1;
          return say();
        };
        const host = open(t, { github: { fetch } }, github);
        const browser = host.as();
        const what = `${how}, from call ${first}, ${length} long`;
        await journey(host, browser);
        assert.ok(silent > 0, what);
        over = true;
        await finish(host, browser, what);
        // No call that went unanswered was taken by GitHub.
        assert.equal(github.apps.length, 1, what);
        assert.equal(github.conversions, 1, what);
      }
    }
  }
});

test("G-F1: a host that dies anywhere on a return leaves a run the person finishes", async (t) => {
  const seen = { lostApp: 0, keptApp: 0, lostToken: 0 };
  for (const hop of ["registration", "installation"] as const) {
    for (let writes = 0; ; writes += 1) {
      const host = open(t);
      const { github } = host;
      const browser = host.as();
      const { runId } = await browser.begin();
      let back = github.create(await browser.page(runId));
      if (hop === "installation") {
        assertTaken(await browser.get(back), runId);
        back = github.install(await browser.installAt(runId));
      }
      const store = host.store as {
        transaction: typeof host.store.transaction;
      };
      const { transaction } = store;
      let left = writes;
      let died = false;
      store.transaction = async (work) => {
        if (left-- > 0) return transaction(work);
        died = true;
        throw new Error("the host is gone");
      };
      await browser.get(back).catch(() => undefined);
      store.transaction = transaction;
      if (!died) break;

      const made = github.conversions;
      const minted = github.minted.length;
      const what = `${hop}, gone after ${writes}`;
      await givenUpOn(host);
      // The person loads the address again, as the page in front of them failed.
      const again = await browser.get(back);
      assert.ok(again.status < 500, `${what}: ${again.status}`);
      await finish(host, browser, what);
      // An app is made again only where its key was with the host that died.
      assert.ok(github.apps.length <= (made === 1 ? 2 : 1), what);
      if (hop === "registration" && made === 1) {
        seen[github.apps.length === 1 ? "keptApp" : "lostApp"] += 1;
      }
      if (hop === "installation") {
        assert.equal(github.apps.length, 1, what);
        assert.equal(github.conversions, 1, what);
        if (minted === 1 && github.minted.length === 2) seen.lostToken += 1;
      }
    }
  }
  for (const [what, times] of Object.entries(seen)) assert.ok(times > 0, what);
});

test("G-F1: a return that comes again while its code is traded leaves the run as it is", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  const { say, waiting, release } = gate(host.github);
  host.github.instead.push({ path: /\/conversions$/, say });
  const first = browser.get(back);
  await waiting;
  const journal = await host.journal(runId);
  const again = browser.get(back);
  assert.equal((await browser.state(runId)).status, "busy");
  assert.deepEqual(await host.journal(runId), journal);
  release();
  assertTaken(await first, runId);
  assert.ok((await again).status < 500);
  assert.equal(host.github.conversions, 1);
  asked(await browser.state(runId), "installApp");
  await finish(host, browser);
  assert.equal(host.github.apps.length, 1);
});

test("G-F2: an app installed from a page that was served as its hour ended is installed", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  // The host asks GitHub for the app before it sends the person there.
  const { say, waiting, release } = gate(github);
  github.instead.push({ path: /^\/app$/, say });
  const page = browser.installAt(runId);
  await waiting;
  host.later(61 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(runId)).at(-1), "abandoned");
  release();

  const address = await page;
  if (new URL(address).origin === "https://github.com") {
    await browser.get(github.install(address));
    // The person has done what they were asked for, and is not asked for it again.
    assert.equal((await browser.state(runId)).status, "success");
  }
  await finish(host, browser);
  assert.equal(github.installations.length, 1);
  assert.equal(github.apps.length, 1);
});

test("G-F2: an app installed and come back from after the hour is found where it is", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  const back = host.github.install(await browser.installAt(runId));
  host.later(61 * MINUTE);
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(host.github.installations.length, 1);
  assert.equal(host.github.minted.length, 1);
});

test("G-F2: a registration that ends as its page is served leaves the person a new one", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const page = await browser.page(runId);
  host.later(61 * MINUTE);
  await browser.get(host.github.create(page));
  assert.equal(host.github.conversions, 0);
  await finish(host, browser);
  assert.equal(host.github.conversions, 1);
});

test("G-F4: an app made under another account is told as that, and another takes its place", async (t) => {
  const account = "octocat";
  const host = open(t, { expectedAccount: account });
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  const first = await browser.page(runId);
  assert.match(first.replace(/<[^>]+>/g, " "), /\boctocat\b/);
  await browser.get(github.create(first, "mallory"));
  const state = await browser.state(runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.ok(state.failure.kind === "terminal");
  assert.equal(state.failure.reason, "wrong-owner");

  const next = await browser.begin();
  asked(next, "registerApp");
  const second = await browser.page(next.runId);
  await browser.get(github.create(second, account));
  asked(await browser.state(next.runId), "installApp");
  const at = await browser.installAt(next.runId);
  // It is the new app the person installs.
  assert.ok(at.includes(`/apps/${github.apps[1]!.slug}/`), at);
  await browser.get(github.install(at, { account }));
  assert.equal((await browser.state(next.runId)).status, "success");
  assert.equal(github.conversions, 2);
  assert.equal(github.minted.length, 1);
});

test("C-F1: whoever asks while a call is out does not make it again", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  const ways = async () => {
    const statuses = [await browser.state(runId), await browser.begin()];
    for (const { status } of statuses) assert.equal(status, "busy");
    await host.pass().catch(() => undefined);
  };

  const trade = gate(github);
  github.instead.push({ path: /\/conversions$/, say: trade.say });
  const registered = browser.get(github.create(await browser.page(runId)));
  await trade.waiting;
  await ways();
  trade.release();
  assertTaken(await registered, runId);
  assert.equal(github.conversions, 1);

  const mint = gate(github);
  github.instead.push({ path: /\/access_tokens$/, say: mint.say });
  const installed = browser.get(github.install(await browser.installAt(runId)));
  await mint.waiting;
  await ways();
  mint.release();
  assertTaken(await installed, runId);
  assert.equal(github.minted.length, 1);
  assert.equal((await browser.state(runId)).status, "success");
});

test("C-F2: a first call that ends after a second has completed the step changes nothing", async (t) => {
  for (const end of ["an answer", "no answer"] as const) {
    const host = open(t);
    const { github } = host;
    const { browser, runId } = await withApp(host);
    const { say, waiting, release } = gate(github);
    github.instead.push({
      path: /\/access_tokens$/,
      say: async (request) => {
        const response = await say(request);
        return end === "an answer" ? response : reset();
      },
    });
    const first = browser.get(github.install(await browser.installAt(runId)));
    await waiting;
    // Whoever made the call is given up on, and somebody else makes it.
    await givenUpOn(host);
    assert.equal((await browser.state(runId)).status, "success");
    const before = [await host.journal(runId), await host.kept()];
    release();
    await first;
    assert.deepEqual([await host.journal(runId), await host.kept()], before);
    assert.equal((await browser.state(runId)).status, "success", end);
    assert.equal((await browser.begin()).status, "success", end);
  }
});

test("C-F3: a call that is out when the person cancels ends, and so does the run", async (t) => {
  for (const end of ["it is answered", "its caller dies"] as const) {
    const host = open(t);
    const { github } = host;
    const browser = host.as();
    const begun = await browser.begin();
    const { runId } = begun;
    const { requestId } = asked(begun, "registerApp");
    const { say, waiting, release } = gate(github);
    github.instead.push({ path: /\/conversions$/, say });
    const back = github.create(await browser.page(runId));
    const first = browser.get(back);
    await waiting;
    const cancel = browser.post(`${RUNS}/${runId}/answer`, {
      requestId,
      action: "cancel",
    });
    if (end === "its caller dies") await givenUpOn(host);
    else release();
    assert.equal((await cancel).status, 200, end);
    release();
    await first;

    // The request the person answered was over. The one there is now ends it.
    const now = await browser.state(runId);
    assert.ok(now.status === "awaiting", JSON.stringify(now));
    await browser.post(`${RUNS}/${runId}/answer`, {
      requestId: now.request.requestId,
      action: "cancel",
    });
    const cancelled = await browser.state(runId);
    assert.ok(cancelled.status === "failed", JSON.stringify(cancelled));
    assert.ok(cancelled.failure.kind === "terminal");
    assert.equal(cancelled.failure.reason, "declined");
    const before = [await host.journal(runId), await host.kept()];
    host.later(61 * MINUTE);
    await host.pass();
    await browser.get(back);
    assert.deepEqual(await host.journal(runId), before[0], end);
    assert.deepEqual(await browser.state(runId), cancelled, end);
    assert.equal(github.conversions, 1, end);
    await finish(host, browser, end);
  }
});

test("C-F4: a registration nobody knows the end of is not asked for again by looking", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = github.create(await browser.page(runId));
  host.later(61 * MINUTE);
  const over = await browser.state(runId);
  assert.equal(over.status, "failed");
  const journal = await host.journal(runId);
  for (let look = 0; look < 3; look += 1) {
    await host.pass();
    await browser.get(`${RUNS}/${runId}/human`);
    await browser.get(back);
    assert.deepEqual(await browser.state(runId), over);
    host.later(MINUTE);
  }
  assert.deepEqual(await host.journal(runId), journal);
  assert.equal(github.conversions, 0);
  // The person decides for another, and gets there.
  await finish(host, browser);
});

test("C-F4: an installation nobody knows the end of is not taken for absent while GitHub is silent", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  github.install(await browser.installAt(runId));
  host.later(61 * MINUTE);
  const silent = {
    path: /\/installation$/,
    say: () => new Response(null, { status: 503 }),
  };
  github.instead.push(...Array.from({ length: 50 }, () => silent));
  // Nobody asks the person for it again while GitHub does not say.
  for (let look = 0; look < 3; look += 1) {
    const state = await browser.state(runId);
    assert.notEqual(state.status, "awaiting", JSON.stringify(state));
  }
  github.instead.length = 0;
  assert.equal((await browser.begin()).status, "success");
  assert.equal(github.installations.length, 1);
});

test("C-F4: a code that was traded behind a lost reply is not traded again, and the person goes on at once", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = github.create(await browser.page(runId));
  github.instead.push({ path: /\/conversions$/, say: lostReply(github) });
  assertTaken(await browser.get(back), runId);
  assert.equal(github.conversions, 1);
  // The key of that app is lost. Without a wait, the person makes another.
  asked(await browser.state(runId), "registerApp");
  await browser.get(back);
  assert.equal(github.conversions, 1);
  await browser.get(github.create(await browser.page(runId)));
  await browser.get(github.install(await browser.installAt(runId)));
  const state = await browser.state(runId);
  assert.ok(state.status === "success", JSON.stringify(state));
  // They are told that something of theirs may be left at GitHub.
  assert.deepEqual(state.leftBehind, ["convertManifest"]);
  assert.equal(github.conversions, 2);
});
