/**
 * Ties KernelRoutes.tla to the code: the same two requests meet in the model and
 * at the real routes, over a real SQLite store.
 *
 *   node --no-experimental-webstorage --import tsx --test \
 *     verification/kernel-routes/conformance.test.ts
 *
 * TLC prints every way each meeting in Conformance.tla can end: what each person
 * is answered, and what is left in the store and at GitHub. Here one request is
 * stopped before each of its transactions, its questions to the host and its calls
 * to GitHub in turn, and the other one is made there, or the host changes its mind
 * there. Each end seen has to be one the model has, and each end the model has has
 * to be seen. The requests go on in turns (turns.ts), so nothing here depends on
 * how fast the machine is.
 *
 * The host, its browsers and GitHub are those of tests/kernel-bind. GitHub's
 * answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { before, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { JournalEntry } from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import { digest, type Run } from "../../src/server/kernel/runs.js";
import {
  ACCOUNT,
  alice,
  asked,
  type Browser,
  formOf,
  GitHub,
  type Host,
  INSTALLATION_RETURN,
  MINUTE,
  ORIGIN,
  RUNS,
  TENANT,
} from "../../tests/kernel-bind/host.js";
import { givenUpOn, textOf } from "../../tests/kernel-bind/person.js";
import {
  Caller,
  comesTo,
  failsToKeep,
  type HostSays,
  openInTurns,
} from "./turns.js";

type Store = { transaction: Host["store"]["transaction"] };
const SESSIONS = ["session-a", "session-b"];
const VERSIONS = ["v1", "v2"];
/** The steps that ask the person for something. */
const ASKS: Readonly<Record<string, string>> = {
  registerApp: "register",
  installApp: "install",
};

const model = new Map<string, Set<string>>();
before(async () => {
  const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
  const said = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      "sh",
      [join(here, "..", "tlc.sh"), "kernel-routes", "Conformance"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (part) => (text += part));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });
  assert.match(said, /No error has been found/, said);
  for (const line of said.split("\n")) {
    if (!line.startsWith('"END ')) continue;
    // A sequence of TLA+ is a list of JSON in other brackets.
    const end = (JSON.parse(line) as string)
      .slice(4)
      .replaceAll("<<", "[")
      .replaceAll(">>", "]");
    const [meeting, ...rest] = JSON.parse(end) as [string, ...unknown[]];
    const ends = model.get(meeting) ?? new Set();
    model.set(meeting, ends.add(JSON.stringify(rest)));
  }
});

/** What the model calls the place a run is at, from its journal. */
function placeOf(entries: readonly JournalEntry[]): string {
  const last = entries.findLast(({ kind }) => kind !== "claim");
  if (last === undefined) return "new";
  if (last.kind === "over") return "done";
  if (last.kind === "begin" && last.work.kind === "act") {
    const { operator } = last.work;
    if (operator === "convertManifest") return "trading";
    return ASKS[operator] ?? operator;
  }
  assert.ok(last.kind === "end", JSON.stringify(last));
  if (last.notBefore !== undefined) return "rest";
  const { result } = last;
  assert.ok(result.kind === "act", JSON.stringify(last));
  const places: Readonly<Record<string, string>> = {
    declined: "failed",
    abandoned: "failed",
    minted: "done",
  };
  return places[result.outcome] ?? result.outcome;
}

/** A host whose store says in which order its runs were begun. */
class Scene {
  readonly host: Host;
  readonly store: Store;
  /** The runs, from 1 on as in the model. */
  readonly ids: string[] = [];
  readonly browsers: readonly Browser[];
  readonly says: HostSays;
  /** The apps that GitHub does not know any more. */
  readonly gone: GitHub["apps"][number][] = [];

  readonly close: () => Promise<void>;

  constructor() {
    const { host, says, close } = openInTurns(new GitHub());
    this.host = host;
    this.says = says;
    this.close = close;
    this.store = this.host.store as Store;
    this.browsers = SESSIONS.map((sessionId) => this.host.as({ sessionId }));
    const { transaction } = this.store;
    this.store.transaction = async (work) => {
      let begun: string[] = [];
      const done = await transaction((tx) => {
        begun = [];
        return work({
          ...tx,
          put: (key, value, revision, ...more) => {
            const [, id] = /^kernel-github-run:(.*)$/.exec(key.id) ?? [];
            if (id !== undefined && revision === null) begun.push(id);
            return tx.put(key, value, revision, ...more);
          },
        });
      });
      this.ids.push(...begun);
      return done;
    };
  }

  number(runId: string): number {
    return this.ids.indexOf(runId) + 1;
  }

  /** What the person is shown, as the model has it. */
  async shown(response: Response | undefined): Promise<[string, number]> {
    if (response === undefined) return ["nothing", 0];
    if (response.status === 403) return ["refused", 0];
    const text = await textOf(response);
    const named = (where: string): number => {
      const found = this.ids.filter((id) => where.includes(id));
      assert.equal(found.length, 1, where);
      return this.number(found[0] as string);
    };
    if (response.headers.get("content-type")?.includes("json")) {
      assert.equal(response.status, 200, text);
      const state = JSON.parse(text);
      const places: Readonly<Record<string, string>> = {
        ...ASKS,
        waiting: "rest",
        success: "done",
      };
      const what =
        state.status === "awaiting" ? state.request.operator : state.status;
      return [places[what] ?? what, this.number(state.runId)];
    }
    const to = response.headers.get("location") ?? "";
    if (response.status === 200 || to.startsWith("https://github.com/")) {
      const runs = await Promise.all(this.ids.map((id) => this.record(id)));
      const at = runs.findIndex(
        ({ handOff }) => handOff && (to + text).includes(handOff.state),
      );
      return ["page", at + 1];
    }
    if (response.status === 303) return ["back", named(to)];
    for (const [says, name] of [
      [/delete it at GitHub/, "not used"],
      [/Load this page again/, "busy"],
      [/does not confirm/, "not confirmed"],
    ] as const) {
      if (says.test(text)) return [name, named(text)];
    }
    assert.fail(`${response.status}: ${text}`);
  }

  private async get<T>(kind: "session", id: string): Promise<T | undefined> {
    return this.host.store.transaction(
      async (tx) => (await tx.get<T>({ tenant: TENANT, kind, id }))?.value,
    );
  }
  private async record(id: string): Promise<Run> {
    const run = await this.get<Run>("session", `kernel-github-run:${id}`);
    assert.ok(run);
    return run;
  }

  /** What is left, as the model prints it. */
  async left(): Promise<unknown[]> {
    const { github, store } = this.host;
    const runs = [];
    for (const id of this.ids) {
      const { sessionId, configurationVersion, next } = await this.record(id);
      const journal = await this.host.journal(id);
      runs.push([
        SESSIONS.indexOf(sessionId) + 1,
        VERSIONS.indexOf(configurationVersion) + 1,
        next === undefined ? 0 : this.number(next),
        placeOf(journal),
        // How many times the person was asked for something.
        journal.filter(
          (entry) =>
            entry.kind === "begin" &&
            entry.work.kind === "act" &&
            Object.hasOwn(ASKS, entry.work.operator),
        ).length,
      ]);
    }
    const latest = [];
    for (const session of SESSIONS) {
      const of = digest(alice.subjectId, session);
      const last = await this.get<{ runId: string }>(
        "session",
        `kernel-github-latest:${of}`,
      );
      latest.push(last === undefined ? 0 : this.number(last.runId));
    }
    const all = [...github.apps, ...this.gone].sort((a, b) => a.id - b.id);
    const apps = [];
    for (const version of VERSIONS) {
      const vault = storeVault(store, {
        tenant: TENANT,
        vault: JSON.stringify([
          githubAppAccess.id,
          alice.subjectId,
          version,
          ACCOUNT.toLowerCase(),
        ]),
      });
      const app = (await vault.get("app")) as { appId: number } | undefined;
      apps.push(all.findIndex(({ id }) => id === app?.appId) + 1);
    }
    const waiting = new Set(github.codes.values());
    return [
      runs,
      latest,
      apps,
      all.map((one) => (waiting.has(one) ? "ready" : "used")),
    ];
  }
}

/** A request, or something that happens and answers nobody. */
type Request = () => Promise<Response | undefined>;
type Pair = readonly [Request, Request];
interface Meeting {
  /** The second is the host, which changes its mind between two turns. */
  readonly host?: true;
  /**
   * Schedules in which the second request is stopped too, for the ends that need
   * one: before which turn the first is stopped, and before which the second. Where
   * the code has changed, `FIND_ENDS=1` stops both everywhere, and prints those that
   * show an end which nobody has shown yet.
   */
  readonly both?: readonly (readonly [
    at: number,
    until: number,
    swapped?: boolean,
  ])[];
  prepare(scene: Scene): Promise<Pair>;
}

/** Each session has a run and the way back from an app it has made. */
async function codes({ host, browsers }: Scene) {
  const pages: { runId: string; page: string }[] = [];
  for (const browser of browsers) {
    const { runId } = await browser.begin();
    pages.push({ runId, page: await browser.page(runId) });
  }
  const [a, b] = pages.map(({ runId, page }, at) => {
    const browser = browsers[at] as Browser;
    const back = host.github.create(page);
    return {
      handOff: formOf(page).state,
      back,
      made: () => browser.get(back),
      page: () => browser.get(`${RUNS}/${runId}/human`),
      state: () => browser.get(`${RUNS}/${runId}`),
      begin: () => browser.post(RUNS, {}),
      stolen: () => (browsers[1 - at] as Browser).get(back),
      cancel: async () => {
        const open = asked(await browser.state(runId), "registerApp");
        const body = { requestId: open.requestId, action: "cancel" };
        return () => browser.post(`${RUNS}/${runId}/answer`, body);
      },
    };
  });
  assert.ok(a && b);
  return [a, b] as const;
}
/** One session has a run and the way back from an app it has made. */
async function alone({ host, browsers: [browser] }: Scene) {
  assert.ok(browser);
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  return {
    made: () => browser.get(back),
    page: () => browser.get(`${RUNS}/${runId}/human`),
    state: () => browser.get(`${RUNS}/${runId}`),
    begin: () => browser.post(RUNS, {}),
    // The outbox is asked again for what a pass could not do.
    wake: async () => {
      await host.pass().catch(() => undefined);
      return undefined;
    },
  };
}
/** The same, once the hour of the request has passed. */
async function late(scene: Scene) {
  const all = await alone(scene);
  scene.host.later(61 * MINUTE);
  return all;
}
const refuse =
  ({ says }: Scene): Request =>
  async () => {
    says.allows = false;
    return undefined;
  };
const reconfigure =
  (scene: Scene): Request =>
  async () => {
    scene.says.configurationVersion = "v2";
    return undefined;
  };
/** The host allows what it has refused until now, and then has another configuration. */
const moveOn =
  (scene: Scene): Request =>
  async () => {
    await comesTo("allows");
    scene.says.allows = true;
    await comesTo("moves on");
    return reconfigure(scene)();
  };
/** The second session's app is deleted at GitHub, and its run asks for the installation still. */
async function deleted(scene: Scene) {
  const [first] = await kept(scene);
  const { host, browsers, ids } = scene;
  scene.gone.push(...host.github.apps.splice(1, 1));
  const at = `${RUNS}/${ids[1] as string}`;
  const browser = browsers[1] as Browser;
  return {
    first,
    page: () => browser.get(`${at}/human`),
    state: () => browser.get(at),
  };
}
/** The second session's app is in the vault, and its person was sent to install it. */
async function installing(scene: Scene) {
  const [first] = await kept(scene);
  const { host, browsers, ids } = scene;
  const browser = browsers[1] as Browser;
  const runId = ids[1] as string;
  const at = await browser.installAt(runId);
  return {
    at,
    first,
    install: () => {
      const back = host.github.install(at);
      return () => browser.get(back);
    },
    state: () => browser.get(`${RUNS}/${runId}`),
    cancel: async () => {
      const { requestId } = asked(await browser.state(runId), "installApp");
      const body = { requestId, action: "cancel" };
      return () => browser.post(`${RUNS}/${runId}/answer`, body);
    },
  };
}
/** A return from an installation with this number and this state. */
const claims = (browser: Browser, id: number, state: string): Request => {
  const url = new URL(INSTALLATION_RETURN, ORIGIN);
  url.searchParams.set("installation_id", String(id));
  url.searchParams.set("setup_action", "install");
  url.searchParams.set("state", state);
  return () => browser.get(url.href);
};

/** The same, once the second session's app is in the vault. */
async function kept(scene: Scene) {
  const both = await codes(scene);
  assert.deepEqual(await scene.shown(await both[1].made()), ["back", 2]);
  return both;
}

const MEETINGS: Readonly<Record<string, Meeting>> = {
  "two beginnings": {
    prepare: async ({ browsers: [browser] }) => {
      const begin = () => (browser as Browser).post(RUNS, {});
      return [begin, begin];
    },
  },
  "two returns": {
    // The second looks for a trade before the first has one, and takes it after that.
    both: [[14, 54]],
    prepare: async (scene) => {
      const [a, b] = await codes(scene);
      return [a.made, b.made];
    },
  },
  "one return twice": {
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, a.made];
    },
  },
  "a return and its page": {
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, a.page];
    },
  },
  "a page and another run's return": {
    prepare: async (scene) => {
      const [a, b] = await codes(scene);
      return [a.page, b.made];
    },
  },
  "a return and a look": {
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, a.state];
    },
  },
  "a return and a beginning": {
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, a.begin];
    },
  },
  "a return and a cancel": {
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, await a.cancel()];
    },
  },
  "a return with another's state": {
    prepare: async (scene) => {
      const [, b] = await codes(scene);
      return [b.stolen, b.state];
    },
  },
  "a page twice, with an app there": {
    prepare: async (scene) => {
      const [a] = await kept(scene);
      return [a.page, a.page];
    },
  },
  "a return and a page, with an app there": {
    // The page has handed the run over and has it, while the return is to see whether
    // it was the page that took its request.
    both: [[12, 7, false]],
    prepare: async (scene) => {
      const [a] = await kept(scene);
      return [a.made, a.page];
    },
  },
  "a page to the installation of an app that is gone, and a look": {
    // The look has the run while the page is to say that the app is gone.
    both: [[11, 7, false]],
    prepare: async (scene) => {
      const { page, state } = await deleted(scene);
      return [page, state];
    },
  },
  "a page twice, to the installation of an app that is gone": {
    prepare: async (scene) => {
      const { page } = await deleted(scene);
      return [page, page];
    },
  },
  "a page to the installation of an app that is gone, and another run's return":
    {
      prepare: async (scene) => {
        const { page, first } = await deleted(scene);
        return [page, first.made];
      },
    },
  "a page and a cancel, with an app there": {
    prepare: async (scene) => {
      const [a] = await kept(scene);
      return [a.page, await a.cancel()];
    },
  },
  "a page and a beginning, with an app there": {
    prepare: async (scene) => {
      const [a] = await kept(scene);
      return [a.page, a.begin];
    },
  },
  "a return and a refusal": {
    host: true,
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, refuse(scene)];
    },
  },
  "a page and a refusal": {
    host: true,
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.page, refuse(scene)];
    },
  },
  "a beginning and a refusal": {
    host: true,
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.begin, refuse(scene)];
    },
  },
  "a return and another configuration": {
    host: true,
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.made, reconfigure(scene)];
    },
  },
  "a beginning and another configuration": {
    host: true,
    prepare: async (scene) => {
      const [a] = await codes(scene);
      return [a.begin, reconfigure(scene)];
    },
  },
  "a look at a refused run, and a host that moves on and allows": {
    host: true,
    // The host allows the run before the look, and moves on once that is over.
    both: [[0, 1]],
    prepare: async (scene) => {
      const { state } = await alone(scene);
      await refuse(scene)();
      return [state, moveOn(scene)];
    },
  },
  "a beginning after a refused run, and a host that moves on and allows": {
    host: true,
    // The host allows the run before the beginning, or once that has found it refused,
    // and moves on when the beginning is over.
    both: [
      [0, 1],
      [7, 1],
    ],
    prepare: async (scene) => {
      const { begin } = await alone(scene);
      await refuse(scene)();
      return [begin, moveOn(scene)];
    },
  },
  "a wake and a refusal, once the hour is over": {
    host: true,
    prepare: async (scene) => {
      const { wake } = await late(scene);
      return [wake, refuse(scene)];
    },
  },
  "a wake and a look, once the hour is over": {
    prepare: async (scene) => {
      const { wake, state } = await late(scene);
      return [wake, state];
    },
  },
  "a return and a wake, once the hour is over": {
    prepare: async (scene) => {
      const { made, wake } = await late(scene);
      return [made, wake];
    },
  },
  "a wake and a look, of a refused run": {
    prepare: async (scene) => {
      const { wake, state } = await late(scene);
      await refuse(scene)();
      return [wake, state];
    },
  },
  "a wake and a look, of a run whose configuration is gone": {
    prepare: async (scene) => {
      const { wake, state } = await late(scene);
      await reconfigure(scene)();
      return [wake, state];
    },
  },
  "a return and a page, of a refused run": {
    prepare: async (scene) => {
      const { made, page } = await alone(scene);
      await refuse(scene)();
      return [made, page];
    },
  },
  "a return and a beginning, under another configuration": {
    // The return is led to the new run and has it, before the beginning goes on with it.
    both: [[9, 9, true]],
    prepare: async (scene) => {
      const { made, begin } = await alone(scene);
      await reconfigure(scene)();
      return [made, begin];
    },
  },
  "a return for a request that is over, and a look": {
    prepare: async (scene) => {
      const { github } = scene.host;
      const browser = scene.browsers[0] as Browser;
      const { runId } = await browser.begin();
      const page = await browser.page(runId);
      const back = github.create(page);
      // GitHub does not know the first code any more, so the person is asked again.
      github.codes.clear();
      const second = github.create(page);
      await browser.get(back);
      asked(await browser.state(runId), "registerApp");
      return [() => browser.get(second), () => browser.get(`${RUNS}/${runId}`)];
    },
  },
  "two beginnings after a run that failed": {
    prepare: async (scene) => {
      const { begin } = await alone(scene);
      const browser = scene.browsers[0] as Browser;
      const runId = scene.ids[0] as string;
      const { requestId } = asked(await browser.state(runId), "registerApp");
      await browser.post(`${RUNS}/${runId}/answer`, {
        requestId,
        action: "cancel",
      });
      return [begin, begin];
    },
  },
  "a return from the installation twice": {
    prepare: async (scene) => {
      const back = (await installing(scene)).install();
      return [back, back];
    },
  },
  "a return from the installation and a look": {
    prepare: async (scene) => {
      const { install, state } = await installing(scene);
      return [install(), state];
    },
  },
  "a return from the installation and a cancel": {
    prepare: async (scene) => {
      const { install, cancel } = await installing(scene);
      const answer = await cancel();
      return [install(), answer];
    },
  },
  "an installation GitHub does not have, and a look": {
    prepare: async (scene) => {
      const { at, state } = await installing(scene);
      const of = new URL(at).searchParams.get("state") as string;
      return [claims(scene.browsers[1] as Browser, 999_999, of), state];
    },
  },
  "a late return from the installation, and a look": {
    prepare: async (scene) => {
      const { install, state } = await installing(scene);
      // The hour of the request passes, and the run asks for the same again.
      scene.host.later(61 * MINUTE);
      const again = await (scene.browsers[1] as Browser).state(
        scene.ids[1] as string,
      );
      asked(again, "installApp");
      return [install(), state];
    },
  },
  "a new app with the state of an installation, and a look": {
    prepare: async (scene) => {
      const { at, first, state } = await installing(scene);
      const back = new URL(first.back);
      const of = new URL(at).searchParams.get("state") as string;
      back.searchParams.set("state", of);
      return [() => (scene.browsers[1] as Browser).get(back.href), state];
    },
  },
  "an installation with the state of a registration, and a look": {
    prepare: async (scene) => {
      const { first, install } = await installing(scene);
      install();
      const { id } = scene.host.github.installations[0] as { id: number };
      const browser = scene.browsers[0] as Browser;
      return [claims(browser, id, first.handOff), first.state];
    },
  },
};

/**
 * `outer`, with `inner` made as it is about to take its turn number `at`. With an
 * `until`, the inner one is stopped before that turn of its own, until the outer one
 * is over. Whoever finds something busy gives up, or waits with `waits` until the
 * other one is over. Nothing where one of them has no such turn.
 */
async function meet(
  at: number,
  { waits = false, until }: { waits?: boolean; until?: number | undefined },
  outer: Request,
  inner: Request,
): Promise<readonly [Caller, Caller] | undefined> {
  const one = await Caller.of(outer);
  if (!(await one.steps(at))) return undefined;
  const two = await Caller.of(inner);
  if (until === undefined) await two.finish(waits);
  else if (!(await two.steps(until))) return undefined;
  await one.finish();
  await two.finish();
  return [one, two];
}

/** The request, made to its end. Whatever it finds busy, it gives up on. */
const made = async (request: Request): Promise<Response | undefined> =>
  (await Caller.of(request)).finish();

/** The ends of one meeting: those the model has, and those that were seen. */
class Ends {
  readonly seen = new Set<string>();
  schedules = 0;
  constructor(readonly meeting: string) {}

  get all(): ReadonlySet<string> {
    const all = model.get(this.meeting);
    assert.ok(all, `the model has no meeting "${this.meeting}"`);
    return all;
  }

  /** That this end is one of the model's, which is noted. */
  assertModelled(end: readonly unknown[], how: string): void {
    const text = JSON.stringify(end);
    assert.ok(
      this.all.has(text),
      `${this.meeting}, ${how}: the code ends with\n  ${text}\nand the model with\n  ${[...this.all].join("\n  ")}`,
    );
    this.schedules += 1;
    this.seen.add(text);
  }

  assertAllSeen(t: TestContext): void {
    t.diagnostic(`${this.schedules} schedules, ${this.seen.size} ends`);
    assert.deepEqual(
      [...this.all].filter((end) => !this.seen.has(end)),
      [],
      "the model has ends that the code was not seen to have",
    );
  }
}

for (const [name, meeting] of Object.entries(MEETINGS)) {
  test(`${name}: the code has every end of the model, and no other`, async (t) => {
    const ends = new Ends(name);
    const holds = async (
      at: number,
      swapped: boolean,
      how: Parameters<typeof meet>[1],
    ) => {
      const scene = new Scene();
      const pair = await meeting.prepare(scene);
      const [outer, inner] = swapped ? [pair[1], pair[0]] : pair;
      const met = await meet(at, how, outer, inner);
      if (met !== undefined) {
        const [one, two] = swapped ? [met[1], met[0]] : met;
        ends.assertModelled(
          [
            await scene.shown(one.answer),
            await scene.shown(two.answer),
            [],
            ...(await scene.left()),
          ],
          `at ${at}, swapped ${swapped}, ${JSON.stringify(how)}`,
        );
      }
      await scene.close();
      return met;
    };
    const orders = meeting.host ? [false] : [false, true];
    for (const swapped of orders) {
      for (let at = 0; ; at += 1) {
        const met = await holds(at, swapped, {});
        if (met === undefined) {
          assert.ok(at > 1, String(at));
          break;
        }
        if (met[1].waited) await holds(at, swapped, { waits: true });
      }
      if (process.env["FIND_ENDS"]) continue;
      for (const [at, until, only] of meeting.both ?? []) {
        if (only !== undefined && only !== swapped) continue;
        assert.ok(await holds(at, swapped, { until }), `${at}, ${until}`);
      }
    }
    if (process.env["FIND_ENDS"]) {
      for (const swapped of orders) {
        for (let at = 0, some = true; some; at += 1) {
          some = false;
          for (let until = 1; ; until += 1) {
            const before = ends.seen.size;
            if ((await holds(at, swapped, { until })) === undefined) break;
            some = true;
            if (ends.seen.size === before) continue;
            t.diagnostic(`both: [${at}, ${until}], swapped ${swapped}`);
          }
        }
      }
    }
    ends.assertAllSeen(t);
  });
}

/**
 * A request of the first session, stopped before each of its turns. Where it dies it
 * takes none after that, or it is made to its end and its answer is lost. Where it lives it says nothing for a minute, and goes on once
 * the other session is done. By its clock its patience is over then, or it is not.
 */
interface Stopped {
  /** What is stopped: the return, or the page. */
  readonly page?: true;
  /** The other session's app is there already. */
  readonly there?: true;
  readonly lives?: true;
  readonly unkept?: true;
  /** The other session's return comes next, and not a beginning of the same one. */
  readonly other?: true;
  /** The person of the first session looks at its run in the end. */
  readonly looks?: true;
}
const STOPPED: Readonly<Record<string, Stopped>> = {
  "a return that dies": {},
  "a return whose app is not kept, and that dies": { unkept: true },
  "a return that dies, and another run's return": { other: true, looks: true },
  "a return given up on, and another run's return": {
    lives: true,
    other: true,
    looks: true,
  },
  "a return whose app is not kept, and that dies, and another run's return": {
    unkept: true,
    other: true,
    looks: true,
  },
  "a page that dies, with an app there": {
    page: true,
    there: true,
    looks: true,
  },
  "a return that dies, with an app there": { there: true, looks: true },
};
for (const [name, how] of Object.entries(STOPPED)) {
  test(`${name}: the code has every end of the model, and no other`, async (t) => {
    const ends = new Ends(name);
    const { lives = false } = how;
    for (const late of lives ? [false, true] : [false]) {
      for (let at = 0, isStopped = true; isStopped; at += 1) {
        const scene = new Scene();
        const [a, b] = await (how.there ? kept : codes)(scene);
        const fault = how.unkept ? failsToKeep(scene.host) : undefined;
        const first = await Caller.of(how.page ? a.page : a.made);
        isStopped = await first.steps(at);
        fault?.stop();
        if (isStopped || !lives) {
          await givenUpOn(scene.host);
          const next = await scene.shown(
            await made(how.other ? b.made : a.begin),
          );
          if (late) first.losesPatience();
          const told = await scene.shown(
            lives ? await first.finish() : undefined,
          );
          const end = how.looks
            ? [await scene.shown(await made(a.state)), next, told]
            : [told, next, []];
          ends.assertModelled(
            [...end, ...(await scene.left())],
            `stopped before ${at}, late ${late}`,
          );
        }
        await scene.close();
      }
    }
    ends.assertAllSeen(t);
  });
}
