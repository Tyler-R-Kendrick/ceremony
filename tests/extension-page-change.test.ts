import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

/**
 * A poll that meets a page change. After a submission the worker looks at the
 * tab four times a second, and a look that comes just as the next page replaces
 * the old one is refused by the engine. Whether that happens in a real browser
 * is a matter of milliseconds, so the worker runs here against a Chromium-shaped
 * API whose calls into the page fail when a test says so.
 */
const built = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../extensions/browser-login/worker.ts", import.meta.url),
    ),
  ],
  bundle: true,
  packages: "external",
  format: "cjs",
  platform: "node",
  write: false,
});
const workerBundle = built.outputFiles[0]!.text;
const require = createRequire(import.meta.url);

const origin = "http://127.0.0.1:4321";
const account = "account-1";
const REFUSED = {
  error: "Operation refused or uncertain; inspect the tab before continuing.",
};
const id = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** What crosses into or out of the worker is a copy, as it is in a browser. */
const copy = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

type Call = "executeScript" | "observe" | "verify-fixture";
type Page = "login" | "account";
type Callback = (value?: unknown) => void;
type Listener = (
  message: unknown,
  sender: { id: string; url: string },
  reply: Callback,
) => boolean | void;

const control = (n: number, kind: string, label: string) => ({
  ref: id(n),
  form: id(10),
  kind,
  label,
  recipient: `${origin}/login`,
});

function host() {
  const listeners: Listener[] = [];
  const stored: Record<string, unknown> = {};
  const applied: unknown[] = [];
  const state: { page: Page; origin: string; failing: Set<Call> } = {
    page: "login",
    origin,
    failing: new Set(),
  };
  const runtime = {
    id: "extension-id",
    lastError: undefined as { message: string } | undefined,
    getURL: (path: string) => `chrome-extension://extension-id/${path}`,
    getManifest: () => ({ version: "0.1.0" }),
    onMessage: {
      addListener: (listener: Listener) => listeners.push(listener),
    },
  };
  /** Answer as Chromium does: a failure is only told in `lastError`. */
  const answer = (done: Callback, value: unknown, failed = false): void => {
    runtime.lastError = failed
      ? { message: "Frame with ID 0 was removed." }
      : undefined;
    done(failed ? undefined : value);
    runtime.lastError = undefined;
  };
  const chrome = {
    runtime,
    tabs: {
      get: (tabId: number, done: Callback) =>
        answer(done, { id: tabId, url: `${state.origin}/${state.page}` }),
      sendMessage: (
        _tab: number,
        message: { type: string },
        _options: unknown,
        done: Callback,
      ) => {
        const { type } = message;
        if (type === "apply") {
          applied.push(message);
          return answer(done, { status: "submitted-unverified" });
        }
        if (type === "verify-fixture")
          return answer(done, { verified: true }, state.failing.has(type));
        answer(
          done,
          {
            document: id(state.page === "login" ? 21 : 22),
            origin: state.origin,
            challenge: false,
            passkey: false,
            controls:
              state.page === "login"
                ? [
                    control(1, "identifier", "Username"),
                    control(2, "password", "Password"),
                    control(3, "submit", "Sign in"),
                  ]
                : [],
          },
          state.failing.has("observe"),
        );
      },
    },
    scripting: {
      executeScript: (_options: unknown, done: Callback) =>
        answer(
          done,
          [{ documentId: `document-${state.page}` }],
          state.failing.has("executeScript"),
        ),
    },
    permissions: {
      contains: (_options: unknown, done: Callback) => answer(done, true),
    },
    storage: {
      session: {
        get: (key: string, done: Callback) =>
          answer(done, key in stored ? { [key]: copy(stored[key]) } : {}),
        set: (value: object, done: Callback) => {
          Object.assign(stored, copy(value));
          answer(done, undefined);
        },
        remove: (key: string, done: Callback) => {
          delete stored[key];
          answer(done, undefined);
        },
      },
    },
  };
  runInNewContext(workerBundle, {
    console,
    require,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    chrome,
  });
  const ask = async (message: unknown): Promise<unknown> => {
    const value = await new Promise<unknown>((resolve) => {
      for (const listener of listeners)
        listener(
          message,
          { id: runtime.id, url: runtime.getURL("ui.html") },
          resolve,
        );
    });
    return copy(value);
  };
  return { state, applied, ask };
}

/** A run whose one submission is sent and whose next page is on its way. */
async function submitted() {
  const h = host();
  const { runId } = (await h.ask({
    type: "multi-inspect",
    tabId: 7,
    origin,
    frameId: 0,
    frameOrigin: origin,
    profile: "owned-fixture-login",
    expectedAccount: account,
  })) as { runId: string };
  assert.ok(runId);
  assert.deepEqual(
    await h.ask({
      type: "multi-submit",
      runId,
      approve: true,
      username: "owner",
      password: "fixture-password",
    }),
    { status: "waiting" },
  );
  return {
    ...h,
    look: () => h.ask({ type: "multi-observe", runId }),
  };
}

for (const call of ["executeScript", "observe", "verify-fixture"] as const)
  test(`a page that is replaced during ${call} is looked at again`, async () => {
    const run = await submitted();
    run.state.page = "account";
    run.state.failing.add(call);
    assert.deepEqual(await run.look(), { status: "waiting" });
    run.state.failing.clear();
    assert.deepEqual(await run.look(), { status: "verified-fixture" });
    assert.equal(run.applied.length, 1, "nothing is submitted again");
  });

test("a page that stays out of reach ends the run", async () => {
  const run = await submitted();
  run.state.failing.add("executeScript");
  for (let missed = 0; missed < 5; missed += 1)
    assert.deepEqual(await run.look(), { status: "waiting" });
  assert.deepEqual(await run.look(), REFUSED);
  assert.equal(run.applied.length, 1);
});

test("a page of another origin ends the run at once, in reach or not", async () => {
  for (const failing of [[], ["executeScript"]] as Call[][]) {
    const run = await submitted();
    run.state.origin = "http://127.0.0.1:9";
    failing.forEach((call) => run.state.failing.add(call));
    assert.deepEqual(await run.look(), REFUSED);
    assert.equal(run.applied.length, 1);
  }
});
