/**
 * The primitive of a step on a page, tested with `@ui-sdk/core/testing`: its keys,
 * its focus, its names and both directions of reading. Then an agent on the same
 * page, through the bridge of the UI SDK, on the primitive and on the React
 * component. The page is `tests/kernel/ui-page.tsx`.
 */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type {} from "../kernel/ui-page.js";
import type { InterfaceSpec } from "../../src/kernel/ceremony.js";
import { test as base, expect, type Page } from "../fixtures/browser-test.js";

const test = base.extend<{ stage: Page }, { script: string }>({
  script: [
    async ({}, use) => {
      const { outputFiles } = await build({
        entryPoints: [
          fileURLToPath(new URL("../kernel/ui-page.tsx", import.meta.url)),
        ],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        target: "es2024",
        jsx: "automatic",
        // The warnings of the UI SDK are in its development build alone.
        conditions: ["development"],
      });
      await use(outputFiles[0]?.text ?? "");
    },
    { scope: "worker" },
  ],
  stage: async ({ page, script }, use) => {
    await page.setContent(
      '<!doctype html><html lang="en"><body><main></main></body></html>',
    );
    await page.addScriptTag({ content: script });
    await use(page);
  },
});

const account: InterfaceSpec = {
  title: "Choose an account",
  body: "Name the account to connect.",
  fields: [{ name: "login", label: "Account name", kind: "text" }],
  actions: [
    {
      id: "continue",
      label: "Continue",
      outcome: "chosen",
      emphasis: "primary",
    },
    {
      id: "cancel",
      label: "Not now",
      outcome: "declined",
      emphasis: "secondary",
    },
  ],
};
const request = { requestId: "run:choose:1", interface: account };
const { fields: _, ...consent } = account;

/** Interfaces that ask a person for what no agent may give. */
const persons: Readonly<Record<string, InterfaceSpec>> = {
  "a secret": {
    ...account,
    fields: [{ name: "key", label: "API key", kind: "secret" }],
  },
  "a hand-off": {
    ...account,
    actions: account.actions.map((action) =>
      action.id === "continue" ? { ...action, leavesPage: true } : action,
    ),
  },
  "an approval": consent,
};

test("a person goes through the step with Tab, and Enter in a field gives the primary answer", async ({
  stage,
}) => {
  const done = await stage.evaluate(async (request) => {
    const view = window.ui.step({ request });
    const at: (string | undefined)[] = [];
    const where = () =>
      at.push(document.activeElement?.getAttribute("data-slot") ?? undefined);
    await view.keys("Tab");
    where();
    await view.type("octo");
    await view.keys("Tab");
    where();
    await view.keys("Tab");
    where();
    await view.keys("Shift+Tab", "Shift+Tab");
    where();
    await view.keys("Enter");
    const parts = ["field", "action"] as const;
    const off = parts.map((slot) => view.part(slot)?.matches(":disabled"));
    // A step that is answered takes no second answer.
    view.api.answer("cancel");
    return { at, off, answers: window.ui.answers };
  }, request);
  expect(done).toEqual({
    at: [
      "ceremony-step-field",
      "ceremony-step-action",
      "ceremony-step-action",
      "ceremony-step-field",
    ],
    off: [true, true],
    answers: [
      {
        requestId: request.requestId,
        action: "continue",
        fields: { login: "octo" },
      },
    ],
  });
});

const signIn = {
  requestId: "run:sign-in:1",
  interface: {
    ...account,
    fields: [
      { name: "username", label: "User name", kind: "text" },
      { name: "password", label: "Password", kind: "secret" },
    ],
  } satisfies InterfaceSpec,
};
const signedIn = [
  {
    requestId: signIn.requestId,
    action: "continue",
    fields: { username: "octos", password: "cat" },
  },
];

test("each of two fields keeps what was typed into it", async ({ stage }) => {
  const answers = await stage.evaluate(async (request) => {
    const view = window.ui.step({ request });
    await view.keys("Tab");
    await view.type("octo");
    await view.keys("Tab");
    await view.type("cat");
    await view.keys("Shift+Tab");
    await view.type("s");
    await view.keys("Enter");
    return window.ui.answers;
  }, signIn);
  expect(answers).toEqual(signedIn);
});

test("each of two fields of the React component keeps what was typed into it", async ({
  stage,
}) => {
  await stage.evaluate((request) => window.ui.draw(request), signIn);
  await stage.getByLabel("User name").fill("octos");
  await stage.getByLabel("Password").fill("cat");
  await stage.getByRole("button", { name: "Continue" }).press("Enter");
  expect(await stage.evaluate(() => window.ui.answers)).toEqual(signedIn);
});

for (const key of ["Space", "Enter"])
  test(`${key} on a button gives the answer of that button`, async ({
    stage,
  }) => {
    const answers = await stage.evaluate(
      async ({ request, key }) => {
        const view = window.ui.step({ request });
        await view.keys("Tab", "Tab", "Tab", key);
        return window.ui.answers;
      },
      { request, key },
    );
    expect(answers).toEqual([
      { requestId: request.requestId, action: "cancel", fields: {} },
    ]);
  });

test("Enter that ends the writing of a word in an input method answers nothing", async ({
  stage,
}) => {
  const answers = await stage.evaluate(async (request) => {
    const view = window.ui.step({ request });
    await view.keys("Tab");
    // It is missed here if the focus is not in the field.
    document.querySelector("input:focus")!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await view.settle();
    return window.ui.answers;
  }, request);
  expect(answers).toEqual([]);
});

test("the focus is back where the person had it once an answer was not taken, and is never taken from elsewhere", async ({
  stage,
}) => {
  const focused = await stage.evaluate(
    async ({ request, consent }) => {
      const name = () =>
        document.activeElement?.getAttribute("name") ??
        document.activeElement?.textContent ??
        "";
      const found: Record<string, string> = {};

      const typed = window.ui.step({ request });
      await typed.keys("Tab");
      await typed.type("octo");
      typed.api.answer("continue");
      await typed.settle();
      typed.api.reopen();
      await typed.settle();
      found.field =
        document.activeElement === typed.part("field")
          ? (document.activeElement as HTMLInputElement).value
          : name();
      typed.unmount();

      const pressed = window.ui.step({
        request: { requestId: "run:consent:1", interface: consent },
      });
      await pressed.keys("Tab", "Tab", "Enter");
      pressed.api.reopen();
      await pressed.settle();
      found.button = name();
      pressed.unmount();

      const elsewhere = document.createElement("button");
      elsewhere.textContent = "Elsewhere";
      document.body.append(elsewhere);
      const left = window.ui.step({ request });
      await left.keys("Tab", "Enter");
      elsewhere.focus();
      left.api.reopen();
      await left.settle();
      found.elsewhere = name();
      return found;
    },
    { request, consent },
  );
  expect(focused).toEqual({
    field: "octo",
    button: "Not now",
    elsewhere: "Elsewhere",
  });
});

test("the step is a group with the name of its interface, and its controls have theirs", async ({
  stage,
}) => {
  await stage.evaluate((request) => {
    window.ui.step({ request });
  }, request);
  const group = stage.getByRole("group", {
    name: "Choose an account",
    exact: true,
  });
  await expect(group).toHaveCount(1);
  await expect(
    group.getByRole("textbox", { name: "Account name", exact: true }),
  ).toHaveCount(1);
  for (const name of ["Continue", "Not now"]) {
    await expect(group.getByRole("button", { name, exact: true })).toHaveCount(
      1,
    );
  }
});

test("the keys do the same in both directions of reading, and an arrow never leaves its control", async ({
  stage,
}) => {
  // `checkDirection` is for a pattern whose arrows move. Here none does.
  const [ltr, rtl] = await stage.evaluate(async (request) => {
    const runs: unknown[] = [];
    for (const dir of ["ltr", "rtl"]) {
      document.documentElement.dir = dir;
      const view = window.ui.step({ request });
      const seen: unknown[] = [];
      for (const key of [
        "Tab",
        "ArrowLeft",
        "ArrowRight",
        "Tab",
        "ArrowLeft",
        "ArrowRight",
        "Tab",
        "ArrowRight",
        "Shift+Tab",
        "Space",
      ]) {
        await view.keys(key);
        seen.push([
          key,
          document.activeElement?.textContent,
          view.api.isAnswered(),
        ]);
      }
      runs.push({ seen, answers: window.ui.answers.splice(0) });
      view.unmount();
    }
    return runs as [
      { seen: [string, string, boolean][]; answers: unknown[] },
      unknown,
    ];
  }, request);
  expect(rtl).toEqual(ltr);
  expect(ltr.answers).toEqual([
    { requestId: request.requestId, action: "continue", fields: {} },
  ]);
  const at = ltr.seen.map(([, text]) => text);
  expect(at.slice(0, 8)).toEqual([
    "",
    "",
    "",
    "Continue",
    "Continue",
    "Continue",
    "Not now",
    "Not now",
  ]);
});

test("the component is mirrored where the page reads from right to left", async ({
  stage,
}) => {
  await stage.setViewportSize({ width: 900, height: 700 });
  const wide: InterfaceSpec = { ...account, body: "Name it. ".repeat(30) };
  const boxes = (dir: string) =>
    stage.evaluate(
      ({ dir, request }) => {
        document.documentElement.dir = dir;
        window.ui.draw(request);
        const stage = (
          document.querySelector("[data-kernel-stage]") as HTMLElement
        ).getBoundingClientRect();
        return Object.fromEntries(
          Array.from(
            document.querySelectorAll<HTMLElement>("[data-box]"),
            (box) => {
              const { left, right, top, width } = box.getBoundingClientRect();
              return [
                box.dataset.box,
                [
                  dir === "rtl" ? stage.right - right : left - stage.left,
                  top - stage.top,
                  width,
                ].map(Math.round),
              ];
            },
          ),
        );
      },
      { dir, request: { requestId: `run:${dir}:1`, interface: wide } },
    );
  const ltr = await boxes("ltr");
  // A box that fills the stage would be mirrored whatever is done.
  const { width } = (await stage
    .locator("[data-kernel-stage]")
    .boundingBox()) as { width: number };
  const [start, , wide_] = ltr.body as [number, number, number];
  expect(width - wide_ - 2 * start).toBeGreaterThan(50);
  expect(await boxes("rtl")).toEqual(ltr);
});

test("an agent finds the open request by its id and answers it once, as a person would", async ({
  stage,
}) => {
  const done = await stage.evaluate(async (request) => {
    const view = window.ui.step({ request, agentAnswers: true });
    await view.settle();
    const [found, ...others] = window.ui.agent.snapshot();
    const answer = () =>
      window.ui.agent.act({
        steps: [
          {
            ref: found?.ref ?? "",
            action: "answerRequest",
            args: [request.requestId, "continue", { login: "octo" }],
          },
        ],
      });
    const first = await answer();
    const again = await answer();
    return {
      label: found?.label,
      says: JSON.stringify(found),
      actions: found?.actions,
      others: others.length,
      first: first.ok,
      again: again.ok,
      answered: view.api.isAnswered(),
      answers: window.ui.answers,
    };
  }, request);
  const { says, ...rest } = done;
  expect(rest).toEqual({
    label: "Choose an account",
    actions: ["answerRequest"],
    others: 0,
    first: true,
    again: false,
    answered: true,
    answers: [
      {
        requestId: request.requestId,
        action: "continue",
        fields: { login: "octo" },
      },
    ],
  });
  // All that an agent needs in order to answer is in what it is shown.
  for (const needed of [request.requestId, "continue", "cancel", "login"]) {
    expect(says).toContain(JSON.stringify(needed));
  }
});

test("an agent has no other way to answer, and what it is refused changes nothing", async ({
  stage,
}) => {
  const attempts: Readonly<Record<string, [string, unknown[]]>> = {
    "another request": ["answerRequest", ["run:choose:0", "continue", {}]],
    "no request": ["answerRequest", []],
    "an action in the place of the request": ["answerRequest", ["continue"]],
    "an action that is not there": [
      "answerRequest",
      [request.requestId, "approve", {}],
    ],
    "a field that is not there": [
      "answerRequest",
      [request.requestId, "continue", { token: "x" }],
    ],
    "words in the place of the fields": [
      "answerRequest",
      [request.requestId, "continue", "octo"],
    ],
    "a value that is not text": [
      "answerRequest",
      [request.requestId, "continue", { login: { toString: "x" } }],
    ],
    "the answer of a person": ["answer", ["continue"]],
    "the field of a person": ["setField", ["login", "mallory"]],
    "opening it again": ["reopen", []],
    "a press": ["press", ["Continue"]],
  };
  const done = await stage.evaluate(
    async ({ request, attempts }) => {
      const view = window.ui.step({ request, agentAnswers: true });
      await view.settle();
      const ref = window.ui.agent.snapshot()[0]?.ref ?? "";
      const took: string[] = [];
      for (const [name, [action, args]] of Object.entries(attempts)) {
        const { ok } = await window.ui.agent.act({
          steps: [{ ref, action, args }],
        });
        if (ok || view.api.isAnswered()) took.push(name);
        view.api.reopen();
      }
      const byAgent = window.ui.answers.splice(0);
      await view.keys("Tab", "Tab", "Enter");
      return { took, byAgent, byPerson: window.ui.answers };
    },
    { request, attempts },
  );
  expect(done).toEqual({
    took: [],
    byAgent: [],
    byPerson: [
      { requestId: request.requestId, action: "continue", fields: {} },
    ],
  });
});

for (const [what, spec] of Object.entries({
  ...persons,
  "a name, where the host has not said that an agent may answer": account,
}))
  test(`only a person answers a step that asks for ${what}`, async ({
    stage,
  }) => {
    const done = await stage.evaluate(
      async ({ request, agentAnswers }) => {
        const view = window.ui.step({
          request,
          ...(agentAnswers ? { agentAnswers } : {}),
        });
        await view.settle();
        const ref = window.ui.agent.snapshot()[0]?.ref ?? "";
        const said: (string | undefined)[] = [];
        for (const action of ["continue", "cancel"]) {
          const { ok, error } = await window.ui.agent.act({
            steps: [
              {
                ref,
                action: "answerRequest",
                args: [request.requestId, action, {}],
              },
            ],
          });
          said.push(ok ? "it was taken" : error?.message);
        }
        const byAgent = window.ui.answers.splice(0);
        view.api.reopen();
        const button = view.part("action", "continue");
        if (button) await view.click(button);
        return { said, byAgent, byPerson: window.ui.answers };
      },
      {
        request: { requestId: "run:ask:1", interface: spec },
        // Even a host that says so is not heard for these.
        agentAnswers: spec !== account,
      },
    );
    expect(done.byAgent).toEqual([]);
    // The bridge keeps to itself why a step with a secret failed.
    const why = what === "a secret" ? /redacted|\bperson\b/i : /\bperson\b/i;
    for (const said of done.said) expect(said).toMatch(why);
    expect(done.byPerson).toEqual([
      { requestId: "run:ask:1", action: "continue", fields: {} },
    ]);
  });

test("what a person types is never shown to an agent", async ({ stage }) => {
  const shown = await stage.evaluate(
    async ({ request, secret }) => {
      const seen: unknown[] = [];
      for (const given of [
        { request, agentAnswers: true },
        { request: { requestId: "run:key:1", interface: secret } },
      ]) {
        const view = window.ui.step(given);
        await view.keys("Tab");
        await view.type("typed-by-the-person");
        const [found] = window.ui.agent.snapshot();
        seen.push(
          found,
          await window.ui.agent.query({ text: "typed-by-the-person" }),
          await window.ui.agent.act({
            steps: [
              {
                ref: found?.ref ?? "",
                action: "answerRequest",
                args: ["run:other:1", "continue"],
              },
            ],
          }),
        );
        view.api.answer("continue");
        seen.push(window.ui.agent.snapshot());
        view.unmount();
        seen.push(window.ui.agent.snapshot());
      }
      return { seen: JSON.stringify(seen), answers: window.ui.answers };
    },
    { request, secret: persons["a secret"] as InterfaceSpec },
  );
  expect(shown.answers.map(({ fields }) => fields)).toEqual([
    { login: "typed-by-the-person" },
    { key: "typed-by-the-person" },
  ]);
  expect(shown.seen).not.toContain("typed-by-the-person");
});

test("an answer that an agent was still waiting to give is not given once its request is gone", async ({
  stage,
}) => {
  const done = await stage.evaluate(async (request) => {
    const view = window.ui.step({ request, agentAnswers: true });
    await view.settle();
    const ref = window.ui.agent.snapshot()[0]?.ref ?? "";
    const goOn = window.ui.hold();
    const waiting = window.ui.agent.act({
      steps: [
        {
          ref,
          action: "answerRequest",
          args: [request.requestId, "continue", {}],
        },
      ],
    });
    await view.settle();
    view.unmount();
    goOn();
    return { ok: (await waiting).ok, answers: window.ui.answers };
  }, request);
  expect(done).toEqual({ ok: false, answers: [] });
});

/** What an agent on the page is told after it answers `requestId`. */
const answered = (page: Page, requestId: string, ref?: string) =>
  page.evaluate(
    async ({ requestId, ref }) => {
      const found = window.ui.agent
        .snapshot()
        .filter(({ component, offPage }) => {
          return component === "ceremony-step" && !offPage;
        });
      const { ok } = await window.ui.agent.act({
        steps: [
          {
            ref: ref ?? found[0]?.ref ?? "",
            action: "answerRequest",
            args: [requestId, "continue", { login: "octo" }],
          },
        ],
      });
      return { ref: found[0]?.ref, steps: found.length, ok };
    },
    { requestId, ref },
  );

test("on the React component an agent answers the request that is drawn, and not the one before it", async ({
  stage,
}) => {
  const draw = (requestId: string) =>
    stage.evaluate(
      (props) => window.ui.draw({ ...props, agentAnswers: true }),
      { ...request, requestId },
    );
  const answers = () => stage.evaluate(() => window.ui.answers);
  await draw("run:choose:1");
  const first = await answered(stage, "run:choose:1");
  expect(first).toEqual({ ref: first.ref, steps: 1, ok: true });
  const taken = [
    {
      requestId: "run:choose:1",
      action: "continue",
      fields: { login: "octo" },
    },
  ];
  expect(await answers()).toEqual(taken);

  // The same interface once more, as after an answer the host could not use. It
  // may be given the name that the agent knows the first one by.
  await draw("run:choose:2");
  expect((await answered(stage, "run:choose:1")).ok).toBe(false);
  expect(await answers()).toEqual(taken);
  expect((await answered(stage, "run:choose:2")).ok).toBe(true);
  expect(await answers()).toEqual([
    ...taken,
    {
      requestId: "run:choose:2",
      action: "continue",
      fields: { login: "octo" },
    },
  ]);
});

test("the React component leaves every answer to the person until the host says otherwise", async ({
  stage,
}) => {
  await stage.evaluate((props) => window.ui.draw(props), request);
  expect((await answered(stage, request.requestId)).ok).toBe(false);
  const step = stage.getByRole("group", { name: "Choose an account" });
  await step.getByRole("textbox", { name: "Account name" }).fill("octo");
  await stage.keyboard.press("Enter");
  expect(await stage.evaluate(() => window.ui.answers)).toEqual([
    {
      requestId: request.requestId,
      action: "continue",
      fields: { login: "octo" },
    },
  ]);
});
